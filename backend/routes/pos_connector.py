"""PIN-terminal (POSMiddleware) koppeling: terminals, pairing, betalingen, displays en audit."""
from __future__ import annotations

import asyncio
import hashlib
import logging
import re
import secrets
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Literal, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from pydantic import BaseModel, Field
from pymongo.errors import DuplicateKeyError

import pos_agent
from settings_service import decrypt, encrypt
from . import _deps

router = APIRouter(prefix="/pos")
log = logging.getLogger("uvicorn.error")
STAFF_ROLES = ("admin", "owner", "superadmin", "boekhouder")
ADMIN_ROLES = ("admin", "owner", "superadmin")
OWNER_ROLES = ("owner", "superadmin")
OPEN_STATES = {"PENDING", "TIMEOUT"}
_tasks: set = set()
_indexes_ready = False


def _now() -> str:
    return _deps.iso(_deps.now_utc())


def _role_dep(*roles: str):
    async def dep(user: dict = Depends(_deps.get_current_user)) -> dict:
        if user.get("role") not in roles or not _deps.company_id_of(user):
            raise HTTPException(403, "Onvoldoende rechten voor de PIN-terminal")
        return user
    return dep


staff, admin, owner = _role_dep(*STAFF_ROLES), _role_dep(*ADMIN_ROLES), _role_dep(*OWNER_ROLES)


async def _ensure_indexes():
    global _indexes_ready
    if _indexes_ready:
        return
    db = _deps.db
    await db.pos_transactions.create_index([("company_id", 1), ("transaction_id", 1)], unique=True)
    await db.pos_terminals.create_index([("company_id", 1), ("id", 1)], unique=True)
    await db.pos_audit_logs.create_index([("company_id", 1), ("created_at", -1)])
    await db.pos_bridge_jobs.create_index([("company_id", 1), ("status", 1), ("created_ts", 1)])
    await db.pos_bridge_jobs.create_index("created_dt", expireAfterSeconds=3600)
    await db.pos_bridges.create_index("token_hash", unique=True)
    _indexes_ready = True


async def _audit(user: Optional[dict], action: str, result: str, terminal_id: Optional[str] = None,
                 target_id: Optional[str] = None, request: Optional[Request] = None, company_id: Optional[str] = None):
    await _deps.db.pos_audit_logs.insert_one({
        "id": uuid.uuid4().hex, "company_id": company_id or _deps.company_id_of(user or {}),
        "actor_id": (user or {}).get("id"), "actor_name": (user or {}).get("name") or (user or {}).get("email"),
        "action": action, "terminal_id": terminal_id, "target_id": target_id, "result": result,
        "ip": request.client.host if request and request.client else None, "created_at": _now(),
    })


def _public_terminal(doc: dict) -> dict:
    return {
        "id": doc["id"], "name": doc["name"], "base_url": doc["base_url"], "via_bridge": bool(doc.get("via_bridge")),
        "paired": bool(doc.get("client_id") and doc.get("encrypted_secret")),
        "client_name": doc.get("client_name"), "paired_at": doc.get("paired_at"),
        "last_health": doc.get("last_health"), "last_health_at": doc.get("last_health_at"),
        "last_health_error": doc.get("last_health_error"),
    }


async def _terminal(user: dict, terminal_id: str) -> dict:
    doc = await _deps.db.pos_terminals.find_one(
        {"id": terminal_id, "company_id": _deps.company_id_of(user)}, {"_id": 0},
    )
    if not doc:
        raise HTTPException(404, "Terminal niet gevonden")
    return doc


def _creds(terminal: dict) -> Optional[tuple[str, str]]:
    secret = decrypt(terminal.get("encrypted_secret"))
    return (terminal["client_id"], secret) if terminal.get("client_id") and secret else None


async def _agent(terminal: dict, method: str, path: str, **kwargs) -> tuple[int, dict]:
    """Terminalverzoek met nette foutafhandeling voor displays en beheer."""
    try:
        return await _call(terminal, method, path, **kwargs)
    except pos_agent.AgentError as error:
        raise HTTPException(502, "Terminal niet bereikbaar") from error


BRIDGE_CLAIM_TTL = 20  # seconden dat een opdracht op de bridge mag wachten voordat hij vervalt


async def _call(terminal: dict, method: str, path: str, *, signed: bool = True, body: Optional[dict] = None,
                params: Optional[dict] = None, timeout: float = 15) -> tuple[int, dict]:
    """Rechtstreeks naar de agent, of via de lokale bridge als de terminal alleen op het LAN bereikbaar is."""
    creds = _creds(terminal) if signed else None
    if not terminal.get("via_bridge"):
        return await pos_agent.call(terminal["base_url"], method, path, creds=creds, body=body, params=params, timeout=timeout)
    raw, headers = pos_agent.build_request(method, path, creds, body)
    job_id = uuid.uuid4().hex
    now = time.time()
    await _deps.db.pos_bridge_jobs.insert_one({
        "id": job_id, "company_id": terminal["company_id"], "terminal_id": terminal["id"], "status": "queued",
        "base_url": terminal["base_url"], "method": method.upper(), "path": path, "params": params or {},
        "headers": headers, "body": raw.decode(), "timeout": timeout, "created_ts": now,
        "created_dt": datetime.now(timezone.utc),
    })
    key = {"id": job_id, "company_id": terminal["company_id"]}
    deadline = now + BRIDGE_CLAIM_TTL + timeout + 5
    while time.time() < deadline:
        await asyncio.sleep(0.3)
        job = await _deps.db.pos_bridge_jobs.find_one(key, {"_id": 0, "status": 1, "http_status": 1, "payload": 1, "error": 1})
        if job and job["status"] == "done":
            if job.get("error"):
                raise pos_agent.AgentError(str(job["error"]))
            return int(job.get("http_status") or 0), job.get("payload") or {}
        if job and job["status"] == "queued" and time.time() - now > BRIDGE_CLAIM_TTL:
            expired = await _deps.db.pos_bridge_jobs.update_one({**key, "status": "queued"}, {"$set": {"status": "expired"}})
            if expired.modified_count:
                raise pos_agent.AgentError("De lokale bridge is offline.")
    raise pos_agent.AgentError("Bridge of terminal antwoordde niet op tijd.")


def _agent_failure(status: int, payload: dict):
    if status == 401:
        raise HTTPException(502, "Terminal weigerde de handtekening. Controleer koppeling en tijdinstelling.")
    if status == 403:
        raise HTTPException(403, "Deze functie is niet ingeschakeld op de terminal")
    if status == 409:
        raise HTTPException(409, "Terminal is momenteel bezig")
    if status >= 400:
        raise HTTPException(502, str(payload.get("error") or payload.get("message") or f"Terminal antwoordde met fout {status}"))


# ---------------------------------------------------------------- terminals

class TerminalIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    base_url: str = Field(min_length=7, max_length=200)
    via_bridge: bool = True


def _validated_url(raw: str) -> str:
    try:
        return pos_agent.validate_base_url(raw)
    except ValueError as error:
        raise HTTPException(400, str(error)) from error


@router.get("/terminals")
async def list_terminals(user: dict = Depends(staff)):
    docs = await _deps.db.pos_terminals.find({"company_id": _deps.company_id_of(user)}, {"_id": 0}).sort("created_at", 1).to_list(50)
    return [_public_terminal(doc) for doc in docs]


@router.post("/terminals")
async def create_terminal(body: TerminalIn, request: Request, user: dict = Depends(admin)):
    await _ensure_indexes()
    doc = {
        "id": uuid.uuid4().hex, "company_id": _deps.company_id_of(user), "name": body.name.strip(),
        "base_url": _validated_url(body.base_url), "via_bridge": body.via_bridge, "created_at": _now(),
    }
    await _deps.db.pos_terminals.insert_one(dict(doc))
    await _audit(user, "terminal_created", "ok", doc["id"], request=request)
    return _public_terminal(doc)


@router.put("/terminals/{terminal_id}")
async def update_terminal(terminal_id: str, body: TerminalIn, request: Request, user: dict = Depends(admin)):
    terminal = await _terminal(user, terminal_id)
    url = _validated_url(body.base_url)
    update = {"name": body.name.strip(), "base_url": url, "via_bridge": body.via_bridge}
    if url != terminal["base_url"]:
        # Andere host: bestaande koppeling mag niet naar een nieuw adres worden meegestuurd.
        update.update({"client_id": None, "encrypted_secret": None, "client_name": None, "paired_at": None})
    await _deps.db.pos_terminals.update_one({"id": terminal_id, "company_id": terminal["company_id"]}, {"$set": update})
    await _audit(user, "terminal_updated", "ok", terminal_id, request=request)
    return _public_terminal({**terminal, **update})


@router.delete("/terminals/{terminal_id}")
async def delete_terminal(terminal_id: str, request: Request, user: dict = Depends(admin)):
    terminal = await _terminal(user, terminal_id)
    if await _deps.db.pos_transactions.find_one(
        {"company_id": terminal["company_id"], "terminal_id": terminal_id, "status": {"$in": list(OPEN_STATES)}}, {"_id": 1},
    ):
        raise HTTPException(409, "Er is nog een niet afgeronde transactie. Controleer die eerst.")
    await _deps.db.pos_terminals.delete_one({"id": terminal_id, "company_id": terminal["company_id"]})
    await _audit(user, "terminal_deleted", "ok", terminal_id, request=request)
    return {"ok": True}


@router.get("/terminals/{terminal_id}/health")
async def terminal_health(terminal_id: str, user: dict = Depends(staff)):
    terminal = await _terminal(user, terminal_id)
    update: dict[str, Any]
    try:
        status, payload = await _call(terminal, "GET", "/health", signed=False, timeout=6)
        if status >= 400:
            raise pos_agent.AgentError("health", status=status)
        update = {"last_health": payload, "last_health_at": _now(), "last_health_error": None}
    except pos_agent.AgentError:
        update = {"last_health_error": "Terminal niet bereikbaar", "last_health_at": _now()}
    await _deps.db.pos_terminals.update_one({"id": terminal_id, "company_id": terminal["company_id"]}, {"$set": update})
    return _public_terminal({**terminal, **update})


class PairIn(BaseModel):
    pairing_code: str = Field(pattern=r"^\d{6}$")
    client_name: str = Field(default="SURIRENT", min_length=1, max_length=40, pattern=r"^[A-Za-z0-9_.-]+$")
    replace_existing: bool = False


@router.post("/terminals/{terminal_id}/pair")
async def pair_terminal(terminal_id: str, body: PairIn, request: Request, user: dict = Depends(admin)):
    terminal = await _terminal(user, terminal_id)
    if terminal.get("client_id") and not body.replace_existing:
        raise HTTPException(409, "Deze terminal is al gekoppeld. Bevestig het vervangen van de koppeling.")
    fingerprint = f"{body.client_name}/{terminal['company_id']}-{terminal_id}"
    try:
        status, payload = await _call(terminal, "POST", "/pair", signed=False, body={
            "client_name": body.client_name, "machine_fingerprint": fingerprint, "pairing_code": body.pairing_code,
        })
    except pos_agent.AgentError as error:
        await _audit(user, "pair", "unreachable", terminal_id, request=request)
        raise HTTPException(502, "Terminal niet bereikbaar") from error
    client_id, secret = payload.get("client_id"), payload.get("secret")
    if status >= 400 or not client_id or not secret:
        await _audit(user, "pair", f"rejected:{status}", terminal_id, request=request)
        raise HTTPException(400, "Koppelen mislukt. De code is ongeldig of verlopen; open een nieuw koppelvenster op de terminal.")
    update = {"client_id": str(client_id), "encrypted_secret": encrypt(str(secret)), "client_name": body.client_name, "paired_at": _now()}
    await _deps.db.pos_terminals.update_one({"id": terminal_id, "company_id": terminal["company_id"]}, {"$set": update})
    await _audit(user, "pair", "ok", terminal_id, request=request)
    return _public_terminal({**terminal, **update})


@router.post("/terminals/{terminal_id}/unpair")
async def unpair_terminal(terminal_id: str, request: Request, user: dict = Depends(owner)):
    terminal = await _terminal(user, terminal_id)
    await _deps.db.pos_terminals.update_one(
        {"id": terminal_id, "company_id": terminal["company_id"]},
        {"$set": {"client_id": None, "encrypted_secret": None, "client_name": None, "paired_at": None}},
    )
    await _audit(user, "unpair", "ok", terminal_id, request=request)
    return {"ok": True}


# ------------------------------------------------------------ transactions

def _public_tx(doc: dict) -> dict:
    return {key: doc.get(key) for key in (
        "id", "transaction_id", "terminal_id", "category", "amount_minor", "currency", "status", "tenant_id",
        "invoice_ids", "provider_fields", "message", "booked", "payment_id", "needs_review", "created_at", "updated_at",
        "purpose", "extra",
    )}


async def _invoice_totals(company_id: str, tenant_id: str, invoice_ids: list[str]) -> tuple[int, str]:
    invoices = await _deps.db.invoices.find(
        {"company_id": company_id, "tenant_id": tenant_id, "id": {"$in": invoice_ids}}, {"_id": 0},
    ).to_list(None)
    if len(invoices) != len(set(invoice_ids)):
        raise HTTPException(404, "Factuur niet gevonden voor deze huurder")
    currencies = {inv.get("currency") or "SRD" for inv in invoices}
    if len(currencies) != 1:
        raise HTTPException(400, "Kies facturen in dezelfde valuta")
    total = 0
    for inv in invoices:
        if inv.get("status") in ("paid", "cancelled", "archived", "void") or inv.get("archived"):
            raise HTTPException(409, "Een gekozen factuur staat niet meer open")
        total += max(0, pos_agent.to_cents(inv.get("amount") or 0) - pos_agent.to_cents(inv.get("paid_amount") or 0))
    if total <= 0:
        raise HTTPException(409, "Er staat niets open op de gekozen facturen")
    return total, currencies.pop()


class SaleIn(BaseModel):
    terminal_id: str
    tenant_id: str
    invoice_ids: list[str] = Field(min_length=1, max_length=24)
    amount: Optional[float] = Field(default=None, gt=0)


@router.post("/sales")
async def start_sale(body: SaleIn, request: Request, user: dict = Depends(staff)):
    terminal = await _terminal(user, body.terminal_id)
    expected = pos_agent.to_cents(body.amount) if body.amount else None
    return await _start_sale(_deps.company_id_of(user), user, terminal, body.tenant_id, body.invoice_ids, request,
                             expected_minor=expected)


async def _start_sale(company_id: str, actor: dict, terminal: dict, tenant_id: str, invoice_ids: list[str],
                      request: Request, expected_minor: Optional[int] = None) -> dict:
    await _ensure_indexes()
    if not _creds(terminal):
        raise HTTPException(409, "Koppel eerst de terminal")
    invoice_ids = list(dict.fromkeys(invoice_ids))
    amount_minor, currency = await _invoice_totals(company_id, tenant_id, invoice_ids)
    if expected_minor is not None and expected_minor != amount_minor:
        if expected_minor <= 0:
            raise HTTPException(409, "Ongeldig bedrag.")
        # Meer dan openstaand: het teveel wordt als vooruitbetaling (krediet) geboekt.
        amount_minor = expected_minor
    busy = await _deps.db.pos_transactions.find_one({
        "company_id": company_id, "category": "sale", "invoice_ids": {"$in": invoice_ids},
        "$or": [{"status": {"$in": list(OPEN_STATES)}}, {"status": "SUCCESS", "booked": {"$ne": True}}],
    }, {"_id": 0, "transaction_id": 1})
    if busy:
        raise HTTPException(409, "Voor deze factuur loopt al een PIN-betaling. Controleer eerst de status; betaal niet opnieuw.")
    tx = {
        "id": uuid.uuid4().hex, "company_id": company_id, "terminal_id": terminal["id"],
        "transaction_id": f"srp-{uuid.uuid4().hex[:20]}", "category": "sale", "amount_minor": amount_minor,
        "currency": currency, "status": "PENDING", "tenant_id": tenant_id, "invoice_ids": invoice_ids,
        "created_by": actor.get("id"), "created_by_name": actor.get("name") or actor.get("email"),
        "booked": False, "created_at": _now(), "updated_at": _now(),
    }
    try:
        await _deps.db.pos_transactions.insert_one(dict(tx))
    except DuplicateKeyError as error:
        raise HTTPException(409, "Transactie bestaat al") from error
    await _audit(actor, "sale_started", "pending", terminal["id"], tx["transaction_id"], request, company_id=company_id)
    _spawn(_run_transaction(tx, terminal))
    return _public_tx(tx)


def _spawn(coro):
    task = asyncio.create_task(coro)
    _tasks.add(task)
    task.add_done_callback(_tasks.discard)


async def _save(tx: dict, **fields):
    fields["updated_at"] = _now()
    tx.update(fields)
    await _deps.db.pos_transactions.update_one(
        {"company_id": tx["company_id"], "transaction_id": tx["transaction_id"], "status": {"$nin": ["SUCCESS", "FAILED"]}},
        {"$set": fields},
    )


async def _run_transaction(tx: dict, terminal: dict, extra: Optional[dict] = None):
    """Start de transactie en volg de status. Bij onzekerheid blijft de status TIMEOUT; nooit blind herhalen."""
    body = {"transaction_id": tx["transaction_id"], "category": tx["category"], **(extra or {})}
    if tx["category"] in ("sale", "refund", "preauth", "topup"):
        body.update({"amount": pos_agent.cents_to_amount(tx["amount_minor"]), "currency": tx["currency"]})
    try:
        status, payload = await _call(terminal, "POST", "/transaction", body=body, timeout=130)
    except pos_agent.AgentError:
        await _save(tx, status="TIMEOUT", message="Resultaat nog niet bevestigd. Controleer de status; start niet opnieuw.")
        return
    except Exception:
        log.exception("[pos] transactie %s onverwacht mislukt", tx["transaction_id"])
        await _save(tx, status="TIMEOUT", message="Resultaat nog niet bevestigd. Controleer de status.")
        return
    await _apply_response(tx, status, payload)
    if tx["status"] in OPEN_STATES:
        for _ in range(60):
            await asyncio.sleep(3)
            if await _refresh(tx, terminal) not in OPEN_STATES:
                break


async def _apply_response(tx: dict, http_status: int, payload: dict):
    if http_status in (401, 403, 409) or (http_status >= 400 and http_status != 408):
        messages = {401: "Terminal weigerde de handtekening.", 403: "Deze functie is niet ingeschakeld op de terminal.",
                    409: "Terminal is momenteel bezig."}
        await _save(tx, status="FAILED", message=messages.get(http_status) or str(payload.get("message") or payload.get("error") or "Terminal wees de opdracht af."))
        return
    status = pos_agent.normalize_status(payload, http_status)
    fields = pos_agent.provider_fields(payload)
    update: dict[str, Any] = {"status": status, "provider_fields": fields or tx.get("provider_fields")}
    if status == "SUCCESS" and tx["category"] == "sale":
        match = pos_agent.amount_matches(fields.get("amount"), tx["amount_minor"])
        if match is False:
            update.update(needs_review=True, message="Terminalbedrag wijkt af van de factuur. Controleer handmatig; niet geboekt.")
    elif status == "FAILED":
        update["message"] = fields.get("rsp_msg") or "Betaling mislukt"
    elif status == "TIMEOUT":
        update["message"] = "Resultaat nog niet bevestigd. Controleer de status; start niet opnieuw."
    await _save(tx, **update)
    if tx["status"] == "SUCCESS" and tx["category"] == "sale" and not tx.get("needs_review"):
        await _book_sale(tx)


async def _refresh(tx: dict, terminal: dict) -> str:
    try:
        status, payload = await _call(terminal, "GET", f"/transaction/{tx['transaction_id']}/status", timeout=10)
    except pos_agent.AgentError:
        return tx["status"]
    if status == 404:
        if tx["status"] == "TIMEOUT" and payload.get("code") == "UNKNOWN_TRANSACTION" and tx["category"] == "sale":
            await _save(tx, status="FAILED", message="De terminal heeft deze betaling nooit ontvangen; er is niets afgeschreven. Controleer de terminal en probeer opnieuw.")
        return tx["status"]
    await _apply_response(tx, status, payload)
    return tx["status"]


async def _book_sale(tx: dict):
    """Boek een geslaagde PIN-betaling precies één keer."""
    db = _deps.db
    key = {"company_id": tx["company_id"], "transaction_id": tx["transaction_id"]}
    claimed = await db.pos_transactions.update_one(
        {**key, "status": "SUCCESS", "booked": {"$ne": True}, "booking_started_at": {"$exists": False}},
        {"$set": {"booking_started_at": _now()}},
    )
    if not claimed.modified_count:
        return
    try:
        payment = await _deps.book_pos_sale(tx)
    except Exception as error:
        log.exception("[pos] boeking mislukt voor %s", tx["transaction_id"])
        await db.pos_transactions.update_one(key, {"$set": {
            "needs_review": True, "message": "Betaling is ontvangen maar niet geboekt. Controleer handmatig; niet opnieuw afrekenen.",
            "booking_error": str(error)[:300],
        }})
        return
    await db.pos_transactions.update_one(key, {"$set": {
        "booked": True, "payment_id": payment.get("id"), "updated_at": _now(),
        **({"extra": payment["extra"]} if payment.get("extra") else {}),
    }})
    tx["booked"] = True


@router.get("/transactions/{transaction_id}")
async def get_transaction(transaction_id: str, user: dict = Depends(staff)):
    return await _transaction_status(_deps.company_id_of(user), transaction_id)


async def _transaction_status(company_id: str, transaction_id: str) -> dict:
    tx = await _deps.db.pos_transactions.find_one(
        {"company_id": company_id, "$or": [{"transaction_id": transaction_id}, {"id": transaction_id}]}, {"_id": 0},
    )
    if not tx:
        raise HTTPException(404, "Transactie niet gevonden")
    if tx["status"] in OPEN_STATES:
        terminal = await _deps.db.pos_terminals.find_one({"company_id": company_id, "id": tx["terminal_id"]}, {"_id": 0})
        if terminal and _creds(terminal):
            await _refresh(tx, terminal)
    elif tx["status"] == "SUCCESS" and tx["category"] == "sale" and not tx.get("booked") and not tx.get("needs_review") \
            and not tx.get("booking_started_at"):
        await _book_sale(tx)
    return _public_tx(tx)


# ------------------------------------------------------------------- kiosk
# De kiosk (medewerkers) start hier een pinbetaling op de gekoppelde terminal.

async def _kiosk_terminal(company_id: str) -> Optional[dict]:
    terminals = await _deps.db.pos_terminals.find(
        {"company_id": company_id, "client_id": {"$ne": None}, "encrypted_secret": {"$ne": None}}, {"_id": 0},
    ).sort("created_at", 1).to_list(10)
    bridge = await _deps.db.pos_bridges.find_one({"company_id": company_id}, {"_id": 0, "last_seen_ts": 1}) or {}
    bridge_online = time.time() - (bridge.get("last_seen_ts") or 0) < 40
    for terminal in terminals:
        if not terminal.get("via_bridge") or bridge_online:
            return terminal
    return None


@router.get("/kiosk/terminal")
async def kiosk_terminal(session: dict = Depends(_deps.get_kiosk_session)):
    terminal = await _kiosk_terminal(session["company_id"])
    return {"available": bool(terminal), "terminal_id": terminal["id"] if terminal else None,
            "name": terminal["name"] if terminal else None}


class KioskSaleIn(BaseModel):
    tenant_id: str
    invoice_ids: list[str] = Field(min_length=1, max_length=24)
    amount: float


@router.post("/kiosk/sales")
async def kiosk_start_sale(body: KioskSaleIn, request: Request, session: dict = Depends(_deps.get_kiosk_session)):
    company_id = session["company_id"]
    terminal = await _kiosk_terminal(company_id)
    if not terminal:
        raise HTTPException(409, "Er is geen pinterminal beschikbaar.")
    actor = {"id": session.get("account_id"), "name": "Kiosk"}
    return await _start_sale(company_id, actor, terminal, body.tenant_id, body.invoice_ids, request,
                             expected_minor=pos_agent.to_cents(body.amount))


class KioskDepositSaleIn(BaseModel):
    tenant_id: str
    amount: float = Field(gt=0, allow_inf_nan=False)
    currency: Literal["SRD", "USD", "EUR"] = "SRD"


@router.get("/tenant-kiosk/terminal")
async def tenant_kiosk_terminal(tenant: dict = Depends(_deps.get_tenant_session)):
    terminal = await _kiosk_terminal(tenant["company_id"])
    return {"available": bool(terminal), "name": terminal["name"] if terminal else None}


class TenantSaleIn(BaseModel):
    invoice_ids: list[str] = Field(min_length=1, max_length=24)
    amount: float


@router.post("/tenant-kiosk/sales")
async def tenant_kiosk_start_sale(body: TenantSaleIn, request: Request, tenant: dict = Depends(_deps.get_tenant_session)):
    company_id = tenant["company_id"]
    terminal = await _kiosk_terminal(company_id)
    if not terminal:
        raise HTTPException(409, "Er is geen pinterminal beschikbaar.")
    actor = {"id": tenant["id"], "name": tenant.get("name") or "Huurderkiosk"}
    return await _start_sale(company_id, actor, terminal, tenant["id"], body.invoice_ids, request,
                             expected_minor=pos_agent.to_cents(body.amount))


@router.get("/tenant-kiosk/transactions/{transaction_id}")
async def tenant_kiosk_transaction(transaction_id: str, tenant: dict = Depends(_deps.get_tenant_session)):
    company_id = tenant["company_id"]
    result = await _transaction_status(company_id, transaction_id)
    if result.get("tenant_id") != tenant["id"]:
        raise HTTPException(404, "Transactie niet gevonden")
    return result


@router.post("/kiosk/deposit-sales")
async def kiosk_start_deposit_sale(body: KioskDepositSaleIn, request: Request,
                                   session: dict = Depends(_deps.get_kiosk_session)):
    company_id = session["company_id"]
    terminal = await _kiosk_terminal(company_id)
    if not terminal:
        raise HTTPException(409, "Er is geen pinterminal beschikbaar.")
    tenant = await _deps.db.tenants.find_one({"id": body.tenant_id, "company_id": company_id}, {"_id": 0, "deposit_status": 1})
    if tenant is None:
        raise HTTPException(404, "Huurder niet gevonden")
    if tenant.get("deposit_status") == "paid":
        raise HTTPException(400, "Borg is al betaald")
    busy = await _deps.db.pos_transactions.find_one({
        "company_id": company_id, "purpose": "deposit", "tenant_id": body.tenant_id,
        "$or": [{"status": {"$in": list(OPEN_STATES)}}, {"status": "SUCCESS", "booked": {"$ne": True}}],
    }, {"_id": 0, "transaction_id": 1})
    if busy:
        raise HTTPException(409, "Voor deze borg loopt al een PIN-betaling. Controleer eerst de status; betaal niet opnieuw.")
    await _ensure_indexes()
    if not _creds(terminal):
        raise HTTPException(409, "Koppel eerst de terminal")
    actor = {"id": session.get("account_id"), "name": session.get("employee_name") or "Kiosk"}
    tx = {
        "id": uuid.uuid4().hex, "company_id": company_id, "terminal_id": terminal["id"],
        "transaction_id": f"srp-{uuid.uuid4().hex[:20]}", "category": "sale", "purpose": "deposit",
        "amount_minor": pos_agent.to_cents(body.amount), "currency": body.currency, "status": "PENDING",
        "tenant_id": body.tenant_id, "invoice_ids": [], "created_by": actor["id"], "created_by_name": actor["name"],
        "booked": False, "created_at": _now(), "updated_at": _now(),
    }
    await _deps.db.pos_transactions.insert_one(dict(tx))
    await _audit(actor, "sale_started", "pending", terminal["id"], tx["transaction_id"], request, company_id=company_id)
    _spawn(_run_transaction(tx, terminal))
    return _public_tx(tx)


@router.get("/kiosk/transactions/{transaction_id}")
async def kiosk_transaction(transaction_id: str, session: dict = Depends(_deps.get_kiosk_session)):
    company_id = session["company_id"]
    result = await _transaction_status(company_id, transaction_id)
    if result.get("booked") and result.get("purpose") == "deposit":
        result["payment"] = result.get("extra") or {"deposit": {"id": result.get("payment_id")}}
    elif result.get("booked") and result.get("payment_id"):
        result["payment"] = await _deps.db.payments.find_one({"id": result["payment_id"], "company_id": company_id}, {"_id": 0})
    return result


@router.get("/transactions")
async def list_transactions(
    category: Optional[str] = None, status: Optional[str] = None, limit: int = 100, user: dict = Depends(staff),
):
    query: dict[str, Any] = {"company_id": _deps.company_id_of(user)}
    if category:
        query["category"] = category
    if status:
        query["status"] = status
    rows = await _deps.db.pos_transactions.find(query, {"_id": 0}).sort("created_at", -1).to_list(max(1, min(limit, 500)))
    return [_public_tx(row) for row in rows]


class AdminTxIn(BaseModel):
    terminal_id: str
    category: Literal["void", "refund", "settle"]
    amount: Optional[float] = Field(default=None, gt=0)
    currency: Literal["SRD", "USD", "EUR"] = "SRD"
    original_voucher_no: Optional[int] = None
    original_ref_no: Optional[str] = Field(default=None, max_length=64)
    card_present: bool = False
    reason: str = Field(min_length=3, max_length=300)
    confirm: bool = False


@router.post("/admin-transactions")
async def start_admin_transaction(body: AdminTxIn, request: Request, user: dict = Depends(admin)):
    await _ensure_indexes()
    if not body.confirm:
        raise HTTPException(400, "Bevestiging vereist")
    if body.category == "settle" and user.get("role") not in OWNER_ROLES:
        await _audit(user, "settle", "forbidden", body.terminal_id, request=request)
        raise HTTPException(403, "Alleen de eigenaar kan een dagafsluiting uitvoeren")
    terminal = await _terminal(user, body.terminal_id)
    if not _creds(terminal):
        raise HTTPException(409, "Koppel eerst de terminal")
    extra: dict[str, Any] = {}
    if body.category == "refund":
        if body.amount is None or not body.original_ref_no:
            raise HTTPException(400, "Bedrag en originele referentie zijn verplicht")
        extra["original_ref_no"] = body.original_ref_no
    if body.category == "void":
        if body.original_voucher_no is None:
            raise HTTPException(400, "Origineel bonnummer is verplicht")
        extra["original_voucher_no"] = body.original_voucher_no
    if body.category in ("void", "refund") and body.card_present:
        extra["card_present"] = True
    tx = {
        "id": uuid.uuid4().hex, "company_id": terminal["company_id"], "terminal_id": terminal["id"],
        "transaction_id": f"srp-{body.category[:3]}-{uuid.uuid4().hex[:16]}", "category": body.category,
        "amount_minor": pos_agent.to_cents(body.amount) if body.amount else 0, "currency": body.currency,
        "status": "PENDING", "reason": body.reason.strip(), "created_by": user.get("id"),
        "created_by_name": user.get("name") or user.get("email"), "booked": False, "created_at": _now(), "updated_at": _now(),
    }
    await _deps.db.pos_transactions.insert_one(dict(tx))
    await _audit(user, f"{body.category}_started", "pending", terminal["id"], tx["transaction_id"], request)
    _spawn(_run_transaction(tx, terminal, extra))
    return _public_tx(tx)


@router.get("/terminals/{terminal_id}/terminal-log")
async def terminal_log(
    terminal_id: str, category: Optional[str] = None, status: Optional[str] = None,
    date: Optional[str] = Query(default=None, pattern=r"^\d{4}-\d{2}-\d{2}$"), limit: int = 50, user: dict = Depends(admin),
):
    terminal = await _terminal(user, terminal_id)
    params = {k: v for k, v in {"category": category, "status": status, "date": date, "limit": max(1, min(limit, 500))}.items() if v}
    code, payload = await _agent(terminal, "GET", "/transactions", params=params)
    _agent_failure(code, payload)
    return payload


@router.get("/audit")
async def audit_log(limit: int = 100, user: dict = Depends(owner)):
    rows = await _deps.db.pos_audit_logs.find({"company_id": _deps.company_id_of(user)}, {"_id": 0}).sort("created_at", -1).to_list(max(1, min(limit, 500)))
    return rows


# ------------------------------------------------------------------ displays

class QrShowIn(BaseModel):
    qr_content: str = Field(min_length=1, max_length=2000)
    title: Optional[str] = Field(default=None, max_length=60)
    amount: Optional[str] = Field(default=None, pattern=r"^\d{1,9}(\.\d{1,2})?$")
    currency: Optional[Literal["SRD", "USD", "EUR"]] = None
    timeout_sec: int = Field(default=180, ge=10, le=900)


@router.post("/terminals/{terminal_id}/qr")
async def qr_show(terminal_id: str, body: QrShowIn, request: Request, user: dict = Depends(staff)):
    terminal = await _terminal(user, terminal_id)
    qr_id = f"srq-{uuid.uuid4().hex[:20]}"
    code, payload = await _agent(terminal, "POST", "/qr/show", body={"transaction_id": qr_id, **body.model_dump(exclude_none=True)})
    _agent_failure(code, payload)
    await _audit(user, "qr_show", "ok", terminal_id, qr_id, request)
    return {"qr_id": qr_id, **payload}


@router.get("/terminals/{terminal_id}/qr/{qr_id}")
async def qr_status(terminal_id: str, qr_id: str, user: dict = Depends(staff)):
    if not re.fullmatch(r"[\w-]{4,64}", qr_id):
        raise HTTPException(400, "Ongeldig QR-id")
    terminal = await _terminal(user, terminal_id)
    code, payload = await _agent(terminal, "GET", f"/qr/{qr_id}/status")
    _agent_failure(code, payload)
    return payload


class QrDismissIn(BaseModel):
    outcome: Literal["CANCELLED", "EXPIRED", "FAILED"] = "CANCELLED"
    message: Optional[str] = Field(default=None, max_length=120)


@router.post("/terminals/{terminal_id}/qr/{qr_id}/dismiss")
async def qr_dismiss(terminal_id: str, qr_id: str, body: QrDismissIn, request: Request, user: dict = Depends(staff)):
    if not re.fullmatch(r"[\w-]{4,64}", qr_id):
        raise HTTPException(400, "Ongeldig QR-id")
    terminal = await _terminal(user, terminal_id)
    code, payload = await _agent(terminal, "POST", f"/qr/{qr_id}/dismiss", body=body.model_dump(exclude_none=True))
    _agent_failure(code, payload)
    await _audit(user, "qr_dismiss", body.outcome, terminal_id, qr_id, request)
    return payload


class BasketIn(BaseModel):
    basket_id: str = Field(min_length=1, max_length=64)
    seq: Optional[int] = Field(default=None, ge=0)
    order_number: Optional[str] = Field(default=None, max_length=40)
    title: Optional[str] = Field(default=None, max_length=60)
    currency: Literal["SRD", "USD", "EUR"] = "SRD"
    items: list[dict] = Field(max_length=200)
    subtotal: Optional[str] = None
    discounts: Optional[list[dict]] = None
    taxes: Optional[list[dict]] = None
    total: str = Field(pattern=r"^-?\d{1,9}(\.\d{1,2})?$")
    footer: Optional[str] = Field(default=None, max_length=120)


@router.post("/terminals/{terminal_id}/basket")
async def basket_show(terminal_id: str, body: BasketIn, user: dict = Depends(staff)):
    terminal = await _terminal(user, terminal_id)
    code, payload = await _agent(terminal, "POST", "/basket/show", body=body.model_dump(exclude_none=True))
    _agent_failure(code, payload)
    return payload


@router.get("/terminals/{terminal_id}/basket")
async def basket_status(terminal_id: str, basket_id: Optional[str] = None, user: dict = Depends(staff)):
    terminal = await _terminal(user, terminal_id)
    code, payload = await _agent(terminal, "GET", "/basket/status", params={"basket_id": basket_id} if basket_id else None)
    _agent_failure(code, payload)
    return payload


class BasketClearIn(BaseModel):
    basket_id: str = Field(min_length=1, max_length=64)


@router.post("/terminals/{terminal_id}/basket/clear")
async def basket_clear(terminal_id: str, body: BasketClearIn, user: dict = Depends(staff)):
    terminal = await _terminal(user, terminal_id)
    code, payload = await _agent(terminal, "POST", "/basket/clear", body={"basket_id": body.basket_id})
    _agent_failure(code, payload)
    return payload


class BasketImageIn(BaseModel):
    image_id: str = Field(min_length=1, max_length=64)
    image_hash: Optional[str] = Field(default=None, max_length=64)
    image_b64: str = Field(min_length=8, max_length=524288)


@router.post("/terminals/{terminal_id}/basket/images")
async def basket_image(terminal_id: str, body: BasketImageIn, user: dict = Depends(admin)):
    terminal = await _terminal(user, terminal_id)
    code, payload = await _agent(terminal, "POST", "/basket/image", body=body.model_dump(exclude_none=True))
    _agent_failure(code, payload)
    return payload


@router.get("/terminals/{terminal_id}/basket/images")
async def basket_images(terminal_id: str, user: dict = Depends(admin)):
    terminal = await _terminal(user, terminal_id)
    code, payload = await _agent(terminal, "GET", "/basket/images")
    _agent_failure(code, payload)
    return payload


@router.post("/terminals/{terminal_id}/basket/images/clear")
async def basket_images_clear(terminal_id: str, request: Request, user: dict = Depends(admin)):
    terminal = await _terminal(user, terminal_id)
    code, payload = await _agent(terminal, "POST", "/basket/images/clear", body={})
    _agent_failure(code, payload)
    await _audit(user, "basket_images_clear", "ok", terminal_id, request=request)
    return payload


# ------------------------------------------------------------------- bridge
# De lokale bridge (SuriRentPosBridge.exe) verbindt uitgaand met dit endpoint, haalt opdrachten op
# en voert ze uit tegen de terminalagent op het LAN. Er is geen inkomende poort of VPN nodig.

def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


async def _bridge_company(authorization: Optional[str] = Header(default=None)) -> dict:
    token = (authorization or "").removeprefix("Bearer ").strip()
    doc = await _deps.db.pos_bridges.find_one({"token_hash": _token_hash(token)}, {"_id": 0}) if token else None
    if not doc:
        raise HTTPException(401, "Ongeldige bridge-sleutel")
    return doc


@router.get("/bridge")
async def bridge_status(user: dict = Depends(staff)):
    doc = await _deps.db.pos_bridges.find_one({"company_id": _deps.company_id_of(user)}, {"_id": 0}) or {}
    seen = doc.get("last_seen_ts") or 0
    return {
        "configured": bool(doc), "online": time.time() - seen < 40, "last_seen_at": doc.get("last_seen_at"),
        "version": doc.get("version"), "name": doc.get("name"),
    }


@router.post("/bridge/token")
async def bridge_token(request: Request, user: dict = Depends(admin)):
    """Maakt een nieuwe bridge-sleutel; de oude werkt daarna niet meer. De sleutel wordt maar één keer getoond."""
    await _ensure_indexes()
    company_id = _deps.company_id_of(user)
    token = f"srb_{secrets.token_urlsafe(32)}"
    await _deps.db.pos_bridges.update_one(
        {"company_id": company_id},
        {"$set": {"company_id": company_id, "token_hash": _token_hash(token), "created_at": _now(),
                  "last_seen_ts": 0, "last_seen_at": None, "version": None, "name": None}},
        upsert=True,
    )
    await _audit(user, "bridge_token_created", "ok", request=request)
    return {"token": token}


class BridgePollIn(BaseModel):
    version: Optional[str] = Field(default=None, max_length=40)
    name: Optional[str] = Field(default=None, max_length=80)


@router.post("/bridge/poll")
async def bridge_poll(body: BridgePollIn, bridge: dict = Depends(_bridge_company)):
    company_id = bridge["company_id"]
    await _deps.db.pos_bridges.update_one({"company_id": company_id}, {"$set": {
        "last_seen_ts": time.time(), "last_seen_at": _now(), "version": body.version, "name": body.name,
    }})
    for _ in range(50):
        job = await _deps.db.pos_bridge_jobs.find_one_and_update(
            {"company_id": company_id, "status": "queued", "created_ts": {"$gt": time.time() - BRIDGE_CLAIM_TTL}},
            {"$set": {"status": "claimed", "claimed_ts": time.time()}}, sort=[("created_ts", 1)],
            projection={"_id": 0, "id": 1, "base_url": 1, "method": 1, "path": 1, "params": 1, "headers": 1, "body": 1, "timeout": 1},
        )
        if job:
            return {"job": job}
        await asyncio.sleep(0.5)
    return {"job": None}


class BridgePairIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    base_url: str = Field(min_length=7, max_length=200)
    client_id: str = Field(min_length=1, max_length=200)
    secret: str = Field(min_length=1, max_length=500)
    client_name: str = Field(default="SURIRENT", min_length=1, max_length=40, pattern=r"^[A-Za-z0-9_.-]+$")


@router.post("/bridge/terminal")
async def bridge_register_terminal(body: BridgePairIn, bridge: dict = Depends(_bridge_company)):
    """De Windows-app heeft de terminal lokaal gekoppeld met de pairingcode; hier slaan we de koppeling op."""
    await _ensure_indexes()
    company_id = bridge["company_id"]
    url = _validated_url(body.base_url)
    fields = {"name": body.name.strip(), "via_bridge": True, "client_id": body.client_id,
              "encrypted_secret": encrypt(body.secret), "client_name": body.client_name, "paired_at": _now()}
    existing = await _deps.db.pos_terminals.find_one({"company_id": company_id, "base_url": url}, {"_id": 0, "id": 1})
    if existing:
        await _deps.db.pos_terminals.update_one({"company_id": company_id, "id": existing["id"]}, {"$set": fields})
        terminal_id = existing["id"]
    else:
        terminal_id = uuid.uuid4().hex
        await _deps.db.pos_terminals.insert_one({"id": terminal_id, "company_id": company_id, "base_url": url,
                                                 "created_at": _now(), **fields})
    await _audit(None, "pair_via_bridge", "ok", terminal_id, company_id=company_id)
    return {"ok": True, "terminal_id": terminal_id}


@router.get("/bridge/overview")
async def bridge_overview(bridge: dict = Depends(_bridge_company)):
    """Overzicht voor het dashboard van de Windows-app: terminals en recente transacties van dit bedrijf."""
    company_id = bridge["company_id"]
    terminals = await _deps.db.pos_terminals.find({"company_id": company_id}, {"_id": 0}).to_list(50)
    rows = await _deps.db.pos_transactions.find({"company_id": company_id}, {"_id": 0}).sort("created_at", -1).to_list(15)
    invoice_ids = list({i for row in rows for i in (row.get("invoice_ids") or [])})
    numbers = {}
    if invoice_ids:
        async for inv in _deps.db.invoices.find({"company_id": company_id, "id": {"$in": invoice_ids}}, {"_id": 0, "id": 1, "invoice_number": 1}):
            numbers[inv["id"]] = inv.get("invoice_number")
    transactions = []
    for row in rows:
        item = _public_tx(row)
        item["invoice_numbers"] = [numbers[i] for i in (row.get("invoice_ids") or []) if numbers.get(i)]
        transactions.append(item)
    return {"terminals": [_public_terminal(t) for t in terminals], "transactions": transactions}


async def _bridge_terminal(bridge: dict, terminal_id: Optional[str]) -> dict:
    query = {"company_id": bridge["company_id"], "client_id": {"$ne": None}, "encrypted_secret": {"$ne": None}}
    if terminal_id:
        query["id"] = terminal_id
    doc = await _deps.db.pos_terminals.find_one(query, {"_id": 0}, sort=[("created_at", 1)])
    if not doc:
        raise HTTPException(404, "Geen gekoppelde terminal gevonden")
    return doc


class BridgeSaleIn(BaseModel):
    terminal_id: Optional[str] = None
    amount: str
    currency: Literal["SRD", "USD", "EUR"] = "SRD"
    reference: Optional[str] = Field(default=None, max_length=80)


@router.post("/bridge/sale")
async def bridge_sale(body: BridgeSaleIn, request: Request, bridge: dict = Depends(_bridge_company)):
    """Losse PIN-betaling vanuit de Windows-app (niet aan een factuur gekoppeld; wordt niet automatisch geboekt)."""
    await _ensure_indexes()
    terminal = await _bridge_terminal(bridge, body.terminal_id)
    raw = body.amount.strip().replace(",", ".")
    if not re.fullmatch(r"\d{1,9}(\.\d{1,2})?", raw) or float(raw) <= 0:
        raise HTTPException(422, "Bedrag ongeldig. Gebruik bijvoorbeeld 25.00")
    tx = {
        "id": uuid.uuid4().hex, "company_id": bridge["company_id"], "terminal_id": terminal["id"],
        "transaction_id": f"srp-{uuid.uuid4().hex[:20]}", "category": "sale", "amount_minor": pos_agent.to_cents(float(raw)),
        "currency": body.currency, "status": "PENDING", "tenant_id": None, "invoice_ids": [], "purpose": "bridge",
        "reason": (body.reference or "").strip() or None, "created_by_name": "POS Bridge",
        "booked": True, "created_at": _now(), "updated_at": _now(),
    }
    await _deps.db.pos_transactions.insert_one(dict(tx))
    _spawn(_run_transaction(tx, terminal))
    return _public_tx(tx)


@router.get("/bridge/transactions/{transaction_id}")
async def bridge_transaction(transaction_id: str, bridge: dict = Depends(_bridge_company)):
    return await _transaction_status(bridge["company_id"], transaction_id)


class BridgeAdminTxIn(BaseModel):
    terminal_id: Optional[str] = None
    category: Literal["refund", "settle"]
    amount: Optional[str] = None
    currency: Literal["SRD", "USD", "EUR"] = "SRD"
    original_ref_no: Optional[str] = Field(default=None, max_length=64)
    reason: str = Field(min_length=3, max_length=300)


@router.post("/bridge/admin-tx")
async def bridge_admin_tx(body: BridgeAdminTxIn, request: Request, bridge: dict = Depends(_bridge_company)):
    """Terugbetaling of dagafsluiting vanuit de Windows-app (de pc is met de bridge-sleutel van de beheerder gekoppeld)."""
    await _ensure_indexes()
    terminal = await _bridge_terminal(bridge, body.terminal_id)
    extra: dict[str, Any] = {}
    amount_minor = 0
    if body.category == "refund":
        raw = (body.amount or "").strip().replace(",", ".")
        if not re.fullmatch(r"\d{1,9}(\.\d{1,2})?", raw) or float(raw) <= 0 or not body.original_ref_no:
            raise HTTPException(422, "Bedrag en originele referentie zijn verplicht")
        amount_minor = pos_agent.to_cents(float(raw))
        extra["original_ref_no"] = body.original_ref_no
    tx = {
        "id": uuid.uuid4().hex, "company_id": bridge["company_id"], "terminal_id": terminal["id"],
        "transaction_id": f"srp-{body.category[:3]}-{uuid.uuid4().hex[:16]}", "category": body.category,
        "amount_minor": amount_minor, "currency": body.currency, "status": "PENDING", "reason": body.reason.strip(),
        "created_by_name": "POS Bridge", "booked": False, "created_at": _now(), "updated_at": _now(),
    }
    await _deps.db.pos_transactions.insert_one(dict(tx))
    _spawn(_run_transaction(tx, terminal, extra))
    return _public_tx(tx)


@router.get("/bridge/basket/images")
async def bridge_basket_images(terminal_id: Optional[str] = None, bridge: dict = Depends(_bridge_company)):
    terminal = await _bridge_terminal(bridge, terminal_id)
    code, payload = await _agent(terminal, "GET", "/basket/images")
    _agent_failure(code, payload)
    return payload


@router.post("/bridge/basket/images/clear")
async def bridge_basket_images_clear(terminal_id: Optional[str] = None, bridge: dict = Depends(_bridge_company)):
    terminal = await _bridge_terminal(bridge, terminal_id)
    code, payload = await _agent(terminal, "POST", "/basket/images/clear", body={})
    _agent_failure(code, payload)
    return payload


class BridgeQrIn(BaseModel):
    terminal_id: Optional[str] = None
    qr_content: str = Field(min_length=1, max_length=2000)
    title: Optional[str] = Field(default=None, max_length=60)
    amount: Optional[str] = None
    currency: Optional[Literal["SRD", "USD", "EUR"]] = None
    timeout_sec: int = Field(default=180, ge=10, le=900)


@router.post("/bridge/qr")
async def bridge_qr_show(body: BridgeQrIn, bridge: dict = Depends(_bridge_company)):
    terminal = await _bridge_terminal(bridge, body.terminal_id)
    data = body.model_dump(exclude_none=True, exclude={"terminal_id"})
    data["qr_content"] = data["qr_content"].strip()
    if "amount" in data:
        raw = str(data["amount"]).strip().replace(",", ".")
        if not re.fullmatch(r"\d{1,9}(\.\d{1,2})?", raw):
            raise HTTPException(422, "Bedrag ongeldig. Gebruik bijvoorbeeld 25.00")
        data["amount"] = raw
    qr_id = f"srq-{uuid.uuid4().hex[:20]}"
    code, payload = await _agent(terminal, "POST", "/qr/show", body={"transaction_id": qr_id, **data})
    _agent_failure(code, payload)
    return {"qr_id": qr_id, "terminal_id": terminal["id"], **payload}


@router.get("/bridge/qr/{qr_id}")
async def bridge_qr_status(qr_id: str, terminal_id: Optional[str] = None, bridge: dict = Depends(_bridge_company)):
    if not re.fullmatch(r"[\w-]{4,64}", qr_id):
        raise HTTPException(400, "Ongeldig QR-id")
    terminal = await _bridge_terminal(bridge, terminal_id)
    code, payload = await _agent(terminal, "GET", f"/qr/{qr_id}/status")
    _agent_failure(code, payload)
    return payload


@router.post("/bridge/qr/{qr_id}/dismiss")
async def bridge_qr_dismiss(qr_id: str, terminal_id: Optional[str] = None, bridge: dict = Depends(_bridge_company)):
    if not re.fullmatch(r"[\w-]{4,64}", qr_id):
        raise HTTPException(400, "Ongeldig QR-id")
    terminal = await _bridge_terminal(bridge, terminal_id)
    code, payload = await _agent(terminal, "POST", f"/qr/{qr_id}/dismiss", body={"outcome": "CANCELLED"})
    _agent_failure(code, payload)
    return payload


class BridgeBasketIn(BaseModel):
    terminal_id: Optional[str] = None
    basket_id: str = Field(min_length=1, max_length=64)
    title: Optional[str] = Field(default=None, max_length=60)
    currency: Literal["SRD", "USD", "EUR"] = "SRD"
    items: list[dict] = Field(max_length=200)
    total: str = Field(pattern=r"^-?\d{1,9}(\.\d{1,2})?$")
    footer: Optional[str] = Field(default=None, max_length=120)


@router.post("/bridge/basket")
async def bridge_basket_show(body: BridgeBasketIn, bridge: dict = Depends(_bridge_company)):
    terminal = await _bridge_terminal(bridge, body.terminal_id)
    code, payload = await _agent(terminal, "POST", "/basket/show", body=body.model_dump(exclude_none=True, exclude={"terminal_id"}))
    _agent_failure(code, payload)
    return payload


@router.post("/bridge/basket/clear")
async def bridge_basket_clear(body: BasketClearIn, terminal_id: Optional[str] = None, bridge: dict = Depends(_bridge_company)):
    terminal = await _bridge_terminal(bridge, terminal_id)
    code, payload = await _agent(terminal, "POST", "/basket/clear", body={"basket_id": body.basket_id})
    _agent_failure(code, payload)
    return payload


class BridgeResultIn(BaseModel):
    job_id: str
    http_status: Optional[int] = None
    payload: Optional[dict] = None
    error: Optional[str] = Field(default=None, max_length=300)


@router.post("/bridge/result")
async def bridge_result(body: BridgeResultIn, bridge: dict = Depends(_bridge_company)):
    result = await _deps.db.pos_bridge_jobs.update_one(
        {"id": body.job_id, "company_id": bridge["company_id"], "status": "claimed"},
        {"$set": {"status": "done", "http_status": body.http_status, "payload": body.payload or {}, "error": body.error}},
    )
    if not result.modified_count:
        raise HTTPException(404, "Opdracht niet gevonden of al afgerond")
    return {"ok": True}