"""Capability-scoped rent checkouts using the landlord's existing payment accounts."""
from __future__ import annotations

import asyncio
import hashlib
import logging
import re
import secrets
import time
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Literal

import stripe
from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field

import payment_audit
from . import _deps, company_mope as mope, company_stripe as cards, company_uni5pay as uni5pay

router = APIRouter()
log = logging.getLogger("uvicorn.error")
METHODS = Literal["creditcard", "ideal", "mope", "uni5pay_link"]


class _ProviderMismatch(HTTPException):
    pass


async def cash_payment_reservations(body, company_id: str):
    if body.method != "contant" or body.category not in {"huur", "vooruitbetaling"}:
        return []
    query = {
        "company_id": company_id, "tenant_id": body.tenant_id,
        "rent_checkout_reservation": {"$exists": True, "$nin": [None, ""]},
        "archived": {"$ne": True}, "status": {"$nin": ["cancelled", "archived", "void"]},
    }
    if body.invoice_ids:
        query["id"] = {"$in": body.invoice_ids}
    return await _deps.db.invoices.find(query, {"_id": 0, "id": 1, "rent_checkout_reservation": 1}).to_list(None)


def require_cash_risk_acknowledgement(body, invoices):
    if invoices and not body.acknowledge_online_payment_risk:
        raise HTTPException(409, {
            "code": "online_payment_risk",
            "message": "Er loopt een online betaling. Deze kan alsnog binnenkomen. "
                       "Controleer en betaal een eventuele dubbele ontvangst handmatig terug. "
                       "Wilt u de contante betaling toch registreren?",
        })


async def validate_cash_payment_reservations(body, company_id: str, invoices):
    for reservation in {invoice["rent_checkout_reservation"] for invoice in invoices}:
        link = await _deps.db.rent_checkouts.find_one({
            "company_id": company_id, "tenant_id": body.tenant_id, "attempt_id": reservation,
        }, {"_id": 0, "kind": 1, "status": 1})
        if link and link.get("kind") in {"termijnen", "restschuld"}:
            raise HTTPException(409, "Voor deze online betaling van termijnen of restschuld blijft contant geblokkeerd. Controleer eerst de online betaling.")
        if not link or link.get("status") != "pending":
            raise HTTPException(409, "Deze online betaling wordt verwerkt of vereist controle. Registreer niet opnieuw.")


@asynccontextmanager
async def cash_payment_claims(body, company_id: str, actor_id: str | None = None):
    if body.method == "contant" and body.cash_request_id:
        existing = await _deps.db.payments.find_one({
            "company_id": company_id, "cash_request_id": body.cash_request_id,
        }, {"_id": 0, "id": 1})
        if existing:
            raise HTTPException(409, "Deze contante betaling is al geregistreerd of vereist controle. Registreer niet opnieuw.")
    invoices = await cash_payment_reservations(body, company_id)
    if not invoices:
        yield {}
        return
    await validate_cash_payment_reservations(body, company_id, invoices)
    require_cash_risk_acknowledgement(body, invoices)
    if not body.cash_request_id:
        raise HTTPException(400, "De contante betaling mist een uniek verzoeknummer. Vernieuw de pagina en controleer de betaling.")
    claims = []
    reservations = {}
    try:
        for invoice in invoices:
            reservation = invoice["rent_checkout_reservation"]
            if reservation in reservations.values():
                reservations[invoice["id"]] = reservation
                continue
            link = await _deps.db.rent_checkouts.find_one({
                "company_id": company_id, "tenant_id": body.tenant_id,
                "attempt_id": reservation, "status": "pending",
            }, {"_id": 0})
            if not link or link.get("kind") in {"termijnen", "restschuld"}:
                raise HTTPException(409, "Deze betaling wordt verwerkt of vereist controle. Registreer niet opnieuw.")
            acquired = await _deps.db.rent_checkouts.update_one(
                {"id": link["id"], "company_id": company_id, "status": "pending", "attempt_id": reservation},
                {"$set": {"status": "cash_processing", "attempted_at": _now()}},
            )
            if not acquired.modified_count:
                raise HTTPException(409, "De online betaling wordt verwerkt. Controleer de status en probeer opnieuw.")
            claims.append(link)
            reservations[invoice["id"]] = reservation
    except Exception:
        for link in claims:
            await _deps.db.rent_checkouts.update_one(
                {"id": link["id"], "company_id": company_id, "status": "cash_processing",
                 "attempt_id": link.get("attempt_id")},
                {"$set": {"status": "pending", "attempted_at": link.get("attempted_at") or _now()}},
            )
        raise
    try:
        yield reservations
    except Exception:
        for link in claims:
            await _deps.db.rent_checkouts.update_one(
                {"id": link["id"], "company_id": company_id, "status": "cash_processing",
                 "attempt_id": link.get("attempt_id")},
                {"$set": {"status": "review", "review_reason": "cash_payment_unconfirmed"}},
            )
        raise
    else:
        for link in claims:
            restored = await _deps.db.rent_checkouts.update_one(
                {"id": link["id"], "company_id": company_id, "status": "cash_processing",
                 "attempt_id": link.get("attempt_id")},
                {"$set": {"status": "pending", "attempted_at": link.get("attempted_at") or _now()},
                 "$unset": {"last_checked": ""}},
            )
            if not restored.matched_count:
                raise HTTPException(502, "De contante betaling is geregistreerd, maar de online status vereist controle. Registreer niet opnieuw.")
            if link.get("method") in {"creditcard", "ideal"}:
                invoice_ids = [invoice_id for invoice_id, reservation in reservations.items()
                               if reservation == link.get("attempt_id")]
                asyncio.create_task(_cancel_after_cash(link, actor_id, body.cash_request_id, invoice_ids))


@asynccontextmanager
async def cash_debt_checkout_claim(body, tenant_id: str, company_id: str):
    if body.method != "contant":
        yield None
        return
    if body.cash_request_id and await _deps.db.payments.find_one({
        "company_id": company_id, "cash_request_id": body.cash_request_id,
    }, {"_id": 0, "id": 1}):
        raise HTTPException(409, "Deze contante betaling is al geregistreerd of vereist controle. Registreer niet opnieuw.")
    tenant = await _deps.db.tenants.find_one({
        "id": tenant_id, "company_id": company_id, "status": "archived",
    }, {"_id": 0})
    reservation = (tenant or {}).get("debt_checkout_reservation")
    if not reservation:
        yield None
        return
    link = await _deps.db.rent_checkouts.find_one({
        "id": reservation, "company_id": company_id, "tenant_id": tenant_id,
        "kind": "restschuld", "status": "pending",
    }, {"_id": 0})
    if not link:
        raise HTTPException(409, "Deze online betaling wordt verwerkt of vereist controle. Registreer niet opnieuw.")
    require_cash_risk_acknowledgement(body, [link])
    if not body.cash_request_id or body.expected_amount is None:
        raise HTTPException(400, "De contante betaling mist een uniek verzoeknummer of verwacht bedrag. Vernieuw het overzicht.")
    if (tenant.get("move_out_deposit_id") != link.get("move_out_deposit_id")
            or (tenant.get("currency_at_move_out") or "SRD") != link.get("currency")
            or mope._amount_to_cents(body.expected_amount) != link.get("amount_cents")
            or mope._amount_to_cents(tenant.get("outstanding_after_move_out") or 0) != link.get("amount_cents")):
        raise HTTPException(409, "De restschuld is gewijzigd. Vernieuw het overzicht voordat u betaalt.")
    claim = await _deps.db.rent_checkouts.update_one(
        {"id": link["id"], "company_id": company_id, "status": "pending", "attempt_id": link.get("attempt_id")},
        {"$set": {"status": "cash_processing", "attempted_at": _now()}},
    )
    if not claim.modified_count:
        raise HTTPException(409, "De online betaling wordt verwerkt. Controleer de status voordat u opnieuw betaalt.")
    try:
        yield link
    except Exception:
        await _deps.db.rent_checkouts.update_one(
            {"id": link["id"], "company_id": company_id, "status": "cash_processing", "attempt_id": link.get("attempt_id")},
            {"$set": {"status": "review", "review_reason": "cash_payment_unconfirmed"}},
        )
        raise
    else:
        restored = await _deps.db.rent_checkouts.update_one(
            {"id": link["id"], "company_id": company_id, "status": "cash_processing", "attempt_id": link.get("attempt_id")},
            {"$set": {"status": "pending", "attempted_at": link.get("attempted_at") or _now()},
             "$unset": {"last_checked": ""}},
        )
        if not restored.matched_count:
            raise HTTPException(502, "De contante betaling is geregistreerd, maar de online status vereist controle. Registreer niet opnieuw.")
        if link.get("method") in {"creditcard", "ideal"}:
            asyncio.create_task(_cancel_after_cash(link, None, body.cash_request_id, []))


async def cash_installment_checkout_risk(body, plan: dict):
    if body.method != "contant":
        return None
    if body.cash_request_id and await _deps.db.payments.find_one({
        "company_id": plan["company_id"], "cash_request_id": body.cash_request_id,
    }, {"_id": 0, "id": 1}):
        raise HTTPException(409, "Deze contante betaling is al geregistreerd of vereist controle. Registreer niet opnieuw.")
    claim_id = plan.get("payment_claim_id")
    if not claim_id:
        return None
    link = await _deps.db.rent_checkouts.find_one({
        "id": claim_id, "company_id": plan["company_id"], "tenant_id": plan["tenant_id"],
        "kind": "termijnen", "status": "pending",
    }, {"_id": 0})
    if not link:
        raise HTTPException(409, "Deze regeling wordt verwerkt of vereist controle. Registreer niet opnieuw.")
    from .installment_checkout import cash_adjusted_invoice_ids
    await cash_adjusted_invoice_ids(link)
    require_cash_risk_acknowledgement(body, [link])
    if not body.cash_request_id:
        raise HTTPException(400, "De contante betaling mist een uniek verzoeknummer. Vernieuw het overzicht.")
    return link


@asynccontextmanager
async def cash_installment_checkout_claim(body, plan: dict, actor_id: str | None = None):
    link = await cash_installment_checkout_risk(body, plan)
    if not link:
        yield None
        return
    claim = await _deps.db.rent_checkouts.update_one(
        {"id": link["id"], "company_id": link["company_id"], "status": "pending",
         "attempt_id": link.get("attempt_id")},
        {"$set": {"status": "cash_processing", "attempted_at": _now(), "cash_modified": True}},
    )
    if not claim.modified_count:
        raise HTTPException(409, "De online betaling wordt verwerkt. Controleer de status voordat u opnieuw betaalt.")
    try:
        yield link
    except Exception:
        await _deps.db.rent_checkouts.update_one(
            {"id": link["id"], "company_id": link["company_id"], "status": "cash_processing",
             "attempt_id": link.get("attempt_id")},
            {"$set": {"status": "review", "review_reason": "cash_payment_unconfirmed"}},
        )
        raise
    else:
        restored = await _deps.db.rent_checkouts.update_one(
            {"id": link["id"], "company_id": link["company_id"], "status": "cash_processing",
             "attempt_id": link.get("attempt_id")},
            {"$set": {"status": "pending", "attempted_at": link.get("attempted_at") or _now()},
             "$unset": {"last_checked": ""}},
        )
        if not restored.matched_count:
            raise HTTPException(502, "De contante betaling is geregistreerd, maar de online status vereist controle. Registreer niet opnieuw.")
        if link.get("method") in {"creditcard", "ideal"}:
            asyncio.create_task(_cancel_after_cash(
                link, actor_id, body.cash_request_id,
                [row["id"] for row in link.get("installment_invoice_snapshot") or []],
            ))


async def _cancel_after_cash(link: dict, actor_id: str | None, cash_request_id: str, invoice_ids: list[str]):
    try:
        payment = await _deps.db.payments.find_one({
            "company_id": link["company_id"], "tenant_id": link["tenant_id"], "cash_request_id": cash_request_id,
        }, {"_id": 0, "allocations": 1, "kind": 1, "status": 1})
        applicable = (payment and payment.get("status") == "approved" and (
            (link.get("kind") == "restschuld" and payment.get("kind") == "restschuld")
            or any(item.get("invoice_id") in invoice_ids for item in payment.get("allocations", []))
        ))
        if not applicable:
            return
        await admin_cancel_checkout(link["id"], {
            "company_id": link["company_id"], "active_company_id": link["company_id"],
            "role": "admin", "id": actor_id,
        })
    except Exception:
        log.warning("Automatische annulering na contante betaling niet bevestigd: checkout %s", link["id"], exc_info=True)


class CheckoutIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    invoice_ids: list[str] = Field(min_length=1, max_length=48)


class StartIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    method: METHODS
    invoice_ids: list[str] | None = Field(default=None, min_length=1, max_length=60)


class ConfirmDuplicateRefundIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    amount: float = Field(gt=0, allow_inf_nan=False)
    currency: Literal["SRD", "USD", "EUR"]


def _checkout_admin(user: dict) -> str:
    cid = _deps.company_id_of(user)
    if not cid or user.get("staff") or user.get("role") not in {"admin", "owner", "superadmin"}:
        raise HTTPException(403, "Alleen de beheerder kan online betalingen beheren.")
    return cid


@router.post("/payments/{payment_id}/confirm-duplicate-refund")
async def confirm_duplicate_refund(
    payment_id: str, body: ConfirmDuplicateRefundIn, user: dict = Depends(_deps.get_current_user),
):
    cid = _checkout_admin(user)
    payment = await _deps.db.payments.find_one({"id": payment_id, "company_id": cid}, {"_id": 0})
    if not payment:
        raise HTTPException(404, "Betaling niet gevonden.")
    amount = payment.get("duplicate_receipt_amount")
    if (payment.get("duplicate_receipt_state") != "review" or amount is None
            or mope._amount_to_cents(amount) != mope._amount_to_cents(body.amount)
            or payment.get("currency") != body.currency):
        raise HTTPException(409, "Het aandachtspunt is gewijzigd. Controleer het bedrag opnieuw.")
    changes = {
        "duplicate_receipt_state": "refund_reported",
        "duplicate_refund_reported_at": _now().isoformat(),
        "duplicate_refund_reported_by": user.get("id") or user.get("sub"),
    }
    event = payment_audit.status_event(
        payment, "duplicate_refund_reported", user.get("id") or user.get("sub"),
        user.get("name") or user.get("email"), payment.get("status"),
        details={"amount": amount, "currency": body.currency, "source": "manual_confirmation"},
        changes=changes,
    )
    updated = await _deps.db.payments.update_one(
        {"id": payment_id, "company_id": cid, "duplicate_receipt_state": "review",
         "duplicate_receipt_amount": amount, "currency": body.currency, "status": payment.get("status")},
        {"$set": changes, "$push": {"payment_audit": event}},
    )
    if not updated.matched_count:
        raise HTTPException(409, "Het aandachtspunt is gewijzigd. Controleer het bedrag opnieuw.")
    return {"ok": True}


def _admin_checkout(link: dict, tenant: dict, uni5pay_order_no=None) -> dict:
    return {
        "id": link["id"], "tenant_name": tenant.get("name") or "Onbekende huurder",
        "kind": link.get("kind") or "huur", "status": link["status"],
        "method": link.get("method"), "provider_reference": link.get("provider_id"),
        "uni5pay_order_no": uni5pay_order_no,
        "amount_cents": link.get("amount_cents"), "currency": link.get("currency"),
        "attempted_at": link.get("attempted_at"),
        "invoices": [{"invoice_number": row.get("invoice_number")}
                     for row in link.get("invoice_snapshot") or []],
        "can_cancel": link["status"] == "pending" and link.get("method") in {"creditcard", "ideal"},
    }


@router.get("/rent-checkouts/active")
async def admin_active_checkouts(response: Response, offset: int = 0, user: dict = Depends(_deps.get_current_user)):
    cid = _checkout_admin(user)
    if offset < 0:
        raise HTTPException(400, "Ongeldige pagina.")
    _private(response)
    rows = await _deps.db.rent_checkouts.find(
        {"company_id": cid, "status": {"$in": ["pending", "creating", "processing", "cash_processing", "review"]}},
        {"_id": 0},
    ).sort([("attempted_at", -1), ("id", 1)]).skip(offset).limit(51).to_list(51)
    tenant_ids = list({row["tenant_id"] for row in rows[:50]})
    tenants = await _deps.db.tenants.find(
        {"company_id": cid, "id": {"$in": tenant_ids}}, {"_id": 0, "id": 1, "name": 1},
    ).to_list(None)
    by_id = {tenant["id"]: tenant for tenant in tenants}
    uni5pay_ids = list({row["provider_id"] for row in rows[:50]
                        if row.get("method") == "uni5pay_link" and row.get("provider_id")})
    orders = {}
    if uni5pay_ids:
        transactions = await _deps.db.kiosk_uni5pay_payments.find(
            {"company_id": cid, "id": {"$in": uni5pay_ids}},
            {"_id": 0, "id": 1, "tenant_id": 1, "ext_order_no": 1},
        ).to_list(None)
        orders = {(tx["id"], tx.get("tenant_id")): tx.get("ext_order_no") for tx in transactions}
    return {"items": [_admin_checkout(
                row, by_id.get(row["tenant_id"], {}),
                orders.get((row.get("provider_id"), row["tenant_id"])) if row.get("method") == "uni5pay_link" else None,
            ) for row in rows[:50]],
            "has_more": len(rows) > 50}


@router.post("/rent-checkouts/{checkout_id}/refresh")
async def admin_refresh_checkout(checkout_id: str, user: dict = Depends(_deps.get_current_user)):
    cid = _checkout_admin(user)
    link = await _deps.db.rent_checkouts.find_one({"id": checkout_id, "company_id": cid}, {"_id": 0})
    if not link:
        raise HTTPException(404, "Online betaling niet gevonden.")
    if link["status"] != "pending":
        raise HTTPException(409, "Deze betaling kan niet automatisch worden gecontroleerd. Neem contact op met ondersteuning.")
    result = await _sync(link, force=True)
    return {"status": result["status"]}


@router.post("/rent-checkouts/{checkout_id}/cancel")
async def admin_cancel_checkout(checkout_id: str, user: dict = Depends(_deps.get_current_user)):
    cid = _checkout_admin(user)
    link = await _deps.db.rent_checkouts.find_one({"id": checkout_id, "company_id": cid}, {"_id": 0})
    if not link:
        raise HTTPException(404, "Online betaling niet gevonden.")
    if link["status"] != "pending" or link.get("method") not in {"creditcard", "ideal"}:
        raise HTTPException(409, "Deze betaling kan hier niet worden geannuleerd. Controleer de status bij de provider.")
    claimed = await _deps.db.rent_checkouts.update_one(
        {"id": checkout_id, "company_id": cid, "status": "pending", "attempt_id": link.get("attempt_id")},
        {"$set": {"status": "processing", "attempted_at": _now(),
                  "cancel_requested_at": _now(), "cancel_requested_by": user.get("id") or user.get("sub")}},
    )
    if not claimed.modified_count:
        raise HTTPException(409, "De betaling wordt al verwerkt. Controleer de status voordat u opnieuw betaalt.")
    error = None
    try:
        tx = await _provider_tx(link)
        try:
            matches_amount = mope._amount_to_cents(tx["amount"]) == link["amount_cents"]
        except (KeyError, TypeError, ValueError, HTTPException):
            matches_amount = False
        if not matches_amount or tx.get("currency") != link["currency"]:
            raise _ProviderMismatch(502, "De betaalgegevens komen niet overeen; controle is nodig.")
        if tx.get("status") == "pending":
            stripe_tx = await _deps.db.kiosk_stripe_payments.find_one(
                {"payment_intent_id": link["provider_id"], "company_id": cid, "tenant_id": link["tenant_id"]},
                {"_id": 0},
            )
            if not stripe_tx:
                raise HTTPException(502, "De Stripe-betaling is niet gevonden.")
            company = await cards._cfg_doc(cid)
            key = ((company.get("stripe_config") or {}).get(stripe_tx["mode"]) or {}).get("secret_key")
            if not key:
                raise HTTPException(502, "De Stripe-sleutel voor deze betaling ontbreekt.")
            await asyncio.to_thread(stripe.PaymentIntent.cancel, link["provider_id"], api_key=key)
    except stripe.error.StripeError as exc:
        log.warning("Stripe-annulering niet bevestigd voor checkout %s", checkout_id, exc_info=True)
        error = HTTPException(502, "Annulering is niet bevestigd. Controleer de status voordat u opnieuw betaalt.")
    except Exception as exc:
        error = exc
    restored = await _deps.db.rent_checkouts.update_one(
        {"id": checkout_id, "company_id": cid, "status": "processing", "attempt_id": link.get("attempt_id")},
        {"$set": {"status": "pending", "attempted_at": link.get("attempted_at") or _now()},
         "$unset": {"last_checked": ""}},
    )
    if not restored.modified_count:
        raise HTTPException(502, "De betaalstatus vereist controle. Betaal niet opnieuw.")
    if error:
        if isinstance(error, _ProviderMismatch):
            await _mark_provider_mismatch(link)
        raise error
    current = await _deps.db.rent_checkouts.find_one({"id": checkout_id, "company_id": cid}, {"_id": 0})
    result = await _sync(current)
    return {"status": result["status"]}


def _now():
    return datetime.now(timezone.utc)


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode("ascii")).hexdigest()


def _private(response: Response):
    response.headers["Cache-Control"] = "no-store"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["X-Robots-Tag"] = "noindex, nofollow"


def _origin():
    return uni5pay.provider._public_origin("APP_PUBLIC_URL", "PUBLIC_APP_URL", "REACT_APP_BACKEND_URL")


async def _invoices(ids: list[str], company_id: str, tenant_id: str | None = None):
    query = {"id": {"$in": ids}, "company_id": company_id}
    if tenant_id:
        query["tenant_id"] = tenant_id
    rows = await _deps.db.invoices.find(query, {"_id": 0}).to_list(60)
    if len(rows) != len(ids) or any(
        row.get("status") in {"archived", "cancelled", "void"} or row.get("archived") for row in rows
    ):
        raise HTTPException(400, "Een geselecteerde huurfactuur is niet beschikbaar.")
    if len({row.get("tenant_id") for row in rows}) != 1 or len({row.get("currency") or "SRD" for row in rows}) != 1:
        raise HTTPException(400, "Selecteer facturen van dezelfde huurder en valuta.")
    if (rows[0].get("currency") or "SRD") not in {"SRD", "USD", "EUR"}:
        raise HTTPException(400, "Deze factuurvaluta wordt niet ondersteund.")
    enriched = await _deps.enrich_rent_invoices(rows)
    raw_by_id = {row["id"]: row for row in rows}
    for row in enriched:
        raw = raw_by_id[row["id"]]
        total = raw.get("amount_due")
        if total is None:
            total = raw.get("amount") or 0
        paid = raw.get("paid_amount")
        if paid is None:
            paid = row.get("paid_amount") or 0
        row["remaining_amount"] = round(max(0.0, float(total) - float(paid)), 2)
    return enriched


def _total(rows: list[dict]) -> int:
    return sum(mope._amount_to_cents(row["remaining_amount"]) for row in rows if row["remaining_amount"] > 0)


def _check_currency(rows: list[dict], currency: str):
    if any((row.get("currency") or "SRD") != currency for row in rows):
        raise HTTPException(409, "De factuurvaluta is gewijzigd. Vraag uw verhuurder om een nieuwe betaallink.")


def _invoice_summary(rows: list[dict]):
    return [{key: row.get(key) for key in (
        "id", "invoice_number", "period_month", "period_year", "remaining_amount",
    )} for row in rows]


async def _methods(company_id: str, currency: str):
    available = []
    if await _deps.company_has_plan_feature(company_id, "allow_stripe"):
        config = cards._active((await cards._cfg_doc(company_id)).get("stripe_config") or {})
        if config["enabled"]:
            available.extend(
                {"id": "creditcard" if method == "card" else method,
                 "label": "Creditcard" if method == "card" else "iDEAL", "mode": config["mode"]}
                for method in config["methods"]
            )
    if await _deps.company_has_plan_feature(company_id, "allow_mope"):
        if mope._active(await mope._config(company_id)):
            available.append({"id": "mope", "label": "Mopé"})
    if currency == "SRD" and await _deps.company_has_plan_feature(company_id, "allow_uni5pay"):
        config = uni5pay._active(await uni5pay._config(company_id))
        if config["enabled"]:
            available.append({"id": "uni5pay_link", "label": "Uni5Pay+", "mode": config["mode"]})
    return available


async def _load(token: str):
    if not re.fullmatch(r"[A-Za-z0-9_-]{32}", token):
        raise HTTPException(404, "Betaallink niet gevonden.")
    link = await _deps.db.rent_checkouts.find_one({"token_hash": _hash(token)}, {"_id": 0})
    if not link:
        raise HTTPException(404, "Betaallink niet gevonden.")
    expiry = link["expires_at"]
    if expiry.replace(tzinfo=timezone.utc) <= _now():
        raise HTTPException(410, "Deze betaallink is verlopen. Vraag uw verhuurder om een nieuwe link.")
    if link.get("kind") == "restschuld":
        await _debt_tenant(link)
    else:
        tenant = await _deps.db.tenants.find_one(
            {"id": link["tenant_id"], "company_id": link["company_id"]}, {"_id": 0, "id": 1, "status": 1},
        )
        if not tenant or tenant.get("status") == "archived":
            raise HTTPException(410, "Deze betaallink is niet meer beschikbaar.")
    return link


async def _debt_tenant(link: dict):
    tenant = await _deps.db.tenants.find_one({
        "id": link["tenant_id"], "company_id": link["company_id"], "status": "archived",
        "move_out_deposit_id": link.get("move_out_deposit_id"),
    }, {"_id": 0})
    if not tenant or (tenant.get("currency_at_move_out") or "SRD") != link["currency"]:
        raise HTTPException(410, "Deze restschuld-betaallink is niet meer beschikbaar.")
    return tenant


def _debt_cents(tenant: dict) -> int:
    amount = float(tenant.get("outstanding_after_move_out") or 0)
    return mope._amount_to_cents(amount) if amount > 0 else 0


@router.post("/tenants/{tenant_id}/debt-checkout/sms")
async def send_debt_checkout(tenant_id: str, user: dict = Depends(_deps.get_current_user)):
    cid = _deps.company_id_of(user)
    if not cid or user.get("staff") or user.get("role") not in {"admin", "superadmin", "boekhouder"}:
        raise HTTPException(403, "Alleen een beheerder of boekhouder kan een restschuld-betaallink versturen.")
    tenant = await _deps.db.tenants.find_one(
        {"id": tenant_id, "company_id": cid, "status": "archived"}, {"_id": 0},
    )
    if not tenant:
        raise HTTPException(404, "Gearchiveerde huurder niet gevonden.")
    amount = float(tenant.get("outstanding_after_move_out") or 0)
    if amount <= 0:
        raise HTTPException(409, "Geen restschuld openstaand.")
    if not tenant.get("move_out_deposit_id"):
        raise HTTPException(409, "De vertrekreferentie voor deze restschuld ontbreekt. Controleer eerst de borgafrekening.")
    if tenant.get("debt_checkout_reservation"):
        raise HTTPException(409, "Voor deze restschuld loopt al een online betaling. Verstuur geen tweede betaallink.")
    currency = tenant.get("currency_at_move_out") or "SRD"
    if not tenant.get("phone"):
        raise HTTPException(400, "De huurder heeft geen beschikbaar telefoonnummer.")
    if not await _methods(cid, currency):
        raise HTTPException(400, "Activeer eerst een online betaalmethode onder Betaalmethoden.")
    return await _deliver_checkout_sms({
        "company_id": cid, "tenant_id": tenant_id, "kind": "restschuld",
        "move_out_deposit_id": tenant.get("move_out_deposit_id"), "currency": currency,
        "amount_cents": mope._amount_to_cents(amount), "invoice_ids": [], "invoice_snapshot": [],
    }, tenant, label="Restschuld", purpose="Restschuld-betaallink")


@router.post("/rent-checkouts")
async def send_checkout(body: CheckoutIn, user: dict = Depends(_deps.get_current_user)):
    cid = _deps.company_id_of(user)
    if not cid or user.get("role") not in {"admin", "owner", "superadmin"}:
        raise HTTPException(403, "Alleen de beheerder kan een huur-betaallink versturen.")
    return await _send_checkout(body.invoice_ids, cid)


async def _send_checkout(
    invoice_ids: list[str], cid: str, *, message_prefix: str = "",
    max_segments: int = 1, purpose: str = "Huur-betaallink",
    focus_invoice_id: str | None = None, focus_label: str = "Factuur",
    whatsapp_fallback: dict | None = None,
):
    ids = list(dict.fromkeys(invoice_ids))
    if not ids or len(ids) > 60:
        raise HTTPException(400, "Selecteer tussen 1 en 60 huurfacturen.")
    invoices = await _invoices(ids, cid)
    cents = _total(invoices)
    if not cents:
        raise HTTPException(400, "Deze huurfacturen zijn al voldaan.")
    tenant_id = invoices[0]["tenant_id"]
    tenant = await _deps.db.tenants.find_one({"id": tenant_id, "company_id": cid}, {"_id": 0})
    if not tenant or tenant.get("status") == "archived" or not tenant.get("phone"):
        raise HTTPException(400, "De huurder heeft geen beschikbaar telefoonnummer.")
    currency = invoices[0].get("currency") or "SRD"
    if not await _methods(cid, currency):
        raise HTTPException(400, "Activeer eerst een online betaalmethode onder Betaalmethoden.")
    if focus_invoice_id is not None:
        focus = next((row for row in invoices if row["id"] == focus_invoice_id), None)
        focus_cents = mope._amount_to_cents(focus["remaining_amount"]) if focus else 0
        message_prefix += (
            f"{focus_label} {currency} {Decimal(focus_cents) / 100:.2f}. "
            f"Overig open {currency} {Decimal(cents - focus_cents) / 100:.2f}. "
        )
    return await _deliver_checkout_sms({
        "company_id": cid, "tenant_id": tenant_id, "invoice_ids": ids,
        "currency": currency, "amount_cents": cents, "invoice_snapshot": _invoice_summary(invoices),
    }, tenant, message_prefix=message_prefix, purpose=purpose, max_segments=max_segments,
        label="Totaal" if focus_invoice_id is not None else "Huurbetaling",
        whatsapp_fallback=whatsapp_fallback)


async def send_automatic_invoice_checkout(invoice: dict, tenant: dict, *, purpose: str,
                                          focus_label: str, whatsapp_fallback: dict,
                                          message_prefix: str = ""):
    cid, tenant_id = invoice["company_id"], invoice["tenant_id"]
    currency = invoice.get("currency") or "SRD"
    if not await _methods(cid, currency):
        log.info("Geen online betaalmethode voor automatische factuurmelding bedrijf=%s valuta=%s", cid, currency)
        return None
    candidates = await _deps.db.invoices.find({
        "company_id": cid, "tenant_id": tenant_id, "archived": {"$ne": True},
        "status": {"$nin": ["cancelled", "archived", "void"]},
    }, {"_id": 0}).to_list(None)
    candidates = [row for row in candidates if (row.get("currency") or "SRD") == currency]
    for row in candidates:
        if row.get("paid_amount") is None and (
            row.get("status") != "paid"
            or float(row.get("amount_due") or 0) > float(row.get("amount") or 0)
        ):
            log.warning("Geen automatische betaallink: controleer het betaalde saldo van factuur %s", row["id"])
            return None
    candidates = [row for row in candidates if not (row.get("status") == "paid" and row.get("paid_amount") is None)]
    enriched = await _deps.enrich_rent_invoices(candidates)
    raw_by_id = {row["id"]: row for row in candidates}
    open_ids = []
    for row in enriched:
        raw = raw_by_id[row["id"]]
        total = raw.get("amount_due")
        if total is None:
            total = raw.get("amount") or 0
        paid = raw.get("paid_amount")
        if paid is None:
            paid = row.get("paid_amount") or 0
        if float(total) - float(paid) > 0.005:
            open_ids.append(row["id"])
    if not open_ids:
        log.info("Geen openstaande facturen voor automatische factuurmelding bedrijf=%s", cid)
        return None
    if len(open_ids) > 60:
        raise HTTPException(400, "Meer dan 60 openstaande facturen; betaallink vereist handmatige controle.")
    return await _send_checkout(
        open_ids, cid, purpose=purpose, max_segments=2, focus_invoice_id=invoice["id"],
        focus_label=focus_label, whatsapp_fallback=whatsapp_fallback, message_prefix=message_prefix,
    )


async def _deliver_checkout_sms(link: dict, tenant: dict, *, label: str = "Huurbetaling",
                                message_prefix: str = "", purpose: str = "Huur-betaallink", max_segments: int = 1,
                                whatsapp_fallback: dict | None = None):
    cid = link["company_id"]
    cfg = await _deps.get_company_section(cid, "messente")
    if not cfg.get("enabled") or not cfg.get("sms_from"):
        raise HTTPException(400, "Configureer eerst de SMS-verzending van dit bedrijf.")
    from messente_service import MessenteError, _validate_number, validate_sms_body
    token = secrets.token_urlsafe(24)
    url = f"{_origin()}/huur/{token}"
    message = f"{message_prefix}{label} {link['currency']} {Decimal(link['amount_cents']) / 100:.2f}. Betaal veilig: {url}"
    try:
        phone = _validate_number(tenant["phone"])
        validate_sms_body(message, max_segments=max_segments)
    except MessenteError as exc:
        raise HTTPException(400, str(exc)) from exc
    now = _now()
    link = {
        **link, "id": _deps.new_id(), "token_hash": _hash(token), "status": "open",
        "created_at": now, "expires_at": now + timedelta(days=7), "sms_status": "sending",
    }
    await _deps.db.rent_checkouts.insert_one(link)
    try:
        options = {"max_segments": max_segments}
        if whatsapp_fallback is not None:
            fallback = {**whatsapp_fallback, "body": message}
            fallback["variables"] = {
                **fallback.get("variables", {}),
                "3": f"{link['currency']} {Decimal(link['amount_cents']) / 100:.2f}",
                "5": url,
            }
            options["whatsapp_fallback"] = fallback
        result = await _deps.send_company_sms(cid, cfg, phone, message, purpose, **options)
    except Exception:
        await _deps.db.rent_checkouts.update_one(
            {"id": link["id"]}, {"$set": {"sms_status": "unconfirmed"}},
        )
        log.exception("Huur-betaallink SMS niet bevestigd voor checkout %s", link["id"])
        raise HTTPException(502, "De SMS-verzending is niet bevestigd. Controleer de SMS-geschiedenis voordat u opnieuw verstuurt.")
    channel = result.get("channel", "sms") if isinstance(result, dict) else "sms"
    await _deps.db.rent_checkouts.update_one(
        {"id": link["id"]}, {"$set": {"sms_status": "whatsapp_accepted" if channel == "whatsapp" else "accepted"}},
    )
    return {"ok": True, "expires_at": link["expires_at"], "channel": channel,
            "message": "Het bericht is aangeboden voor verzending."}


async def _provider_tx(link: dict):
    cid, tid = link["company_id"], link["tenant_id"]
    if link["method"] == "mope":
        return await mope._get_payment(link["provider_id"], company_id=cid, tenant_id=tid)
    if link["method"] == "uni5pay_link":
        return await uni5pay._get_payment(link["provider_id"], cid, tid)
    tx = await _deps.db.kiosk_stripe_payments.find_one(
        {"payment_intent_id": link["provider_id"], "company_id": cid, "tenant_id": tid}, {"_id": 0},
    )
    if not tx:
        raise HTTPException(404, "Betaling niet gevonden.")
    company = await cards._cfg_doc(cid)
    key = ((company.get("stripe_config") or {}).get(tx["mode"]) or {}).get("secret_key")
    if not key:
        raise HTTPException(502, "De Stripe-sleutel voor deze betaling ontbreekt.")
    try:
        pi = await asyncio.to_thread(stripe.PaymentIntent.retrieve, tx["payment_intent_id"], api_key=key)
    except stripe.error.StripeError:
        raise HTTPException(502, "Stripe kon de betaalstatus niet bevestigen.")
    if (
        pi.id != tx["payment_intent_id"] or pi.amount != tx["amount_eur_cents"] or pi.currency != "eur"
        or pi.livemode != (tx["mode"] == "live")
        or pi.metadata.get("company_id") != cid or pi.metadata.get("tenant_id") != tid
        or (pi.status == "succeeded" and pi.amount_received != tx["amount_eur_cents"])
    ):
        raise _ProviderMismatch(502, "Stripe bevestigde de verwachte transactiegegevens niet.")
    tx["status"] = {"succeeded": "paid", "canceled": "cancelled"}.get(pi.status, "pending")
    return tx


async def _release_invoices(link: dict):
    if link.get("kind") == "termijnen":
        from .installment_checkout import release
        await release(link)
        return
    if link.get("kind") == "restschuld":
        await _deps.db.tenants.update_one(
            {"id": link["tenant_id"], "company_id": link["company_id"], "debt_checkout_reservation": link["id"]},
            {"$unset": {"debt_checkout_reservation": ""}},
        )
        return
    await _deps.db.invoices.update_many(
        {"company_id": link["company_id"], "rent_checkout_reservation": link.get("attempt_id") or link["id"]},
        {"$unset": {"rent_checkout_reservation": ""}},
    )


async def _publish_paid(link: dict):
    try:
        await _deps.broadcast_company_event(
            link["company_id"], {"type": "change", "path": "/api/payments", "method": "POST"},
        )
        await _deps.db.rent_checkouts.update_one(
            {"id": link["id"], "status": "paid", "attempt_id": link.get("attempt_id")},
            {"$set": {"live_update_sent": True}},
        )
        link["live_update_sent"] = True
    except Exception:
        log.exception("Live-update huurbetaling mislukt; wordt opnieuw geprobeerd: checkout %s", link["id"])


async def _mark_provider_mismatch(link: dict):
    await _deps.db.rent_checkouts.update_one(
        {"id": link["id"], "status": "pending", "attempt_id": link.get("attempt_id")},
        {"$set": {"status": "review"}},
    )
    log.error("Betaalgegevens komen niet overeen; controle vereist: checkout %s", link["id"])


async def _sync(link: dict, *, force: bool = False):
    if link["status"] not in {"pending", "paid"} or (link["status"] == "paid" and link.get("live_update_sent")):
        return link
    check_query = {"id": link["id"], "status": link["status"], "attempt_id": link.get("attempt_id")}
    if not force:
        check_query["$or"] = [
            {"last_checked": {"$exists": False}}, {"last_checked": {"$lte": time.time() - 4}},
        ]
    claim = await _deps.db.rent_checkouts.update_one(check_query, {"$set": {"last_checked": time.time()}})
    if not claim.matched_count:
        return await _deps.db.rent_checkouts.find_one({"id": link["id"]}, {"_id": 0})
    if link["status"] == "paid":
        await _publish_paid(link)
        return link
    try:
        tx = await _provider_tx(link)
    except _ProviderMismatch as error:
        await _mark_provider_mismatch(link)
        raise HTTPException(502, "De betaling komt niet overeen met deze huur-checkout. Betaal niet opnieuw en neem contact op met uw verhuurder.") from error
    expected = link["amount_cents"]
    try:
        actual = tx.get("amount_cents") if link["method"] == "mope" else (
            mope._amount_to_cents(float(tx["original_amount"])) if link["method"] == "uni5pay_link"
            else mope._amount_to_cents(tx["amount"])
        )
    except (KeyError, TypeError, ValueError, HTTPException):
        actual = None
    if actual != expected or tx.get("currency") != link["currency"] or not tx.get("status"):
        await _mark_provider_mismatch(link)
        raise HTTPException(502, "De betaling komt niet overeen met deze huur-checkout. Betaal niet opnieuw en neem contact op met uw verhuurder.")
    if link["method"] == "mope" and tx["status"] == "expired":
        await _deps.db.rent_checkouts.update_one(
            {"id": link["id"], "status": "pending", "attempt_id": link.get("attempt_id")},
            {"$set": {"status": "review", "review_reason": "mope_expiry_unconfirmed"}},
        )
        return await _deps.db.rent_checkouts.find_one({"id": link["id"]}, {"_id": 0})
    if tx["status"] in {"cancelled", "canceled", "expired", "failed"}:
        claim = await _deps.db.rent_checkouts.update_one(
            {"id": link["id"], "status": "pending", "attempt_id": link.get("attempt_id")},
            {"$set": {"status": "processing", "attempted_at": _now()}},
        )
        if not claim.modified_count:
            return await _deps.db.rent_checkouts.find_one({"id": link["id"]}, {"_id": 0})
        try:
            await _release_invoices(link)
            saved = await _deps.db.rent_checkouts.update_one(
                {"id": link["id"], "status": "processing", "attempt_id": link.get("attempt_id")},
                {"$set": {"status": "failed"}},
            )
            if not saved.matched_count:
                raise HTTPException(409, "De checkoutstatus is tijdens het vrijgeven gewijzigd; controleer de betaling.")
        except Exception:
            await _deps.db.rent_checkouts.update_one(
                {"id": link["id"], "status": "processing", "attempt_id": link.get("attempt_id")},
                {"$set": {"status": "review"}},
            )
            raise
        return {**link, "status": "failed"}
    if tx["status"] != "paid":
        return await _deps.db.rent_checkouts.find_one({"id": link["id"]}, {"_id": 0})
    claim = await _deps.db.rent_checkouts.update_one(
        {"id": link["id"], "status": "pending", "attempt_id": link.get("attempt_id")},
        {"$set": {"status": "processing", "attempted_at": _now()}},
    )
    if not claim.modified_count:
        return await _deps.db.rent_checkouts.find_one({"id": link["id"]}, {"_id": 0})
    try:
        if link.get("kind") == "termijnen":
            current = await _deps.db.rent_checkouts.find_one({
                "id": link["id"], "status": "processing", "attempt_id": link.get("attempt_id"),
            }, {"_id": 0})
            if not current:
                raise HTTPException(409, "De online betaling is gewijzigd en vereist controle.")
            link = current
        amount = float(Decimal(expected) / 100)
        installment_rows, installment_plans = [], []
        adjusted_invoice_ids = None
        if link.get("kind") == "termijnen":
            from .installment_checkout import cash_adjusted_invoice_ids, current_installments, invoice_balances
            if link.get("cash_modified"):
                adjusted_invoice_ids = await cash_adjusted_invoice_ids(link)
            else:
                installment_rows, installment_plans = await current_installments(link)
                balances = await invoice_balances(link, installment_plans)
                if (installment_rows != link.get("installment_snapshot")
                        or balances != link.get("installment_invoice_snapshot")):
                    raise HTTPException(409, "De achterstallige termijnen zijn gewijzigd; de betaling vereist controle.")
        if link.get("kind") == "restschuld":
            payment = await _deps.book_debt_checkout(link)
        elif link["method"] == "mope":
            await mope.consume_mope_payment(
                link["provider_id"], company_id=link["company_id"], tenant_id=link["tenant_id"],
                amount=amount, currency=link["currency"],
            )
        elif link["method"] == "uni5pay_link":
            await uni5pay.consume_uni5pay_payment(
                link["provider_id"], company_id=link["company_id"], tenant_id=link["tenant_id"],
                method=link["method"], amount=amount, currency=link["currency"],
            )
        else:
            consumed = await _deps.db.kiosk_stripe_payments.find_one_and_update(
                {"payment_intent_id": link["provider_id"], "company_id": link["company_id"],
                 "tenant_id": link["tenant_id"], "consumed": False},
                {"$set": {"consumed": True, "status": "paid"}},
            )
            if not consumed:
                raise HTTPException(409, "Deze betaling is al verwerkt.")
        if link.get("kind") == "termijnen" and adjusted_invoice_ids is not None:
            payment = await _deps.book_rent_checkout({**link, "invoice_ids": adjusted_invoice_ids})
            payment["receipt_numbers"] = [payment["receipt_number"]]
        elif link.get("kind") == "termijnen":
            from .installment_checkout import book
            payment = await book(link, installment_rows, installment_plans)
        elif link.get("kind") != "restschuld":
            payment = await _deps.book_rent_checkout({
                **link, "invoice_ids": link.get("selected_invoice_ids") or link["invoice_ids"],
            })
        await _release_invoices(link)
        result = {"status": "paid", "payment_id": payment["id"], "receipt_number": payment["receipt_number"],
                  "paid_at": _now(), "live_update_sent": False}
        if link.get("kind") == "termijnen":
            result["receipt_numbers"] = payment["receipt_numbers"]
        saved = await _deps.db.rent_checkouts.update_one(
            {"id": link["id"], "status": "processing", "attempt_id": link.get("attempt_id")},
            {"$set": result},
        )
        if not saved.modified_count:
            raise HTTPException(409, "De checkoutstatus is tijdens de verwerking gewijzigd.")
    except Exception:
        await _deps.db.rent_checkouts.update_one(
            {"id": link["id"], "status": "processing", "attempt_id": link.get("attempt_id")},
            {"$set": {"status": "review"}},
        )
        log.exception("Ontvangen huurbetaling vereist controle: checkout %s", link["id"])
        raise HTTPException(502, "De betaling is ontvangen, maar de verwerking vereist controle. Betaal niet opnieuw en neem contact op met uw verhuurder.")
    completed = {**link, **result}
    await _publish_paid(completed)
    return completed


async def _summary(link: dict):
    company = await _deps.db.companies.find_one(
        {"id": link["company_id"]}, {"_id": 0, "name": 1, "logo_url": 1},
    ) or {}
    debt = link.get("kind") == "restschuld"
    installments = link.get("kind") == "termijnen"
    rows = (await _invoices(link["invoice_ids"], link["company_id"], link["tenant_id"])
            if link["status"] == "open" and not debt and not installments else link["invoice_snapshot"])
    if link["status"] == "open" and not debt and not installments:
        _check_currency(rows, link["currency"])
    installment_rows = link.get("installment_snapshot") or []
    if installments and link["status"] == "open":
        from .installment_checkout import current_installments
        installment_rows, _ = await current_installments(link)
    result = {
        "status": link["status"], "company_name": company.get("name") or "Uw verhuurder",
        "logo_url": company.get("logo_url"), "currency": link["currency"],
        "amount": float(Decimal(link["amount_cents"]) / 100),
        "expires_at": link["expires_at"], "receipt_number": link.get("receipt_number"),
        "receipt_numbers": link.get("receipt_numbers") or [],
        "paid_at": link.get("paid_at"),
        "invoices": _invoice_summary(rows),
        "installments": [{key: row.get(key) for key in ("sequence", "due_date", "amount")}
                         for row in installment_rows] if installments else [],
        "kind": link.get("kind") or "huur",
        "methods": await _methods(link["company_id"], link["currency"]) if link["status"] == "open" else [],
        "can_continue": bool(link["status"] == "paid" and link.get("remaining_invoice_ids")),
        "previous_payments": [{key: item.get(key) for key in ("amount_cents", "receipt_number", "paid_at")}
                              for item in link.get("completed_payments", [])],
    }
    if link["status"] == "paid":
        tenant = await _deps.db.tenants.find_one(
            {"id": link["tenant_id"], "company_id": link["company_id"]},
            {"_id": 0, "name": 1},
        ) or {}
        result["receipt_details"] = {
            "tenant_name": tenant.get("name"),
            "method": {
                "creditcard": "Creditcard", "ideal": "iDEAL",
                "mope": "Mopé", "uni5pay_link": "Uni5Pay+",
            }.get(link.get("method")),
        }
        if link.get("payment_id"):
            payment_query = {
                "id": link["payment_id"], "company_id": link["company_id"],
                "tenant_id": link["tenant_id"], "status": "approved",
            }
            if installments:
                payment_query["payment_claim_id"] = link["id"]
            else:
                payment_query["rent_checkout_id"] = link.get("attempt_id") or link["id"]
            payment = await _deps.db.payments.find_one(
                payment_query, {"_id": 0, "apartment_id": 1, "allocations": 1},
            ) or {}
            if payment.get("apartment_id"):
                apartment = await _deps.db.apartments.find_one(
                    {"id": payment["apartment_id"], "company_id": link["company_id"]},
                    {"_id": 0, "number": 1},
                ) or {}
                if apartment.get("number"):
                    result["receipt_details"]["apartment_number"] = apartment["number"]
            if not debt and not installments:
                allocations = {}
                invoice_ids = {row["id"] for row in result["invoices"]}
                for item in payment.get("allocations") or []:
                    if item.get("invoice_id") in invoice_ids:
                        invoice_id = item["invoice_id"]
                        allocations[invoice_id] = allocations.get(invoice_id, 0) + mope._amount_to_cents(item["amount"])
                for row in result["invoices"]:
                    if row["id"] in allocations:
                        row["paid_amount"] = float(Decimal(allocations[row["id"]]) / 100)
    if link["status"] == "open":
        cents = (_debt_cents(await _debt_tenant(link)) if debt else
                 sum(mope._amount_to_cents(row["amount"]) for row in installment_rows) if installments else
                 _total(rows))
        result["amount"] = float(Decimal(cents) / 100)
        if not cents:
            result["status"] = "settled"
    if link["status"] == "pending" and link.get("payment"):
        result["payment"] = link["payment"]
    return result


@router.get("/public/rent-checkouts/{token}")
async def checkout(token: str, response: Response):
    _private(response)
    return await _summary(await _sync(await _load(token)))


@router.post("/public/rent-checkouts/{token}/payment")
async def start_payment(token: str, body: StartIn, response: Response):
    _private(response)
    link = await _load(token)
    if link["status"] != "open":
        return await _summary(await _sync(link))
    if body.method not in {method["id"] for method in await _methods(link["company_id"], link["currency"])}:
        raise HTTPException(400, "Deze betaalmethode is niet beschikbaar.")
    debt = link.get("kind") == "restschuld"
    installments = link.get("kind") == "termijnen"
    if (debt or installments) and body.invoice_ids is not None:
        raise HTTPException(400, "Factuurselectie is niet beschikbaar voor deze betaallink.")
    tenant = await _debt_tenant(link) if debt else None
    all_rows = [] if debt or installments else await _invoices(link["invoice_ids"], link["company_id"], link["tenant_id"])
    _check_currency(all_rows, link["currency"])
    selected_ids = body.invoice_ids if body.invoice_ids is not None else [
        row["id"] for row in all_rows if row["remaining_amount"] > 0
    ]
    if not debt and not installments:
        if len(set(selected_ids)) != len(selected_ids) or not set(selected_ids).issubset(link["invoice_ids"]):
            raise HTTPException(400, "Selecteer alleen facturen uit deze betaallink.")
        if body.invoice_ids is not None and any(
            row["id"] in selected_ids and row["remaining_amount"] <= 0 for row in all_rows
        ):
            raise HTTPException(409, "Een geselecteerde factuur staat niet meer open.")
    rows = [row for row in all_rows if row["id"] in selected_ids]
    installment_rows, installment_plans = [], []
    installment_balances = []
    if installments:
        from .installment_checkout import current_installments
        installment_rows, installment_plans = await current_installments(link)
    cents = (_debt_cents(tenant) if debt else
             sum(mope._amount_to_cents(row["amount"]) for row in installment_rows) if installments else
             _total(rows))
    if not cents:
        raise HTTPException(409, "Deze restschuld staat niet meer open." if debt else "Deze huurfacturen zijn inmiddels voldaan.")
    attempt_id = str(uuid.uuid4()) if not debt and not installments else None
    claimed = await _deps.db.rent_checkouts.update_one(
        {"id": link["id"], "status": "open", "attempt_id": link.get("attempt_id")},
        {"$set": {"status": "creating", "method": body.method, "amount_cents": cents,
                  "attempted_at": _now(), "attempt_id": attempt_id,
                  "selected_invoice_ids": selected_ids,
                  "remaining_invoice_ids": [row["id"] for row in all_rows
                                            if row["id"] not in selected_ids and row["remaining_amount"] > 0]}},
    )
    if not claimed.modified_count:
        current = await _deps.db.rent_checkouts.find_one({"id": link["id"]}, {"_id": 0})
        return await _summary(current)
    link = {**link, "attempt_id": attempt_id}
    if installments:
        from .installment_checkout import invoice_balances, reserve
        reserved = False
        try:
            expected_rows = installment_rows
            await reserve(link, installment_plans)
            reserved = True
            installment_rows, installment_plans = await current_installments(link)
            new_cents = sum(mope._amount_to_cents(row["amount"]) for row in installment_rows)
            if new_cents != cents or installment_rows != expected_rows:
                raise HTTPException(409, "De termijnen zijn gewijzigd. Open de betaallink opnieuw.")
            installment_balances = await invoice_balances(link, installment_plans)
        except Exception as error:
            if reserved:
                try:
                    await _release_invoices(link)
                except Exception as release_error:
                    await _deps.db.rent_checkouts.update_one(
                        {"id": link["id"], "status": "creating"}, {"$set": {"status": "review"}},
                    )
                    raise HTTPException(502, "De betaling vereist controle. Betaal niet opnieuw.") from release_error
            await _deps.db.rent_checkouts.update_one(
                {"id": link["id"], "status": "creating"},
                {"$set": {"status": "review" if isinstance(error, HTTPException) and error.status_code == 502 else "open"}},
            )
            raise
    if debt:
        reserved = await _deps.db.tenants.find_one_and_update({
            "id": link["tenant_id"], "company_id": link["company_id"], "status": "archived",
            "move_out_deposit_id": link.get("move_out_deposit_id"),
            "outstanding_after_move_out": tenant.get("outstanding_after_move_out"),
            "currency_at_move_out": tenant.get("currency_at_move_out"),
            "$or": [{"debt_checkout_reservation": {"$exists": False}}, {"debt_checkout_reservation": link["id"]}],
        }, {"$set": {"debt_checkout_reservation": link["id"]}})
        if not reserved:
            await _deps.db.rent_checkouts.update_one(
                {"id": link["id"], "status": "creating", "attempt_id": attempt_id}, {"$set": {"status": "open"}},
            )
            raise HTTPException(409, "De restschuld is gewijzigd of er loopt al een betaling. Betaal niet opnieuw.")
    for row in rows:
        if row["remaining_amount"] <= 0:
            continue
        reserved = await _deps.db.invoices.find_one_and_update(
            {"id": row["id"], "company_id": link["company_id"], "tenant_id": link["tenant_id"],
             "$or": [{"rent_checkout_reservation": {"$exists": False}},
                     {"rent_checkout_reservation": attempt_id}]},
            {"$set": {"rent_checkout_reservation": attempt_id}},
        )
        if not reserved:
            await _release_invoices(link)
            await _deps.db.rent_checkouts.update_one(
                {"id": link["id"], "status": "creating", "attempt_id": attempt_id}, {"$set": {"status": "open"}},
            )
            raise HTTPException(409, "Voor deze huurfacturen loopt al een betaling. Gebruik de bestaande betaallink en betaal niet opnieuw.")
    if rows:
        try:
            current_rows = await _invoices(selected_ids, link["company_id"], link["tenant_id"])
            _check_currency(current_rows, link["currency"])
            if _total(current_rows) != cents or _invoice_summary(current_rows) != _invoice_summary(rows):
                raise HTTPException(409, "De facturen zijn gewijzigd. Open de betaallink opnieuw.")
        except Exception:
            await _release_invoices(link)
            await _deps.db.rent_checkouts.update_one(
                {"id": link["id"], "status": "creating", "attempt_id": attempt_id},
                {"$set": {"status": "open"}},
            )
            raise
    return_url = f"{_origin()}/huur/{token}"
    amount = float(Decimal(cents) / 100)
    cid, tid = link["company_id"], link["tenant_id"]
    try:
        if body.method == "mope":
            data = await mope._create_request(cid, tid, amount, link["currency"], "rent_checkout", return_url=return_url)
            provider_id = data["payment_id"]
            payment = {"url": data["url"]}
        elif body.method == "uni5pay_link":
            data = await uni5pay._create_request(
                uni5pay.PaymentRequestIn(tenant_id=tid, method="link", amount=amount), cid, tid, return_url=return_url,
            )
            provider_id = data["id"]
            payment = {"url": data["payment_link"], "mode": data.get("mode")}
        else:
            data = await cards._create_intent(cards.KioskIntentIn(
                tenant_id=tid, amount=amount, currency=link["currency"],
                method="card" if body.method == "creditcard" else "ideal", origin=_origin(),
            ), cid, return_url=return_url)
            provider_id = data["payment_intent_id"]
            payment = {key: data.get(key) for key in (
                "client_secret", "publishable_key", "amount_eur_cents", "mode", "redirect_url",
            )}
        updates = {"status": "pending", "provider_id": provider_id, "payment": payment,
                   "invoice_snapshot": _invoice_summary(rows)}
        if installments:
            updates["installment_snapshot"] = installment_rows
            updates["installment_invoice_snapshot"] = installment_balances
            updates["installment_plan_invoice_snapshot"] = [
                {"plan_id": plan["id"], "invoice_ids": sorted(plan.get("invoice_ids") or [])}
                for plan in sorted(installment_plans, key=lambda row: row["id"])
            ]
        saved = await _deps.db.rent_checkouts.update_one(
            {"id": link["id"], "status": "creating", "attempt_id": attempt_id}, {"$set": updates},
        )
        if not saved.modified_count:
            await _deps.db.rent_checkouts.update_one(
                {"id": link["id"], "status": "review", "attempt_id": attempt_id, "provider_id": {"$exists": False}},
                {"$set": {"provider_id": provider_id}},
            )
            raise HTTPException(409, "De betaalpoging staat op controle.")
        return await _summary({**link, "method": body.method, "amount_cents": cents, "attempt_id": attempt_id,
                               "selected_invoice_ids": selected_ids, **updates})
    except Exception:
        await _deps.db.rent_checkouts.update_one(
            {"id": link["id"], "status": "creating", "attempt_id": attempt_id}, {"$set": {"status": "review"}},
        )
        log.exception("Aanmaken huurbetaling niet bevestigd: checkout %s", link["id"])
        raise HTTPException(502, "Het starten van de betaling is niet bevestigd. Start geen tweede betaling en neem contact op met uw verhuurder.")


@router.post("/public/rent-checkouts/{token}/continue")
async def continue_checkout(token: str, response: Response):
    _private(response)
    link = await _sync(await _load(token))
    if (link["status"] != "paid" or not link.get("live_update_sent")
            or not link.get("remaining_invoice_ids") or link.get("kind") in {"restschuld", "termijnen"}):
        return await _summary(await _sync(link))
    rows = await _invoices(link["invoice_ids"], link["company_id"], link["tenant_id"])
    _check_currency(rows, link["currency"])
    if not _total(rows):
        raise HTTPException(409, "Deze huurfacturen zijn inmiddels voldaan.")
    completed = {key: link.get(key) for key in (
        "attempt_id", "provider_id", "method", "amount_cents", "selected_invoice_ids",
        "invoice_snapshot", "payment_id", "receipt_number", "paid_at",
    )}
    result = await _deps.db.rent_checkouts.update_one(
        {"id": link["id"], "status": "paid", "attempt_id": link.get("attempt_id"),
         "payment_id": link.get("payment_id"), "live_update_sent": True},
        {"$set": {"status": "open"}, "$push": {"completed_payments": completed},
         "$unset": {key: "" for key in (
             "provider_id", "payment", "payment_id", "receipt_number", "paid_at",
             "selected_invoice_ids", "remaining_invoice_ids", "live_update_sent", "last_checked",
         )}},
    )
    current = await _deps.db.rent_checkouts.find_one({"id": link["id"]}, {"_id": 0})
    return await _summary(current if result.modified_count else await _sync(current))


async def poll_pending():
    semaphore = asyncio.Semaphore(5)

    async def refresh(link):
        async with semaphore:
            try:
                await _sync(link)
            except Exception:
                log.exception("Huur-checkout statuscontrole mislukt: %s", link["id"])

    while True:
        try:
            stale = await _deps.db.rent_checkouts.update_many(
                {"status": {"$in": ["creating", "processing", "cash_processing"]},
                 "attempted_at": {"$lt": _now() - timedelta(minutes=10)}},
                {"$set": {"status": "review"}},
            )
            if stale.modified_count:
                log.warning("%s onderbroken huur-checkouts vereisen controle", stale.modified_count)
            rows = await _deps.db.rent_checkouts.find({"$or": [
                {"status": "pending"}, {"status": "paid", "live_update_sent": {"$ne": True}},
            ]}, {"_id": 0}).sort(
                "last_checked", 1,
            ).limit(25).to_list(25)
            await asyncio.gather(*(refresh(link) for link in rows))
        except Exception:
            log.exception("Huur-checkout achtergrondcontrole mislukt")
        await asyncio.sleep(5)
