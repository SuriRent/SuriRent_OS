"""Paired, customer-only checkout displays. The authenticated cashier owns booking."""
from __future__ import annotations

import hashlib
import secrets
from datetime import date, datetime, timezone
from typing import Literal, Optional
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, Header, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator
from pymongo import ReturnDocument

from . import _deps

router = APIRouter()
Method = Literal["contant", "creditcard", "ideal", "mope", "uni5pay_qr", "uni5pay_link"]


class DisplayLine(BaseModel):
    model_config = ConfigDict(extra="forbid")
    key: str = Field(max_length=180)
    label: str = Field(max_length=240)
    amount: float = Field(ge=0, allow_inf_nan=False)
    selected: bool = False
    due_date: str = Field(default="", max_length=10, pattern=r"^(\d{4}-\d{2}-\d{2})?$")
    status: Literal["overdue", "due", "future"] = "due"

    @field_validator("due_date")
    @classmethod
    def valid_due_date(cls, value):
        if value:
            date.fromisoformat(value)
        return value


class DisplayPayment(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["loading", "qr", "link", "card", "error"]
    method: Method
    mode: Optional[Literal["test", "live"]] = None
    qr_image: Optional[str] = Field(default=None, max_length=2_000_000, pattern=r"^data:image/png;base64,")
    url: Optional[str] = Field(default=None, max_length=4096)
    publishable_key: Optional[str] = Field(default=None, max_length=256)
    client_secret: Optional[str] = Field(default=None, max_length=256)
    amount_label: Optional[str] = Field(default=None, max_length=80)
    message: Optional[str] = Field(default=None, max_length=600)

    @field_validator("url")
    @classmethod
    def safe_payment_url(cls, value):
        if value is not None:
            parsed = urlsplit(value)
            if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
                raise ValueError("Een beveiligde betaalpagina is vereist.")
        return value


class DisplayState(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: str = Field(min_length=1, max_length=64)
    stage: Literal["idle", "overview", "pay", "method", "confirm", "receipt"] = "idle"
    tenant_name: str = Field(default="", max_length=200)
    apartment: str = Field(default="", max_length=120)
    apartment_photo: str = Field(default="", max_length=4096)
    currency: Literal["SRD", "USD", "EUR"] = "SRD"
    total: float = Field(default=0, ge=0, allow_inf_nan=False)
    lines: list[DisplayLine] = Field(default_factory=list, max_length=200)
    methods: list[Method] = Field(default_factory=list, max_length=6)
    payment: Optional[DisplayPayment] = None
    receipt_number: str = Field(default="", max_length=120)

    @field_validator("apartment_photo")
    @classmethod
    def safe_apartment_photo(cls, value):
        if not value or value.startswith("/api/landing/asset/"):
            return value
        parsed = urlsplit(value)
        if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
            raise ValueError("Een beveiligde objectfoto is vereist.")
        return value


class CreateDisplay(BaseModel):
    name: str = Field(min_length=1, max_length=80, pattern=r"\S")


class ChooseMethod(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: str = Field(min_length=1, max_length=64)
    method: Method


def _now():
    return datetime.now(timezone.utc)


def _hash(token):
    return hashlib.sha256(token.encode()).hexdigest()


def _private(response: Response):
    response.headers["Cache-Control"] = "no-store, private"
    response.headers["Referrer-Policy"] = "no-referrer"


async def _owner(display_id, session):
    doc = await _deps.db.customer_displays.find_one({
        "id": display_id, "company_id": session["company_id"],
    }, {"_id": 0})
    if not doc:
        raise HTTPException(404, "Klantenscherm niet gevonden of ontkoppeld.")
    return doc


async def _customer(display_id, token):
    if not token or len(token) > 200:
        raise HTTPException(401, "Ongeldige klantenschermkoppeling.")
    doc = await _deps.db.customer_displays.find_one({
        "id": display_id, "token_hash": _hash(token),
    }, {"_id": 0})
    if not doc:
        raise HTTPException(401, "Ongeldige of ontkoppelde klantenschermkoppeling.")
    return doc


def _online(doc):
    return (_now().timestamp() - doc["heartbeat"]) < 10


async def make_pairings_permanent():
    # MongoDB TTL ignores records without a date; preserve existing pairing links.
    await _deps.db.customer_displays.update_many(
        {"expires_at": {"$exists": True}}, {"$unset": {"expires_at": ""}},
    )


@router.post("/kiosk/customer-displays")
async def create_display(body: CreateDisplay, response: Response, session=Depends(_deps.get_kiosk_session)):
    company = await _deps.db.companies.find_one({"id": session["company_id"]}, {"_id": 0, "name": 1})
    token = secrets.token_urlsafe(32)
    doc = {
        "id": secrets.token_hex(16), "company_id": session["company_id"],
        "name": body.name.strip(), "company_name": (company or {}).get("name") or "Uw verhuurbedrijf",
        "token_hash": _hash(token),
        "heartbeat": _now().timestamp(), "customer_seen": 0,
        "state": DisplayState(revision=secrets.token_hex(16)).model_dump(), "command": None,
    }
    await _deps.db.customer_displays.insert_one(doc)
    _private(response)
    return {"id": doc["id"], "name": doc["name"], "token": token}


@router.put("/kiosk/customer-displays/{display_id}")
async def publish_display(display_id: str, body: DisplayState, response: Response,
                          session=Depends(_deps.get_kiosk_session)):
    doc = await _owner(display_id, session)
    state = body.model_dump()
    if body.stage == "idle":
        state = DisplayState(revision=body.revision).model_dump()
    update = {"state": state, "heartbeat": _now().timestamp()}
    if doc["state"]["revision"] != body.revision:
        update["command"] = None
    updated = await _deps.db.customer_displays.find_one_and_update(
        {"id": display_id, "company_id": session["company_id"], "state.revision": doc["state"]["revision"]},
        {"$set": update}, return_document=ReturnDocument.AFTER,
    )
    if not updated:
        raise HTTPException(409, "Het klantenscherm is gewijzigd. Probeer opnieuw.")
    _private(response)
    return {
        "command": updated.get("command"),
        "connected": _now().timestamp() - updated.get("customer_seen", 0) < 10,
    }


@router.delete("/kiosk/customer-displays/{display_id}")
async def disconnect_display(display_id: str, session=Depends(_deps.get_kiosk_session)):
    await _deps.db.customer_displays.delete_one({"id": display_id, "company_id": session["company_id"]})
    return {"ok": True}


@router.get("/public/customer-displays/{display_id}")
async def read_display(display_id: str, response: Response,
                       x_customer_display_token: Optional[str] = Header(default=None)):
    doc = await _customer(display_id, x_customer_display_token)
    await _deps.db.customer_displays.update_one(
        {"id": display_id, "token_hash": doc["token_hash"]},
        {"$set": {"customer_seen": _now().timestamp()}},
    )
    connected = _online(doc)
    _private(response)
    return {
        "company_name": doc["company_name"], "name": doc["name"], "connected": connected,
        "state": doc["state"] if connected else DisplayState(revision="offline").model_dump(),
        "choosing": bool(doc.get("command")) if connected else False,
    }


@router.post("/public/customer-displays/{display_id}/method")
async def choose_method(display_id: str, body: ChooseMethod, response: Response,
                        x_customer_display_token: Optional[str] = Header(default=None)):
    doc = await _customer(display_id, x_customer_display_token)
    state = doc["state"]
    if (not _online(doc) or state["stage"] != "method" or state["revision"] != body.revision
            or state.get("payment") or body.method not in state["methods"] or state["total"] <= 0):
        raise HTTPException(409, "De betaalkeuze is gewijzigd. Wacht op de kassamedewerker.")
    command = {"id": secrets.token_hex(16), "revision": body.revision, "method": body.method}
    updated = await _deps.db.customer_displays.find_one_and_update(
        {"id": display_id, "token_hash": doc["token_hash"], "state.revision": body.revision,
         "command": None, "heartbeat": {"$gt": _now().timestamp() - 10}},
        {"$set": {"command": command}},
    )
    if not updated:
        raise HTTPException(409, "Er is al een betaalmethode gekozen. Wacht op de kassamedewerker.")
    _private(response)
    return {"accepted": True}
