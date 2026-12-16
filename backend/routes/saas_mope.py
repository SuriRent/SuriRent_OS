"""Mopé payments for SaaS registration invoices."""
from __future__ import annotations

import re
from datetime import datetime, timezone
from typing import Optional
from urllib.parse import quote, urlencode, urlsplit
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from . import _deps
from .company_mope import _amount_to_cents, _provider_error, _request_api, _response_payload
from .saas_stripe import CLOSED_STATUSES, _inv_summary, _invoice_operation, _mark_paid, _protect_invoices, _resolve_invoice
from .saas_uni5pay import _invoice_balance, _public_origin
from settings_service import merge_section, reveal_section

router = APIRouter()
SAAS_SETTINGS_ID = "_saas_settings"


async def _stored_config() -> dict:
    doc = await _deps.db.saas_settings.find_one(
        {"id": SAAS_SETTINGS_ID}, {"_id": 0, "mope": 1},
    ) or {}
    return doc.get("mope") or {}


async def _config() -> dict:
    return reveal_section("saas_mope", await _stored_config())


async def _active_config() -> dict:
    config = await _config()
    token = config.get("api_token") or ""
    return {**config, "enabled": bool(config.get("enabled") and token and not token.startswith("test_"))}


class MopeConfigIn(BaseModel):
    enabled: bool = False
    api_token: Optional[str] = Field(default=None, max_length=500)


class MopeCreateIn(BaseModel):
    invoice_id: str = Field(min_length=1, max_length=100)


@router.get("/superadmin/saas-mope-config")
async def get_config(user: dict = Depends(_deps.require_role("superadmin"))):
    config = await _config()
    token = config.get("api_token") or ""
    return {"enabled": bool(config.get("enabled")), "token_set": bool(token)}


@router.put("/superadmin/saas-mope-config")
async def put_config(body: MopeConfigIn, user: dict = Depends(_deps.require_role("superadmin"))):
    incoming = body.model_dump()
    incoming["api_token"] = (incoming.get("api_token") or "").strip() or None
    stored = merge_section("saas_mope", await _stored_config(), incoming)
    config = reveal_section("saas_mope", stored)
    token = config.get("api_token") or ""
    if token.startswith("test_"):
        raise HTTPException(400, "Een Mopé-testtoken kan geen echte abonnementsfacturen betalen. Gebruik een live token.")
    if body.enabled and not token:
        raise HTTPException(400, "Vul eerst het live Mopé-webshoptoken in.")
    await _deps.db.saas_settings.update_one(
        {"id": SAAS_SETTINGS_ID},
        {"$set": {"id": SAAS_SETTINGS_ID, "mope": stored, "updated_at": _deps.iso(_deps.now_utc()),
                  "updated_by": user.get("email")}},
        upsert=True,
    )
    return {"ok": True}


@router.get("/saas-mope/public-config")
async def public_config():
    return {"enabled": (await _active_config())["enabled"], "methods": ["link"]}


def _uuid(value: object) -> str:
    try:
        parsed = UUID(str(value))
    except (ValueError, TypeError, AttributeError):
        raise HTTPException(502, "Mopé gaf een ongeldig betaalverzoek terug.")
    if parsed.version != 4:
        raise HTTPException(502, "Mopé gaf een ongeldig betaalverzoek terug.")
    return str(parsed)


def _payment_url(value: object) -> str:
    try:
        parsed = urlsplit(value) if isinstance(value, str) else None
        hostname = parsed.hostname if parsed else None
    except ValueError:
        hostname = None
    if (not hostname or parsed.scheme != "https" or parsed.username or parsed.password
            or not (hostname == "mope.sr" or hostname.endswith(".mope.sr"))):
        raise HTTPException(502, "Mopé gaf geen geldige betaallink terug.")
    return value


@router.post("/saas-mope/create-payment")
async def create_payment(body: MopeCreateIn, user: dict = Depends(_deps.get_current_user)):
    invoice = await _resolve_invoice(body.invoice_id, user)
    async with _invoice_operation([invoice]):
        return await _create_invoice_payment(body, user, invoice)


async def _create_invoice_payment(body: MopeCreateIn, user: dict, invoice: dict, *, guest_checkout: bool = False):
    if invoice.get("status") in CLOSED_STATUSES:
        raise HTTPException(400, "Deze factuur is al betaald of vervallen.")
    if not re.fullmatch(r"[A-Za-z0-9_-]+", invoice["id"]):
        raise HTTPException(400, "Ongeldige factuur voor registratiebetaling.")
    currency = (invoice.get("currency") or "SRD").upper()
    if currency not in {"SRD", "USD", "EUR"}:
        raise HTTPException(400, "Mopé ondersteunt deze valuta niet.")
    amount = _invoice_balance(invoice)
    cents = _amount_to_cents(amount)
    config = await _active_config()
    if not config["enabled"]:
        raise HTTPException(400, "Mopé is nog niet geactiveerd.")
    transaction_id = _deps.new_id()
    origin = _public_origin("APP_PUBLIC_URL", "PUBLIC_APP_URL", "REACT_APP_BACKEND_URL")
    checkout_path = "factuur-betalen" if guest_checkout else "registration-payment"
    redirect_url = f"{origin}/saas/{checkout_path}/{quote(invoice['id'], safe='')}?{urlencode({'provider': 'mope', 'transaction_id': transaction_id})}"
    if len(redirect_url) > 255:
        raise HTTPException(500, "De terugkeer-URL voor Mopé is te lang.")
    await _protect_invoices([invoice])
    response = await _request_api("POST", "shop/payment_request", config["api_token"], {
        "amount": cents, "currency": currency, "order_id": transaction_id,
        "description": f"SuriRent abonnement {invoice.get('invoice_number') or invoice['id']}"[:120],
        "redirect_url": redirect_url,
    })
    if not response.is_success:
        raise _provider_error(response)
    data = _response_payload(response)
    payment_id = _uuid(data.get("id"))
    payment_url = _payment_url(data.get("url"))
    now = _deps.iso(_deps.now_utc())
    await _deps.db.saas_mope_transactions.insert_one({
        "id": transaction_id, "payment_request_id": payment_id, "company_id": invoice.get("company_id"),
        "invoice_id": invoice["id"], "invoice_ids": [invoice["id"]],
        "invoice_amounts": {invoice["id"]: float(amount)}, "original_amount": float(amount),
        "amount_cents": cents, "original_currency": currency, "status": "pending",
        "created_by": user.get("email"), "created_at": now, "updated_at": now,
    })
    return {"transaction_id": transaction_id, "payment_url": payment_url, "invoice": _inv_summary(invoice)}


async def _verify(tx: dict) -> str:
    token = (await _config()).get("api_token") or ""
    if not token or token.startswith("test_"):
        raise HTTPException(502, "Het live Mopé-token voor deze betaling is niet beschikbaar.")
    response = await _request_api("GET", f"shop/payment_request/{quote(tx['payment_request_id'], safe='')}", token)
    if not response.is_success:
        raise _provider_error(response)
    data = _response_payload(response)
    currency = data.get("currency")
    currency = currency.get("code") if isinstance(currency, dict) else currency
    status = data.get("status")
    if (data.get("id") != tx["payment_request_id"] or data.get("amount") != tx["amount_cents"]
            or currency != tx["original_currency"] or status not in {"open", "scanned", "unconfirmed", "paid"}):
        raise HTTPException(502, "Mopé bevestigde de verwachte transactiegegevens niet.")
    if status == "paid":
        await _mark_paid(tx["payment_request_id"], provider="mope")
        return "paid"
    try:
        expiry = datetime.fromisoformat(data["expires_at"].replace("Z", "+00:00"))
        if expiry.tzinfo is None:
            raise ValueError("Missing timezone")
    except (KeyError, ValueError, TypeError, AttributeError):
        raise HTTPException(502, "Mopé gaf geen geldige vervaldatum terug.")
    return "expired" if expiry <= datetime.now(timezone.utc) else "pending"


@router.get("/saas-mope/payment-status/{transaction_id}")
async def payment_status(transaction_id: str, user: dict = Depends(_deps.get_current_user)):
    tx = await _deps.db.saas_mope_transactions.find_one({"id": transaction_id}, {"_id": 0})
    if not tx or (user.get("role") != "superadmin" and tx.get("company_id") != _deps.company_id_of(user)):
        raise HTTPException(404, "Betaling niet gevonden.")
    status = tx.get("status")
    if status != "paid":
        status = await _verify(tx)
    tx = await _deps.db.saas_mope_transactions.find_one({"id": transaction_id}, {"_id": 0})
    if not tx:
        raise HTTPException(404, "Betaling niet gevonden.")
    if status == "paid":
        invoice = await _deps.db.subscription_invoices.find_one(
            {"id": tx["invoice_id"], "company_id": tx["company_id"]}, {"_id": 0, "status": 1},
        )
        if not invoice or invoice.get("status") != "paid":
            raise HTTPException(409, "De Mopé-betaling is ontvangen maar de factuur is nog niet verwerkt. Neem contact op met support.")
        company = await _deps.db.companies.find_one(
            {"id": tx["company_id"]}, {"_id": 0, "billing_status": 1},
        )
        if not company or company.get("billing_status") == "pending_payment":
            raise HTTPException(409, "De betaling is ontvangen maar het abonnement is nog niet geactiveerd. Neem contact op met support.")
    return {"transaction_id": transaction_id, "status": status, "invoice_ids": tx["invoice_ids"]}


@router.post("/saas-mope/notify", status_code=204)
async def notify(request: Request):
    try:
        payload = await request.json()
    except ValueError:
        raise HTTPException(400, "Ongeldige Mopé-notificatie.")
    if not isinstance(payload, dict) or not payload.get("id"):
        raise HTTPException(400, "Ongeldige Mopé-notificatie.")
    try:
        payment_id = _uuid(payload["id"])
    except HTTPException:
        raise HTTPException(400, "Ongeldige Mopé-notificatie.")
    tx = await _deps.db.saas_mope_transactions.find_one({"payment_request_id": payment_id}, {"_id": 0})
    if tx and tx.get("status") != "paid":
        await _verify(tx)
