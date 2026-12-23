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
from decimal import Decimal, InvalidOperation
from typing import Literal
from urllib.parse import urlsplit

import stripe
from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field
from pymongo import ReadPreference
from pymongo.errors import DuplicateKeyError, PyMongoError
from pymongo.read_concern import ReadConcern
from pymongo.write_concern import WriteConcern

import payment_audit
from mongo_transactions import transactions_available
from . import _deps, company_mope as mope, company_stripe as cards, company_uni5pay as uni5pay
from .online_rent_guard import (
    _archive_online_review,
    _is_linked_pos_review,
    _online_rent_start_claim,
    _reject_coordinated_pos_operation,
    _reject_tenant_pos_history,
    _start_direct_provider,
)

router = APIRouter()
log = logging.getLogger("uvicorn.error")
METHODS = Literal["creditcard", "ideal", "mope", "uni5pay_link"]
_CASH_INVOICE_WRITE_CONCERN = WriteConcern(w="majority", j=True, wtimeout=5000)


class _ProviderMismatch(HTTPException):
    pass


class _UnknownInvoiceBalance(HTTPException):
    pass


async def recover_cash_invoice_reservations(company_id: str, tenant_id: str, invoice_ids: list[str] | None, *, db=None):
    from direct_rent_attempts import _cents

    db = _deps.db if db is None else db
    scope = {"company_id": company_id, "tenant_id": tenant_id}
    invoices = db.invoices.with_options(
        write_concern=_CASH_INVOICE_WRITE_CONCERN, read_preference=ReadPreference.PRIMARY,
    )
    rows = await invoices.find({
        **scope, **({"id": {"$in": invoice_ids}} if invoice_ids else {}), "$or": [
            {"rent_invoice_change_state": "review"},
            {"rent_invoice_change_state": "reserved",
             "rent_invoice_change_started_at": {"$lt": (_now() - timedelta(minutes=15)).isoformat()}},
        ],
        "rent_checkout_reservation": {"$regex": "^invoice-change:cash:"},
        "rent_invoice_change_cash_request_id": {"$exists": True},
    }).to_list(None)
    for row in rows:
        request_id = row["rent_invoice_change_cash_request_id"]
        expected = row.get("rent_invoice_change_amount_cents")
        currency = row.get("rent_invoice_change_currency")
        category = row.get("rent_invoice_change_category")
        if (not isinstance(request_id, str) or not request_id
                or not isinstance(expected, int) or isinstance(expected, bool) or expected <= 0
                or currency not in {"SRD", "USD", "EUR"} or category not in {"huur", "vooruitbetaling"}):
            continue
        payments = await db.payments.with_options(
            read_concern=ReadConcern("majority"), read_preference=ReadPreference.PRIMARY,
        ).find({
            **scope, "cash_request_id": request_id,
        }).limit(2).to_list(2)
        if len(payments) != 1:
            continue
        payment = payments[0]
        selected = payment.get("invoice_ids")
        allocations = payment.get("allocations", [])
        if (payment.get("status") != "approved" or payment.get("method") != "contant"
                or payment.get("category") != category or payment.get("currency") != currency
                or _cents(payment.get("amount")) != expected or not payment.get("id")
                or not payment.get("receipt_number") or not isinstance(selected, list)
                or any(not isinstance(value, str) or not value for value in selected)
                or len(selected) != len(set(selected)) or row["id"] not in selected
                or not isinstance(allocations, list)
                or (payment.get("duplicate_receipt_amount") is not None
                    and _cents(payment["duplicate_receipt_amount"]) != 0)):
            continue
        allocated = 0
        seen = set()
        for allocation in allocations:
            if not isinstance(allocation, dict):
                break
            invoice_id = allocation.get("invoice_id")
            cents = _cents(allocation.get("amount"))
            if invoice_id not in selected or invoice_id in seen or cents is None or cents <= 0:
                break
            seen.add(invoice_id)
            allocated += cents
        else:
            credit = _cents(payment["credit_remaining"]) if payment.get("credit_remaining") is not None else 0
            if credit is None or allocated + credit != expected:
                continue
            await invoices.update_one(
                {**scope, "id": row["id"], "rent_checkout_reservation": row["rent_checkout_reservation"],
                 "rent_invoice_change_state": row["rent_invoice_change_state"],
                 "rent_invoice_change_started_at": row.get("rent_invoice_change_started_at"),
                 "rent_invoice_change_cash_request_id": request_id,
                 "rent_invoice_change_amount_cents": expected, "rent_invoice_change_currency": currency,
                 "rent_invoice_change_category": category},
                {"$unset": {"rent_checkout_reservation": "", "rent_invoice_change_started_at": "",
                            "rent_invoice_change_state": "", "rent_invoice_change_type": "",
                            "rent_invoice_change_cash_request_id": "", "rent_invoice_change_amount_cents": "",
                            "rent_invoice_change_currency": "", "rent_invoice_change_category": ""}},
            )


async def cash_payment_reservations(body, company_id: str, *, review_payment=None):
    if body.method not in {"contant", "bank", "pin"} or body.category not in {"huur", "vooruitbetaling"}:
        return []
    await recover_cash_invoice_reservations(company_id, body.tenant_id, body.invoice_ids)
    if review_payment is None:
        await _reject_coordinated_pos_operation(company_id, body.tenant_id, body.invoice_ids)
    else:
        await _reject_coordinated_pos_operation(company_id, body.tenant_id, body.invoice_ids, review_payment=review_payment)
    query = {
        "company_id": company_id, "tenant_id": body.tenant_id,
        "rent_checkout_reservation": {"$exists": True, "$nin": [None, ""]},
        "archived": {"$ne": True}, "status": {"$nin": ["cancelled", "archived", "void"]},
    }
    if body.invoice_ids:
        query["id"] = {"$in": body.invoice_ids}
    invoices = await _deps.db.invoices.with_options(read_preference=ReadPreference.PRIMARY).find(
        query, {"_id": 0, "id": 1, "rent_checkout_reservation": 1},
    ).to_list(None)
    links = await _deps.db.rent_checkouts.find({
        "company_id": company_id, "tenant_id": body.tenant_id, "superseded_pending": True,
    }, {"_id": 0}).to_list(None)
    selected = set(body.invoice_ids or [])
    for link in links:
        previous_ids = {invoice_id for item in link.get("superseded_attempts", [])
                        if item.get("status") == "pending" for invoice_id in item.get("selected_invoice_ids", [])}
        relevant = previous_ids & selected if selected else previous_ids
        if relevant:
            invoices.append({"id": sorted(relevant)[0], "rent_checkout_reservation": link.get("attempt_id") or link["id"],
                             "_historical_checkout_id": link["id"]})
    return invoices


def _cash_checkout_reservation_query(company_id: str, tenant_id: str, reservation: str) -> dict:
    return {
        "company_id": company_id, "tenant_id": tenant_id, "status": {"$ne": "transferred"},
        "$or": [{"attempt_id": reservation}, {"id": reservation, "attempt_id": None},
                {"superseded_attempts.reservation_id": reservation}],
    }


def _cash_link_query(company_id: str, tenant_id: str, invoice: dict) -> dict:
    if invoice.get("_historical_checkout_id"):
        return {"company_id": company_id, "tenant_id": tenant_id,
                "id": invoice["_historical_checkout_id"], "superseded_pending": True}
    return _cash_checkout_reservation_query(company_id, tenant_id, invoice["rent_checkout_reservation"])


async def validate_cash_payment_reservations(body, company_id: str, invoices):
    checked = set()
    for invoice in invoices:
        key = (invoice.get("_historical_checkout_id"), invoice["rent_checkout_reservation"])
        if key in checked:
            continue
        checked.add(key)
        link = await _deps.db.rent_checkouts.find_one(
            _cash_link_query(company_id, body.tenant_id, invoice),
            {"_id": 0, "kind": 1, "status": 1, "superseded_pending": 1},
        )
        if link and (link.get("kind") == "restschuld"
                     or (link.get("kind") == "termijnen" and not body.invoice_ids)):
            if body.method == "contant":
                raise HTTPException(409, "Voor deze online betaling van termijnen of restschuld blijft contant geblokkeerd. Controleer eerst de online betaling.")
            raise HTTPException(409, "Voor deze online betaling van termijnen of restschuld blijft de handmatige registratie geblokkeerd. Controleer eerst de online betaling.")
        if not link or not _cash_claimable(link):
            raise HTTPException(409, "Deze online betaling wordt verwerkt of vereist controle. Registreer niet opnieuw.")


def _cash_claimable(link: dict) -> bool:
    return link.get("status") == "pending" or (
        link.get("superseded_pending") and link.get("status") in {"open", "paid"}
    )


@asynccontextmanager
async def _cash_checkout_claims(body, company_id: str, actor_id: str | None = None, *,
                                record_only: bool = False, online_attempts: dict | None = None, review_payment=None):
    if body.method == "contant" and body.cash_request_id:
        existing = await _deps.db.payments.find_one({
            "company_id": company_id, "cash_request_id": body.cash_request_id,
        }, {"_id": 0, "id": 1})
        if existing:
            raise HTTPException(409, "Deze contante betaling is al geregistreerd of vereist controle. Registreer niet opnieuw.")
    invoices = (await cash_payment_reservations(body, company_id) if review_payment is None
                else await cash_payment_reservations(body, company_id, review_payment=review_payment))
    if not invoices:
        yield {}
        return
    await validate_cash_payment_reservations(body, company_id, invoices)
    if body.method == "contant" and not body.cash_request_id:
        raise HTTPException(400, "De contante betaling mist een uniek verzoeknummer. Vernieuw de pagina en controleer de betaling.")
    claims = []
    claimed_ids = set()
    reservations = {}
    try:
        for invoice in invoices:
            reservation = invoice["rent_checkout_reservation"]
            query = _cash_link_query(company_id, body.tenant_id, invoice)
            link = await _deps.db.rent_checkouts.find_one(query, {"_id": 0})
            if not link or link.get("kind") == "restschuld":
                raise HTTPException(409, "Deze betaling wordt verwerkt of vereist controle. Registreer niet opnieuw.")
            if not invoice.get("_historical_checkout_id"):
                reservations[invoice["id"]] = reservation
            if link["id"] in claimed_ids:
                continue
            if not _cash_claimable(link):
                raise HTTPException(409, "Deze betaling wordt verwerkt of vereist controle. Registreer niet opnieuw.")
            claim_query = {"id": link["id"], "company_id": company_id, "status": link["status"],
                           "attempt_id": link.get("attempt_id"), "currency": link.get("currency")}
            if record_only and online_attempts is not None:
                claim_query["superseded_pending"] = link.get("superseded_pending")
                claim_query["superseded_attempts"] = (link["superseded_attempts"] if "superseded_attempts" in link
                                                       else {"$exists": False})
            acquired = await _deps.db.rent_checkouts.update_one(
                claim_query,
                {"$set": {"status": "cash_processing", "attempted_at": _now()}},
            )
            if not acquired.modified_count:
                raise HTTPException(409, "De online betaling wordt verwerkt. Controleer de status en probeer opnieuw.")
            claims.append(link)
            claimed_ids.add(link["id"])
            if record_only and online_attempts is not None:
                selected = set(body.invoice_ids or [])
                for attempt in link.get("superseded_attempts", []):
                    if attempt.get("status") != "pending":
                        continue
                    ref = attempt.get("attempt_id") or link["id"]
                    for invoice_id in selected.intersection(attempt.get("selected_invoice_ids") or []):
                        refs = online_attempts.setdefault(invoice_id, [])
                        if ref not in refs:
                            refs.append(ref)
            if link.get("kind") == "termijnen":
                from .installment_checkout import cash_adjusted_invoice_ids
                if link.get("status") != "pending" or link.get("currency") != body.currency:
                    raise HTTPException(409, "Deze termijnbetaling is gewijzigd en vereist controle.")
                await cash_adjusted_invoice_ids(link)
    except Exception:
        for link in claims:
            await _deps.db.rent_checkouts.update_one(
                {"id": link["id"], "company_id": company_id, "status": "cash_processing",
                 "attempt_id": link.get("attempt_id")},
                {"$set": {"status": link["status"], "attempted_at": link.get("attempted_at") or _now()}},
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
        try:
            for link in claims:
                if link.get("kind") == "termijnen" and not record_only:
                    from .installment_checkout import cash_adjusted_invoice_ids
                    invoice_ids = await cash_adjusted_invoice_ids(link)
                    await _deps.plan_payment_core["sync_checkout_invoices"](link["id"], invoice_ids)
        except BaseException:
            for link in claims:
                await _deps.db.rent_checkouts.update_one(
                    {"id": link["id"], "company_id": company_id, "status": "cash_processing",
                     "attempt_id": link.get("attempt_id")},
                    {"$set": {"status": "review", "review_reason": "cash_payment_unconfirmed"}},
                )
            raise
        for link in claims:
            if (link.get("kind") != "termijnen" and body.method == "contant"
                    and link["status"] == "pending" and link.get("method") == "uni5pay_link"):
                try:
                    payment = await _deps.db.payments.find_one({
                        "company_id": company_id, "tenant_id": body.tenant_id,
                        "cash_request_id": body.cash_request_id, "status": "approved",
                    }, {"_id": 0, "allocations": 1})
                    if not payment:
                        raise HTTPException(502, "De contante betaling kon niet worden bevestigd.")
                    selected = link.get("selected_invoice_ids") or link.get("invoice_ids") or []
                    if any(item.get("invoice_id") in selected for item in payment.get("allocations", [])):
                        rows = await _invoices(selected, company_id, body.tenant_id)
                        _check_currency(rows, link["currency"])
                        if _total(rows) < link["amount_cents"]:
                            await _retire_uni5pay_attempt(link, "cash_processing")
                            continue
                except Exception as error:
                    log.exception("Contante betaling geregistreerd, afsluiten checkout vereist controle: %s", link["id"])
                    await _deps.db.rent_checkouts.update_one(
                        {"id": link["id"], "company_id": company_id,
                         "status": {"$in": ["cash_processing", "retiring"]}},
                        {"$set": {"status": "review", "review_reason": "cash_payment_unconfirmed"}},
                    )
                    raise HTTPException(502, "De contante betaling is geregistreerd, maar het online verzoek vereist controle. Registreer niet opnieuw.") from error
            restored = await _deps.db.rent_checkouts.update_one(
                {"id": link["id"], "company_id": company_id, "status": "cash_processing",
                 "attempt_id": link.get("attempt_id")},
                {"$set": {"status": link["status"], "attempted_at": link.get("attempted_at") or _now(),
                          **({"cash_modified": True} if link.get("kind") == "termijnen" and not record_only else {})},
                 "$unset": {"last_checked": ""}},
            )
            if not restored.matched_count:
                raise HTTPException(502, "De betaling is geregistreerd, maar de online status vereist controle. Registreer niet opnieuw.")
            if link.get("kind") != "termijnen" and body.method == "contant" and link.get("method") in {"creditcard", "ideal"}:
                invoice_ids = [invoice_id for invoice_id, reservation in reservations.items()
                               if reservation == (link.get("attempt_id") or link["id"])]
                asyncio.create_task(_cancel_after_cash(link, actor_id, body.cash_request_id, invoice_ids))


@asynccontextmanager
async def _cash_selected_invoice_claims(body, company_id: str, existing: dict):
    if body.method != "contant" or body.category not in {"huur", "vooruitbetaling"} or not body.invoice_ids:
        yield {}
        return
    scope = {"company_id": company_id, "tenant_id": body.tenant_id}
    invoices = _deps.db.invoices.with_options(
        write_concern=_CASH_INVOICE_WRITE_CONCERN, read_preference=ReadPreference.PRIMARY,
    )
    rows = await invoices.find(
        {**scope, "id": {"$in": body.invoice_ids}, "archived": {"$ne": True},
         "status": {"$nin": ["cancelled", "archived", "void"]}},
        {"_id": 0, "id": 1},
    ).to_list(None)
    if {row["id"] for row in rows} != set(body.invoice_ids):
        raise HTTPException(409, "Een geselecteerde factuur is niet beschikbaar. Controleer de betaling.")
    claim_id = f"invoice-change:cash:{uuid.uuid4()}"
    started_at = _now().isoformat()
    claimed = []

    async def release(*, require_match):
        failed = False
        for invoice_id in claimed:
            try:
                result = await invoices.update_one(
                    {**scope, "id": invoice_id, "rent_checkout_reservation": claim_id},
                    {"$unset": {"rent_checkout_reservation": "", "rent_invoice_change_started_at": "",
                                "rent_invoice_change_state": "", "rent_invoice_change_type": "",
                                "rent_invoice_change_cash_request_id": "", "rent_invoice_change_amount_cents": "",
                                "rent_invoice_change_currency": "", "rent_invoice_change_category": ""}},
                )
                if require_match and not result.matched_count:
                    failed = True
                    log.error("Contante factuurreservering verdwenen: %s", invoice_id)
            except Exception:
                failed = True
                log.exception("Vrijgeven contante factuurreservering mislukt: %s", invoice_id)
        if failed:
            raise HTTPException(502, "De factuurreservering vereist controle. Registreer niet opnieuw.")

    try:
        for invoice_id in sorted({row["id"] for row in rows} - set(existing)):
            claimed.append(invoice_id)
            result = await invoices.update_one(
                {**scope, "id": invoice_id, "rent_checkout_reservation": {"$exists": False}},
                {"$set": {"rent_checkout_reservation": claim_id, "rent_invoice_change_started_at": started_at,
                          "rent_invoice_change_state": "reserved", "rent_invoice_change_type": "contante betaling",
                          **({"rent_invoice_change_cash_request_id": body.cash_request_id,
                              "rent_invoice_change_amount_cents": mope._amount_to_cents(body.amount),
                              "rent_invoice_change_currency": body.currency,
                              "rent_invoice_change_category": body.category} if body.cash_request_id else {})}},
            )
            if not result.matched_count:
                raise HTTPException(409, "Voor deze factuur loopt al een betaling of controle.")
    except BaseException:
        await release(require_match=False)
        raise

    try:
        yield {invoice_id: claim_id for invoice_id in claimed}
    except BaseException as error:
        failed = False
        for invoice_id in claimed:
            try:
                result = await invoices.update_one(
                    {**scope, "id": invoice_id, "rent_checkout_reservation": claim_id},
                    {"$set": {"rent_invoice_change_state": "review"}},
                )
                if not result.matched_count:
                    failed = True
                    log.error("Contante factuurreservering verdwenen: %s", invoice_id)
            except Exception:
                failed = True
                log.exception("Markeren contante factuurreservering mislukt: %s", invoice_id)
        if failed:
            raise HTTPException(502, "De contante betaling vereist controle. Registreer niet opnieuw.") from error
        raise
    else:
        await release(require_match=True)


async def _archive_cash_review(company_id: str, tenant_id: str):
    previous = await _deps.db.tenants.find_one(
        {"id": tenant_id, "company_id": company_id, "cash_rent_claim_state": "review"},
        {"_id": 0, "cash_rent_claim_id": 1, "cash_rent_claim_started_at": 1, "cash_rent_claim_method": 1},
    )
    previous_id = (previous or {}).get("cash_rent_claim_id")
    if not isinstance(previous_id, str) or not previous_id:
        return None
    scope = {"company_id": company_id, "tenant_id": tenant_id, "claim_id": previous_id}
    history = _deps.db.cash_rent_review_history.with_options(write_concern=_CASH_INVOICE_WRITE_CONCERN)
    try:
        await history.update_one(scope, {"$setOnInsert": {
            "id": str(uuid.uuid4()), **scope, "method": previous.get("cash_rent_claim_method"),
            "started_at": previous.get("cash_rent_claim_started_at"), "archived_at": _now().isoformat(),
        }}, upsert=True)
    except DuplicateKeyError:
        if not await history.find_one(scope, {"_id": 1}):
            raise HTTPException(503, "De eerdere betaalcontrole kon niet worden bewaard. Probeer het later opnieuw.")
    except PyMongoError as error:
        log.exception("Bewaren eerdere handmatige huurcontrole mislukt: %s", tenant_id)
        raise HTTPException(503, "De eerdere betaalcontrole kon niet worden bewaard. Probeer het later opnieuw.") from error
    return previous_id


async def _validate_linked_pos_review(body, company_id, payment):
    from direct_rent_attempts import _cents
    from pos_invoice_quote import invoice_balance_snapshot
    from pos_obligation_guard import inspect_guard
    import pos_payment_dispatch

    fields = ("id", "company_id", "tenant_id", "method", "category", "amount", "currency",
              "invoice_ids", "status", "pos_terminal_operation_id")
    current = await _deps.db.payments.with_options(read_preference=ReadPreference.PRIMARY).find_one(
        {"id": payment.get("id"), "company_id": company_id}, {"_id": 0},
    )
    if (not current or any(current.get(field) != payment.get(field) for field in fields)
            or body.method != "pin" or body.category != "huur" or body.tenant_id != payment.get("tenant_id")
            or body.invoice_ids != payment.get("invoice_ids") or body.currency != payment.get("currency")
            or _cents(body.amount) != _cents(payment.get("amount"))
            or not isinstance(body.invoice_ids, list) or len(body.invoice_ids) != 1):
        raise HTTPException(409, "De PIN-controle is gewijzigd. Controleer de betaling handmatig.")
    invoice_id = body.invoice_ids[0]
    operation = await _deps.db.pos_terminal_operations.with_options(read_preference=ReadPreference.PRIMARY).find_one(
        {"_id": pos_payment_dispatch._key(company_id, "invoice", invoice_id)},
    )
    if not operation or not _is_linked_pos_review(operation, payment):
        raise HTTPException(409, "De PIN-controle is niet eenduidig gekoppeld. Controleer de betaling handmatig.")
    guard = await inspect_guard(
        _deps.db, company_id=company_id, obligation_id=invoice_id,
        expected_generation=operation.get("guard_generation"), session=None,
    )
    if guard != {"preparation_guard": "valid", "guard": "matches"}:
        raise HTTPException(409, "De POS-beveiliging vereist controle.")
    invoices = await _deps.db.invoices.with_options(read_preference=ReadPreference.PRIMARY).find(
        {"id": invoice_id, "company_id": company_id, "tenant_id": body.tenant_id},
        {"rent_checkout_reservation": 1},
    ).limit(2).to_list(2)
    if len(invoices) != 1 or "rent_checkout_reservation" in invoices[0]:
        raise HTTPException(409, "De factuur is gewijzigd of wordt verwerkt. Controleer de betaling handmatig.")
    balance = await invoice_balance_snapshot(
        _deps.db, company_id=company_id, tenant_id=body.tenant_id, invoice_id=invoice_id,
    )
    if not pos_payment_dispatch.operation_matches_invoice_balance(operation, balance):
        raise HTTPException(409, "Het factuursaldo is gewijzigd. Controleer de betaling handmatig.")


@asynccontextmanager
async def _cash_rent_tenant_claim(body, company_id: str, *, review_payment=None):
    # Offline rent registrations share the tenant guard used by POS preparation.
    if body.method not in {"contant", "bank", "pin"} or body.category not in {"huur", "vooruitbetaling"}:
        yield None
        return
    manual = body.method != "contant"
    description = "Handmatige huurbetaling" if manual else "Contante huurbetaling"
    tenants = _deps.db.tenants.with_options(write_concern=_CASH_INVOICE_WRITE_CONCERN)
    scope = {"id": body.tenant_id, "company_id": company_id}
    claim_id = f"cash-rent:{uuid.uuid4()}"
    claim = {"started": False}

    async def release(*, require_match):
        try:
            result = await tenants.update_one(
                {**scope, "cash_rent_claim_id": claim_id},
                {"$unset": {"cash_rent_claim_id": "", "cash_rent_claim_state": "",
                            "cash_rent_claim_started_at": "", "cash_rent_claim_method": ""}},
            )
        except Exception as error:
            log.exception("Vrijgeven huurreservering mislukt: %s", body.tenant_id)
            raise HTTPException(502, f"De {description.lower()} vereist controle. Registreer niet opnieuw.") from error
        if require_match and not result.matched_count:
            raise HTTPException(502, f"De {description.lower()} vereist controle. Registreer niet opnieuw.")

    try:
        acquired = await tenants.update_one(
            {**scope, "cash_rent_claim_id": {"$exists": False},
             "$or": [{"online_rent_claim_id": {"$exists": False}},
                     {"online_rent_claim_state": "processing",
                      "online_rent_claim_id": {"$exists": True, "$nin": [None, ""]}}]},
            {"$set": {"cash_rent_claim_id": claim_id, "cash_rent_claim_state": "processing",
                      "cash_rent_claim_started_at": _now().isoformat(), "cash_rent_claim_method": body.method}},
        )
        if not acquired.matched_count:
            previous_cash_id = await _archive_cash_review(company_id, body.tenant_id)
            if previous_cash_id:
                acquired = await tenants.update_one(
                    {**scope, "cash_rent_claim_id": previous_cash_id, "cash_rent_claim_state": "review",
                     "$or": [{"online_rent_claim_id": {"$exists": False}},
                             {"online_rent_claim_state": {"$in": ["processing", "review"]},
                              "online_rent_claim_id": {"$exists": True, "$nin": [None, ""]}}]},
                    {"$set": {"cash_rent_claim_id": claim_id, "cash_rent_claim_state": "processing",
                              "cash_rent_claim_started_at": _now().isoformat(), "cash_rent_claim_method": body.method}},
                )
        if not acquired.matched_count:
            previous_id = await _archive_online_review(company_id, body.tenant_id)
            if previous_id:
                acquired = await tenants.update_one(
                    {**scope, "cash_rent_claim_id": {"$exists": False},
                     "online_rent_claim_id": previous_id, "online_rent_claim_state": "review"},
                    {"$set": {"cash_rent_claim_id": claim_id, "cash_rent_claim_state": "processing",
                              "cash_rent_claim_started_at": _now().isoformat(), "cash_rent_claim_method": body.method},
                     "$unset": {"online_rent_claim_id": "", "online_rent_claim_state": "",
                                "online_rent_claim_started_at": "", "online_rent_claim_provider": ""}},
                )
        if not acquired.matched_count:
            raise HTTPException(409, "Een huurbetaling loopt of vereist controle.")
    except BaseException:
        await release(require_match=False)
        raise
    try:
        if review_payment is not None:
            await _validate_linked_pos_review(body, company_id, review_payment)
            await _reject_tenant_pos_history(company_id, body.tenant_id, review_payment=review_payment)
        else:
            await _reject_tenant_pos_history(company_id, body.tenant_id)
        if manual:
            preparation = await _deps.db.pos_invoice_preparations.with_options(
                read_preference=ReadPreference.PRIMARY,
            ).find_one({
                "company_id": company_id, "tenant_id": body.tenant_id, "state": "prepared_not_dispatchable",
            }, {"_id": 1})
            reserved = await _deps.db.invoices.with_options(read_preference=ReadPreference.PRIMARY).find_one({
                "company_id": company_id, "tenant_id": body.tenant_id,
                "rent_checkout_reservation": {"$regex": "^pos-(?:preparation|coordinated):"},
            }, {"_id": 1})
            if preparation is not None or reserved is not None:
                raise HTTPException(409, "Een pinbetaling wordt voorbereid of vereist controle. Registreer niet opnieuw.")
        yield claim
    except BaseException:
        if not claim["started"]:
            await release(require_match=True)
        else:
            try:
                marked = await tenants.update_one(
                    {**scope, "cash_rent_claim_id": claim_id},
                    {"$set": {"cash_rent_claim_state": "review"}},
                )
                if not marked.matched_count:
                    raise RuntimeError("Huurreservering ontbreekt")
            except Exception as mark_error:
                log.exception("Markeren huurreservering mislukt: %s", body.tenant_id)
                raise HTTPException(502, f"De {description.lower()} vereist controle. Registreer niet opnieuw.") from mark_error
        raise
    else:
        await release(require_match=True)


@asynccontextmanager
async def cash_payment_claims(body, company_id: str, actor_id: str | None = None, *,
                              record_only: bool = False, online_attempts: dict | None = None, review_payment=None):
    async with _cash_rent_tenant_claim(body, company_id, review_payment=review_payment) as tenant_claim:
        async with _cash_checkout_claims(
            body, company_id, actor_id, record_only=record_only, online_attempts=online_attempts,
            review_payment=review_payment,
        ) as existing:
            async with _cash_selected_invoice_claims(body, company_id, existing) as selected:
                if tenant_claim is not None:
                    tenant_claim["started"] = True
                yield {**existing, **selected}


@asynccontextmanager
async def cash_debt_checkout_claim(body, tenant_id: str, company_id: str):
    if body.method not in {"contant", "bank"}:
        yield None
        return
    if body.method == "contant" and body.cash_request_id and await _deps.db.payments.find_one({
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
    if body.expected_amount is None or (body.method == "contant" and not body.cash_request_id):
        raise HTTPException(400, "De betaling mist een verwacht bedrag of verzoeknummer. Vernieuw het overzicht.")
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
            raise HTTPException(502, "De betaling is geregistreerd, maar de online status vereist controle. Registreer niet opnieuw.")
        if body.method == "contant" and link.get("method") in {"creditcard", "ideal"}:
            asyncio.create_task(_cancel_after_cash(link, None, body.cash_request_id, []))


async def cash_installment_checkout_risk(body, plan: dict):
    if body.method not in {"contant", "bank"}:
        return None
    if body.method == "contant" and body.cash_request_id and await _deps.db.payments.find_one({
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
    if body.method == "contant" and not body.cash_request_id:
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
        if body.method == "contant" and link.get("method") in {"creditcard", "ideal"}:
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
    acknowledge_previous_payment: bool = False


class CurrencyIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    currency: Literal["SRD", "USD", "EUR"]


class ConfirmDuplicateRefundIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    amount: float = Field(gt=0, allow_inf_nan=False)
    currency: Literal["SRD", "USD", "EUR"]


class CheckoutLinkIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    url: str | None = Field(default=None, max_length=2048)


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


async def _admin_checkout(link: dict, tenant: dict, uni5pay_order_no=None, orders=None) -> dict:
    orders = orders or {}
    amount_cents = link.get("amount_cents")
    balance_unavailable = False
    if link["status"] == "open" and link.get("kind") not in {"restschuld", "termijnen"}:
        try:
            rows = await _available_invoices(link)
            _check_currency(rows, link["currency"])
            amount_cents = _total(rows)
        except HTTPException:
            log.warning("Actueel saldo niet beschikbaar voor checkout %s", link["id"], exc_info=True)
            amount_cents = None
            balance_unavailable = True
    return {
        "id": link["id"], "tenant_name": tenant.get("name") or "Onbekende huurder",
        "kind": link.get("kind") or "huur", "status": link["status"],
        "method": link.get("method"), "provider_reference": link.get("provider_id"),
        "uni5pay_order_no": uni5pay_order_no,
        "amount_cents": amount_cents, "currency": link.get("currency"),
        "balance_unavailable": balance_unavailable,
        "checkout_link_available": bool(link.get("access_token_encrypted")),
        "checkout_link_revoked": bool(link.get("revoked_at")),
        "checkout_link_expired": not link.get("permanent_link") and link["expires_at"].replace(tzinfo=timezone.utc) <= _now(),
        "attempted_at": link.get("attempted_at"),
        "invoices": [{"invoice_number": row.get("invoice_number")}
                     for row in link.get("invoice_snapshot") or []],
        "can_cancel": link["status"] == "pending" and link.get("method") in {"creditcard", "ideal"},
        "provider_paid_unbooked": link.get("provider_id") in link.get("review_paid_provider_ids", []),
        "previous_attempts": [{
            "provider_reference": item.get("provider_id"),
            "uni5pay_order_no": orders.get((item.get("provider_id"), link["tenant_id"])),
            "amount_cents": item.get("amount_cents"), "currency": item.get("currency"),
            "status": item.get("status"), "closed_at": item.get("closed_at"),
            "provider_paid_unbooked": item.get("provider_id") in link.get("review_paid_provider_ids", []),
        } for item in link.get("superseded_attempts", [])],
    }


@router.get("/rent-checkouts/active")
async def admin_active_checkouts(response: Response, offset: int = 0, user: dict = Depends(_deps.get_current_user)):
    cid = _checkout_admin(user)
    if offset < 0:
        raise HTTPException(400, "Ongeldige pagina.")
    _private(response)
    rows = await _deps.db.rent_checkouts.find(
        {"company_id": cid, "$or": [
            {"status": {"$in": ["pending", "creating", "processing", "cash_processing", "review",
                                "retiring", "previous_processing", "releasing_expired", "transferring"]}},
            {"status": "open", "expires_at": {"$gt": _now()}},
            {"status": {"$in": ["transferred", "legacy_processing"]},
             "expires_at": {"$gt": _now()}, "revoked_at": None},
            {"permanent_link": True, "revoked_at": {"$exists": False}},
            {"superseded_pending": True},
        ]},
        {"_id": 0},
    ).sort([("attempted_at", -1), ("id", 1)]).skip(offset).limit(51).to_list(51)
    tenant_ids = list({row["tenant_id"] for row in rows[:50]})
    tenants = await _deps.db.tenants.find(
        {"company_id": cid, "id": {"$in": tenant_ids}}, {"_id": 0, "id": 1, "name": 1},
    ).to_list(None)
    by_id = {tenant["id"]: tenant for tenant in tenants}
    uni5pay_ids = list({row["provider_id"] for row in rows[:50]
                        if row.get("method") == "uni5pay_link" and row.get("provider_id")})
    uni5pay_ids.extend(item["provider_id"] for row in rows[:50]
                       for item in row.get("superseded_attempts", []) if item.get("provider_id"))
    orders = {}
    if uni5pay_ids:
        transactions = await _deps.db.kiosk_uni5pay_payments.find(
            {"company_id": cid, "id": {"$in": uni5pay_ids}},
            {"_id": 0, "id": 1, "tenant_id": 1, "ext_order_no": 1},
        ).to_list(None)
        orders = {(tx["id"], tx.get("tenant_id")): tx.get("ext_order_no") for tx in transactions}
    return {"items": [await _admin_checkout(
                row, by_id.get(row["tenant_id"], {}),
                orders.get((row.get("provider_id"), row["tenant_id"])) if row.get("method") == "uni5pay_link" else None,
                orders,
            ) for row in rows[:50]],
            "has_more": len(rows) > 50}


@router.post("/rent-checkouts/{checkout_id}/link")
async def admin_checkout_link(checkout_id: str, body: CheckoutLinkIn, response: Response,
                              user: dict = Depends(_deps.get_current_user)):
    from settings_service import decrypt, encrypt

    _private(response)
    cid = _checkout_admin(user)
    link = await _deps.db.rent_checkouts.find_one({"id": checkout_id, "company_id": cid}, {"_id": 0})
    if not link:
        raise HTTPException(404, "Online betaling niet gevonden.")
    if link.get("revoked_at"):
        raise HTTPException(410, "Deze SuriRent-betaallink is ingetrokken.")
    if not link.get("permanent_link") and link["expires_at"].replace(tzinfo=timezone.utc) <= _now():
        raise HTTPException(410, "Deze SuriRent-betaallink is verlopen.")
    if body.url is not None:
        try:
            parsed = urlsplit(body.url.strip())
            origin = urlsplit(_origin())
        except ValueError as exc:
            raise HTTPException(400, "Ongeldige SuriRent-betaallink.") from exc
        if (parsed.scheme != origin.scheme or parsed.netloc != origin.netloc
                or parsed.query or parsed.fragment or not re.fullmatch(r"/huur/[A-Za-z0-9_-]{32}", parsed.path)):
            raise HTTPException(400, "Gebruik de oorspronkelijke SuriRent-betaallink uit de sms.")
        token = parsed.path.rsplit("/", 1)[-1]
        if _hash(token) != link["token_hash"]:
            raise HTTPException(400, "Deze link hoort niet bij dit betaalverzoek.")
        saved = await _deps.db.rent_checkouts.update_one(
            {"id": checkout_id, "company_id": cid, "token_hash": link["token_hash"],
             "revoked_at": {"$exists": False},
             "$or": [{"permanent_link": True}, {"expires_at": {"$gt": _now()}}]},
            {"$set": {"access_token_encrypted": encrypt(token)}},
        )
        if not saved.matched_count:
            raise HTTPException(409, "Het betaalverzoek is gewijzigd of de link is verlopen.")
    else:
        encrypted = link.get("access_token_encrypted")
        if not encrypted:
            raise HTTPException(404, "De oorspronkelijke link is niet opgeslagen. Koppel de link uit de sms.")
        token = decrypt(encrypted)
        if not token:
            raise HTTPException(409, "De opgeslagen betaallink kon niet worden ontsleuteld.")
        if not re.fullmatch(r"[A-Za-z0-9_-]{32}", token) or _hash(token) != link.get("token_hash"):
            raise HTTPException(409, "De opgeslagen betaallink kon niet worden gecontroleerd.")
    return {"url": f"{_origin()}/huur/{token}"}


@router.post("/rent-checkouts/{checkout_id}/revoke-link")
async def admin_revoke_checkout_link(checkout_id: str, user: dict = Depends(_deps.get_current_user)):
    cid = _checkout_admin(user)
    link = await _deps.db.rent_checkouts.find_one({"id": checkout_id, "company_id": cid}, {"_id": 0})
    if not link:
        raise HTTPException(404, "Online betaling niet gevonden.")
    if link.get("kind") in {"restschuld", "termijnen"}:
        raise HTTPException(409, "Deze betaallink kan hier niet worden ingetrokken.")
    if link.get("revoked_at"):
        return {"ok": True}
    result = await _deps.db.rent_checkouts.update_one(
        {"id": checkout_id, "company_id": cid, "revoked_at": None,
         "sms_status": {"$ne": "sending"},
         "status": {"$nin": ["creating", "processing", "cash_processing", "retiring",
                              "previous_processing", "releasing_expired", "transferring", "legacy_processing"]}},
        {"$set": {"revoked_at": _now()}, "$unset": {"permanent_link": ""}},
    )
    if not result.modified_count:
        raise HTTPException(409, "De betaling wordt verwerkt of de link is gewijzigd. Controleer de status en probeer opnieuw.")
    return {"ok": True}


@router.post("/rent-checkouts/{checkout_id}/refresh")
async def admin_refresh_checkout(checkout_id: str, user: dict = Depends(_deps.get_current_user)):
    cid = _checkout_admin(user)
    link = await _deps.db.rent_checkouts.find_one({"id": checkout_id, "company_id": cid}, {"_id": 0})
    if not link:
        raise HTTPException(404, "Online betaling niet gevonden.")
    if (link["status"] != "pending" and not link.get("superseded_pending")
            and not (link["status"] == "review" and link.get("method") == "uni5pay_link" and link.get("provider_id"))):
        raise HTTPException(409, "Deze betaling kan niet automatisch worden gecontroleerd. Neem contact op met ondersteuning.")
    if link["status"] == "review":
        await _check_review_providers(link)
        return {"status": "review"}
    result = await _sync(link, force=True)
    if result.get("superseded_pending"):
        result = await _sync_superseded(result)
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


async def _open_invoice_ids(company_id: str, tenant_id: str, currency: str, *, candidates: list[dict] | None = None) -> list[str]:
    def amount(value, invoice_id):
        try:
            result = Decimal(str(value))
            if not result.is_finite() or result < 0:
                raise InvalidOperation
            return result
        except (InvalidOperation, ValueError, TypeError) as error:
            log.warning("Ongeldig bedrag op factuur %s", invoice_id)
            raise _UnknownInvoiceBalance(
                409, "Het actuele factuursaldo kan niet worden vastgesteld. Neem contact op met uw verhuurder.",
            ) from error

    if candidates is None:
        candidates = await _deps.db.invoices.find({
            "company_id": company_id, "tenant_id": tenant_id, "archived": {"$ne": True},
            "status": {"$nin": ["cancelled", "archived", "void"]},
        }, {"_id": 0}).to_list(None)
    candidates = [row for row in candidates if (row.get("currency") or "SRD") == currency]
    for row in candidates:
        total = amount(row.get("amount_due") if row.get("amount_due") is not None else row.get("amount"), row["id"])
        if row.get("paid_amount") is None and (
            row.get("status") != "paid"
            or total > amount(row.get("amount"), row["id"])
        ):
            log.warning("Onbekend betaald saldo van factuur %s", row["id"])
            raise _UnknownInvoiceBalance(409, "Het actuele factuursaldo kan niet worden vastgesteld. Neem contact op met uw verhuurder.")
    candidates = [row for row in candidates if not (row.get("status") == "paid" and row.get("paid_amount") is None)]
    enriched = await _deps.enrich_rent_invoices(candidates)
    raw_by_id = {row["id"]: row for row in candidates}
    if len(enriched) != len(raw_by_id) or {row["id"] for row in enriched} != set(raw_by_id):
        raise HTTPException(502, "De facturen konden niet volledig worden gecontroleerd. Neem contact op met uw verhuurder.")
    open_ids = []
    for row in enriched:
        raw = raw_by_id[row["id"]]
        total = raw.get("amount_due")
        if total is None:
            total = raw.get("amount") or 0
        if amount(total, row["id"]) - amount(raw["paid_amount"], row["id"]) > Decimal("0.005"):
            open_ids.append(row["id"])
    if len(open_ids) > 60:
        raise HTTPException(400, "Meer dan 60 openstaande facturen; betaallink vereist handmatige controle.")
    return open_ids


async def _currency_options(link: dict) -> list[dict]:
    options = []
    candidates = await _deps.db.invoices.find(
        {"company_id": link["company_id"], "tenant_id": link["tenant_id"], "archived": {"$ne": True},
         "status": {"$nin": ["cancelled", "archived", "void"]}},
        {"_id": 0},
    ).to_list(None)
    for currency in ("SRD", "USD", "EUR"):
        try:
            ids = await _open_invoice_ids(link["company_id"], link["tenant_id"], currency, candidates=candidates)
            rows = await _invoices(ids, link["company_id"], link["tenant_id"]) if ids else []
            if rows:
                options.append({"currency": currency, "amount": float(Decimal(_total(rows)) / 100),
                                "invoices": _invoice_summary(rows), "available": True})
        except HTTPException:
            log.warning("Facturen in %s niet beschikbaar voor checkout %s", currency, link["id"], exc_info=True)
            options.append({"currency": currency, "available": False})
    unsupported = sorted({row["currency"] for row in candidates
                          if isinstance(row.get("currency"), str)
                          and row["currency"] not in {"SRD", "USD", "EUR"}
                          and row.get("status") != "paid"})
    options.extend({"currency": currency, "available": False} for currency in unsupported)
    return options


async def _permanent_checkout(company_id: str, tenant_id: str):
    return await _deps.db.rent_checkouts.find_one(
        {"company_id": company_id, "tenant_id": tenant_id, "permanent_link": True},
        {"_id": 0},
    )


async def ensure_permanent_link_index(db):
    await db.rent_checkouts.create_index(
        [("company_id", 1), ("tenant_id", 1)], unique=True,
        partialFilterExpression={"permanent_link": True},
        name="one_permanent_rent_link_per_tenant",
    )


async def _promote_checkout(link: dict, *, token: str | None = None):
    if (link.get("kind") in {"restschuld", "termijnen"} or link.get("revoked_at")
            or link.get("status") in {"transferred", "legacy_processing"}):
        return None
    permanent = await _permanent_checkout(link["company_id"], link["tenant_id"])
    if permanent:
        return permanent
    latest = await _deps.db.rent_checkouts.find_one(
        {"company_id": link["company_id"], "tenant_id": link["tenant_id"],
         "kind": {"$nin": ["restschuld", "termijnen"]}},
        {"_id": 0}, sort=[("created_at", -1), ("id", -1)],
    )
    if (not latest or latest["id"] != link["id"]
            or latest.get("sms_status") not in {"accepted", "whatsapp_accepted"}
            or latest["expires_at"].replace(tzinfo=timezone.utc) <= _now()):
        return None
    updates = {"permanent_link": True}
    if token and not latest.get("access_token_encrypted"):
        from settings_service import encrypt
        updates["access_token_encrypted"] = encrypt(token)
    try:
        result = await _deps.db.rent_checkouts.update_one(
            {"id": link["id"], "company_id": link["company_id"], "tenant_id": link["tenant_id"],
             "token_hash": link["token_hash"], "revoked_at": {"$exists": False},
             "expires_at": {"$gt": _now()},
             "status": {"$nin": ["releasing_expired", "transferred", "legacy_processing", "transferring"]},
             "sms_status": {"$in": ["accepted", "whatsapp_accepted"]}},
            {"$set": updates},
        )
    except DuplicateKeyError:
        return await _permanent_checkout(link["company_id"], link["tenant_id"])
    if not result.matched_count:
        return None
    return await _deps.db.rent_checkouts.find_one(
        {"id": link["id"], "company_id": link["company_id"]}, {"_id": 0},
    )


async def migrate_valid_legacy_links():
    cursor = _deps.db.rent_checkouts.find(
        {"kind": {"$nin": ["restschuld", "termijnen"]}},
        {"_id": 0},
    ).sort([("company_id", 1), ("tenant_id", 1), ("created_at", -1), ("id", -1)])
    previous = None
    async for link in cursor:
        company_id, tenant_id = link.get("company_id"), link.get("tenant_id")
        key = (company_id, tenant_id)
        if key == previous:
            continue
        previous = key
        if (not company_id or not tenant_id or not link.get("id") or not link.get("token_hash")
                or not isinstance(link.get("expires_at"), datetime)):
            log.error("Ongeldige huur-betaallink bij migratie; vereist controle: %s", link.get("id"))
            continue
        if (link.get("revoked_at") or link.get("sms_status") not in {"accepted", "whatsapp_accepted"}
                or link["expires_at"].replace(tzinfo=timezone.utc) <= _now()):
            continue
        tenant = await _deps.db.tenants.find_one(
            {"id": tenant_id, "company_id": company_id, "status": {"$ne": "archived"}},
            {"_id": 0, "id": 1},
        )
        if tenant:
            await _promote_checkout(link)


async def _available_invoices(link: dict) -> list[dict]:
    if link.get("kind") in {"restschuld", "termijnen"}:
        raise HTTPException(400, "Factuurselectie is niet beschikbaar voor deze betaallink.")
    if link.get("superseded_pending"):
        attempts = [item for item in link.get("superseded_attempts", []) if item.get("status") == "pending"]
        if not attempts:
            raise HTTPException(409, "Een eerder betaalverzoek vereist controle. Neem contact op met uw verhuurder.")
        for attempt in attempts:
            ids = attempt.get("selected_invoice_ids") or link.get("invoice_ids") or []
            if not ids:
                raise HTTPException(409, "De facturen van een eerder betaalverzoek ontbreken.")
            await _invoices(ids, link["company_id"], link["tenant_id"])
    if "_legacy_scope_invoice_ids" in link:
        ids = link["_legacy_scope_invoice_ids"]
        return await _invoices(ids, link["company_id"], link["tenant_id"]) if ids else []
    latest = await _permanent_checkout(link["company_id"], link["tenant_id"])
    if not latest:
        latest = await _deps.db.rent_checkouts.find_one(
            {"company_id": link["company_id"], "tenant_id": link["tenant_id"],
             "kind": {"$nin": ["restschuld", "termijnen"]}},
            {"_id": 0, "id": 1, "sms_status": 1}, sort=[("created_at", -1), ("id", -1)],
        )
    ids = (await _open_invoice_ids(link["company_id"], link["tenant_id"], link["currency"])
           if latest and latest["id"] == link["id"]
           and (latest.get("permanent_link") or latest.get("sms_status") in {"accepted", "whatsapp_accepted"})
           else link["invoice_ids"])
    return await _invoices(ids, link["company_id"], link["tenant_id"]) if ids else []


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
    if link.get("revoked_at"):
        raise HTTPException(410, "Deze betaallink is ingetrokken. Neem contact op met uw verhuurder.")
    expiry = link["expires_at"]
    if not link.get("permanent_link") and expiry.replace(tzinfo=timezone.utc) <= _now():
        raise HTTPException(410, "Deze betaallink is verlopen. Vraag uw verhuurder om een nieuwe link.")
    if link.get("kind") == "restschuld":
        await _debt_tenant(link)
    else:
        tenant = await _deps.db.tenants.find_one(
            {"id": link["tenant_id"], "company_id": link["company_id"]}, {"_id": 0, "id": 1, "status": 1},
        )
        if not tenant or tenant.get("status") == "archived":
            raise HTTPException(410, "Deze betaallink is niet meer beschikbaar.")
        if link.get("kind") != "termijnen" and not link.get("permanent_link"):
            permanent = await _promote_checkout(link, token=token)
            if permanent and permanent["id"] == link["id"]:
                link = permanent
        if link.get("permanent_link") and not link.get("access_token_encrypted"):
            from settings_service import encrypt
            await _deps.db.rent_checkouts.update_one(
                {"id": link["id"], "company_id": link["company_id"], "token_hash": link["token_hash"],
                 "permanent_link": True, "revoked_at": {"$exists": False},
                 "access_token_encrypted": None},
                {"$set": {"access_token_encrypted": encrypt(token)}},
            )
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
    whatsapp_fallback: dict | None = None, record_id: str | None = None,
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
        whatsapp_fallback=whatsapp_fallback, **({"record_id": record_id} if record_id else {}))


async def send_automatic_invoice_checkout(invoice: dict, tenant: dict, *, purpose: str,
                                          focus_label: str, whatsapp_fallback: dict,
                                          message_prefix: str = "", record_id: str | None = None):
    cid, tenant_id = invoice["company_id"], invoice["tenant_id"]
    currency = invoice.get("currency") or "SRD"
    if not await _methods(cid, currency):
        log.info("Geen online betaalmethode voor automatische factuurmelding bedrijf=%s valuta=%s", cid, currency)
        return None
    try:
        open_ids = await _open_invoice_ids(cid, tenant_id, currency)
    except _UnknownInvoiceBalance:
        log.warning("Geen automatische betaallink: een factuursaldo is onbekend.")
        return None
    if not open_ids:
        log.info("Geen openstaande facturen voor automatische factuurmelding bedrijf=%s", cid)
        return None
    return await _send_checkout(
        open_ids, cid, purpose=purpose, max_segments=2, focus_invoice_id=invoice["id"],
        focus_label=focus_label, whatsapp_fallback=whatsapp_fallback, message_prefix=message_prefix,
        **({"record_id": record_id} if record_id else {}),
    )


async def _deliver_checkout_sms(link: dict, tenant: dict, *, label: str = "Huurbetaling",
                                message_prefix: str = "", purpose: str = "Huur-betaallink", max_segments: int = 1,
                                whatsapp_fallback: dict | None = None, record_id: str | None = None):
    cid = link["company_id"]
    cfg = await _deps.get_company_section(cid, "messente")
    sender = cfg.get("budgetsms_sender")
    if not cfg.get("enabled") or not sender:
        raise HTTPException(400, "Configureer eerst de SMS-verzending van dit bedrijf.")
    from messente_service import MessenteError, _validate_number, validate_sms_body
    from settings_service import decrypt, encrypt
    regular = link.get("kind") not in {"restschuld", "termijnen"}
    existing = None
    if regular:
        existing = await _permanent_checkout(cid, link["tenant_id"])
        if not existing:
            latest = await _deps.db.rent_checkouts.find_one(
                {"company_id": cid, "tenant_id": link["tenant_id"],
                 "kind": {"$nin": ["restschuld", "termijnen"]}},
                {"_id": 0}, sort=[("created_at", -1), ("id", -1)],
            )
            if latest and not latest.get("revoked_at"):
                if latest.get("sms_status") in {"sending", "unconfirmed"}:
                    raise HTTPException(409, "Een eerdere SMS-verzending is nog niet bevestigd. Controleer de SMS-geschiedenis en trek de link zo nodig in.")
                existing = await _promote_checkout(latest)
        if existing:
            if existing.get("sms_status") not in {"accepted", "whatsapp_accepted"}:
                raise HTTPException(409, "Een eerdere SMS-verzending is nog niet bevestigd. Controleer de SMS-geschiedenis en trek de link zo nodig in.")
            token = decrypt(existing.get("access_token_encrypted") or "")
            if not token or not re.fullmatch(r"[A-Za-z0-9_-]{32}", token) or _hash(token) != existing["token_hash"]:
                raise HTTPException(409, "Koppel eerst de oorspronkelijke SuriRent-link uit de SMS in Online huurbetalingen.")
        else:
            token = secrets.token_urlsafe(24)
    else:
        token = secrets.token_urlsafe(24)
    url = f"{_origin()}/huur/{token}"
    message = f"{message_prefix}{label} {link['currency']} {Decimal(link['amount_cents']) / 100:.2f}. Betaal veilig: {url}"
    from sms_templates import add_tenant_greeting, render
    message = render(cfg, "checkout", message, {
        "extra": message_prefix, "omschrijving": label,
        "bedrag": f"{link['currency']} {Decimal(link['amount_cents']) / 100:.2f}", "link": url,
    })
    message = add_tenant_greeting(message, tenant.get("name"))
    try:
        phone = _validate_number(tenant["phone"])
        validate_sms_body(message, max_segments=max_segments)
    except MessenteError as exc:
        raise HTTPException(400, str(exc)) from exc
    now = _now()
    if existing:
        claimed = await _deps.db.rent_checkouts.update_one(
            {"id": existing["id"], "company_id": cid, "tenant_id": link["tenant_id"],
             "permanent_link": True, "revoked_at": {"$exists": False},
             "sms_status": existing["sms_status"]},
            {"$set": {"sms_status": "sending", "sms_started_at": now}},
        )
        if not claimed.modified_count:
            raise HTTPException(409, "De betaallink of SMS-verzending is gewijzigd. Controleer de status.")
        checkout_id = existing["id"]
    else:
        created = {
            **link, "id": _deps.new_id(), "token_hash": _hash(token),
            "access_token_encrypted": encrypt(token), "status": "open",
            "created_at": now, "expires_at": now + timedelta(days=7), "sms_status": "sending",
        }
        if regular:
            created.update({"permanent_link": True, "sms_started_at": now})
        try:
            await _deps.db.rent_checkouts.insert_one(created)
        except DuplicateKeyError as error:
            raise HTTPException(409, "Er wordt al een SuriRent-link aangemaakt. Controleer de SMS-geschiedenis voordat u opnieuw verzendt.") from error
        checkout_id = created["id"]
    try:
        options = {"max_segments": max_segments}
        if record_id:
            options["record_id"] = record_id
        if whatsapp_fallback is not None:
            fallback = {**whatsapp_fallback, "body": message}
            fallback["variables"] = {
                **fallback.get("variables", {}),
                "3": f"{link['currency']} {Decimal(link['amount_cents']) / 100:.2f}",
                "5": url,
            }
            options["whatsapp_fallback"] = fallback
        result = await _deps.send_company_sms(cid, cfg, phone, message, purpose, tenant_id=link.get("tenant_id"), **options)
    except Exception:
        await _deps.db.rent_checkouts.update_one(
            {"id": checkout_id, "sms_status": "sending"}, {"$set": {"sms_status": "unconfirmed"}},
        )
        log.exception("Huur-betaallink SMS niet bevestigd voor checkout %s", checkout_id)
        raise HTTPException(502, "De SMS-verzending is niet bevestigd. Controleer de SMS-geschiedenis voordat u opnieuw verstuurt.")
    channel = result.get("channel", "sms") if isinstance(result, dict) else "sms"
    saved = await _deps.db.rent_checkouts.update_one(
        {"id": checkout_id, "sms_status": "sending"},
        {"$set": {"sms_status": "whatsapp_accepted" if channel == "whatsapp" else "accepted"},
         "$unset": {"sms_started_at": ""}},
    )
    if not saved.modified_count:
        raise HTTPException(502, "De SMS is aangeboden, maar de status vereist controle. Verstuur niet opnieuw.")
    return {"ok": True, "expires_at": None if regular else created["expires_at"], "channel": channel,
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
    if tx.get("deposit_checkout_id"):
        raise HTTPException(409, "Deze betaling is bestemd voor een borg.")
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


async def _release_attempt_reservations(link: dict, reservation_id: str, attempts: list[dict], currency: str,
                                        *, session=None):
    query = {"company_id": link["company_id"], "tenant_id": link["tenant_id"],
             "rent_checkout_reservation": reservation_id}
    options = {"session": session} if session is not None else {}
    invoices = await _deps.db.invoices.find(query, {"_id": 0, "id": 1}, **options).to_list(None)
    for invoice in invoices:
        pending = next((item for item in attempts
                        if item.get("status") == "pending"
                        and (item.get("currency") or link["currency"]) == currency
                        and invoice["id"] in (item.get("selected_invoice_ids") or link.get("invoice_ids") or [])
                        and item.get("reservation_id")), None)
        update = ({"$set": {"rent_checkout_reservation": pending["reservation_id"]}} if pending
                  else {"$unset": {"rent_checkout_reservation": ""}})
        result = await _deps.db.invoices.update_one({**query, "id": invoice["id"]}, update, **options)
        if not result.matched_count:
            raise HTTPException(409, "De factuurreservering is gewijzigd en vereist controle.")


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
    await _release_attempt_reservations(link, link.get("attempt_id") or link["id"],
                                        link.get("superseded_attempts", []), link["currency"])


async def _restore_start_reservations(link: dict, reserved_rows: list[tuple[str, str | None]]):
    try:
        for invoice_id, previous in reserved_rows:
            update = ({"$set": {"rent_checkout_reservation": previous}} if previous
                      else {"$unset": {"rent_checkout_reservation": ""}})
            restored = await _deps.db.invoices.update_one(
                {"id": invoice_id, "company_id": link["company_id"], "tenant_id": link["tenant_id"],
                 "rent_checkout_reservation": link["attempt_id"]},
                update,
            )
            if not restored.matched_count:
                raise HTTPException(409, "De factuurreservering is gewijzigd.")
    except Exception as error:
        log.exception("Herstellen van factuurreserveringen vereist controle: checkout %s", link["id"])
        await _deps.db.rent_checkouts.update_one(
            {"id": link["id"], "status": "creating", "attempt_id": link["attempt_id"]},
            {"$set": {"status": "review", "review_reason": "reservation_restore_unconfirmed"}},
        )
        raise HTTPException(502, "De factuurreservering vereist controle. Betaal niet opnieuw.") from error


async def _foreign_reservations(link: dict, invoice_ids: list[str]) -> list[str]:
    if not link.get("permanent_link") or not invoice_ids:
        return []
    allowed = {link.get("attempt_id") or link["id"]}
    allowed.update(item.get("reservation_id") for item in link.get("superseded_attempts", [])
                   if item.get("status") in {"pending", "review"})
    rows = await _deps.db.invoices.find(
        {"id": {"$in": invoice_ids}, "company_id": link["company_id"], "tenant_id": link["tenant_id"]},
        {"_id": 0, "rent_checkout_reservation": 1},
    ).to_list(len(invoice_ids))
    return list(dict.fromkeys(row["rent_checkout_reservation"] for row in rows
                              if row.get("rent_checkout_reservation")
                              and row["rent_checkout_reservation"] not in allowed))


async def _transfer_expired_uni5pay(link: dict, reservation: str) -> dict | None:
    scope = {"company_id": link["company_id"], "tenant_id": link["tenant_id"]}
    source = await _deps.db.rent_checkouts.find_one({
        **_cash_checkout_reservation_query(link["company_id"], link["tenant_id"], reservation),
        "id": {"$ne": link["id"]}, "permanent_link": {"$ne": True},
        "kind": {"$nin": ["termijnen", "restschuld"]},
        "status": {"$in": ["open", "pending", "paid", "failed"]},
    }, {"_id": 0})
    if not source or not source.get("currency") or not isinstance(source.get("expires_at"), datetime):
        return None
    active = not source.get("revoked_at") and source["expires_at"].replace(tzinfo=timezone.utc) > _now()
    if active and (source["status"] != "pending" or source.get("method") != "uni5pay_link"
                   or not source.get("token_hash") or not source.get("invoice_ids")
                   or len(source["invoice_ids"]) > 60):
        return None
    if source["status"] == "paid" and not source.get("live_update_sent"):
        return None
    pending = [item for item in source.get("superseded_attempts", []) if item.get("status") == "pending"]
    if bool(pending) != bool(source.get("superseded_pending")):
        return None
    if source["status"] == "failed" and (
        not source.get("failure_confirmed")
        or (source.get("method") == "uni5pay_link" and source.get("provider_id"))
    ):
        return None
    if (source["status"] == "open" and source.get("provider_id")
            and source["provider_id"] not in {item.get("provider_id") for item in pending}):
        return None
    if source["status"] == "pending":
        if source.get("method") != "uni5pay_link":
            return None
        pending.append({
            **{key: source.get(key) for key in (
                "provider_id", "method", "amount_cents", "currency", "invoice_snapshot",
            )},
            "attempt_id": source.get("attempt_id") or source["id"],
            "reservation_id": source.get("attempt_id") or source["id"],
            "selected_invoice_ids": source.get("selected_invoice_ids") or source.get("invoice_ids") or [],
            "source_checkout_id": source.get("legacy_initiator") or source["id"],
            "status": "pending", "closed_at": _now(),
        })
    if not pending:
        return None
    attempts, provider_ids, attempt_ids = [], set(), set()
    existing_providers = {item.get("provider_id") for item in link.get("superseded_attempts", [])}
    existing_attempts = {item.get("attempt_id") or item.get("reservation_id")
                         for item in link.get("superseded_attempts", [])}
    existing_attempts.add(link.get("attempt_id") or link["id"])
    for item in pending:
        invoice_ids = item.get("selected_invoice_ids") or source.get("invoice_ids") or []
        attempt_id = item.get("attempt_id") or item.get("reservation_id")
        currency = item.get("currency") or source["currency"]
        provider_id = item.get("provider_id")
        if (not provider_id or not item.get("amount_cents") or not item.get("reservation_id")
                or not attempt_id or item.get("method") not in {None, "uni5pay_link"}
                or not invoice_ids or len(invoice_ids) > 60
                or provider_id in provider_ids or provider_id in existing_providers
                or attempt_id in attempt_ids or attempt_id in existing_attempts
                or (active and not set(invoice_ids).issubset(set(source["invoice_ids"])))):
            return None
        rows = await _invoices(invoice_ids, link["company_id"], link["tenant_id"])
        _check_currency(rows, currency)
        provider_ids.add(provider_id)
        attempt_ids.add(attempt_id)
        attempts.append({
            **item, "attempt_id": attempt_id, "method": "uni5pay_link", "currency": currency,
            "selected_invoice_ids": invoice_ids, "source_checkout_id": item.get("source_checkout_id") or source["id"],
        })
    reservation_attempt = next((item for item in attempts if item["reservation_id"] == reservation), None)
    if not reservation_attempt or not await _deps.db.invoices.find_one({
        **scope, "id": {"$in": reservation_attempt["selected_invoice_ids"]},
        "rent_checkout_reservation": reservation,
    }, {"_id": 0, "id": 1}):
        return None
    transfer_id = str(uuid.uuid4())
    target_claim = await _deps.db.rent_checkouts.update_one(
        {**scope, "id": link["id"], "status": "open", "permanent_link": True,
         "revoked_at": {"$exists": False}, "attempt_id": link.get("attempt_id"), "currency": link["currency"]},
        {"$set": {"status": "transferring", "transfer_id": transfer_id, "attempted_at": _now()}},
    )
    if not target_claim.modified_count:
        raise HTTPException(409, "Het betaalverzoek is gewijzigd. Controleer de status opnieuw.")
    source_claimed = False
    try:
        source_claim = await _deps.db.rent_checkouts.update_one(
            {**scope, "id": source["id"], "status": source["status"], "method": source.get("method"),
             "attempt_id": source.get("attempt_id"), "provider_id": source.get("provider_id"),
             "permanent_link": {"$ne": True}, "currency": source["currency"],
             "superseded_pending": source.get("superseded_pending"),
             "superseded_attempts": source["superseded_attempts"] if "superseded_attempts" in source
                                    else {"$exists": False},
             "revoked_at": source.get("revoked_at"), "expires_at": source["expires_at"]},
            {"$set": {"status": "transferring", "transfer_id": transfer_id,
                      "transfer_target": link["id"], "attempted_at": _now()}},
        )
        if not source_claim.modified_count:
            restored = await _deps.db.rent_checkouts.update_one(
                {**scope, "id": link["id"], "status": "transferring", "transfer_id": transfer_id},
                {"$set": {"status": "open"}, "$unset": {"transfer_id": ""}},
            )
            if not restored.modified_count:
                raise HTTPException(502, "Het betaalverzoek vereist controle. Betaal niet opnieuw.")
            raise HTTPException(409, "Het eerdere betaalverzoek is gewijzigd. Controleer de status opnieuw.")
        source_claimed = True
        copied = await _deps.db.rent_checkouts.update_one(
            {**scope, "id": link["id"], "status": "transferring", "transfer_id": transfer_id},
            {"$set": {"superseded_pending": True, "superseded_reservations_released": False},
             "$push": {"superseded_attempts": {"$each": attempts}}},
        )
        if not copied.modified_count:
            raise HTTPException(409, "Het eerdere betaalverzoek kon niet worden overgedragen.")
        retired = await _deps.db.rent_checkouts.update_one(
            {**scope, "id": source["id"], "status": "transferring", "transfer_id": transfer_id},
            {"$set": {"status": "transferred", "transferred_at": _now(), "superseded_pending": False}},
        )
        if not retired.modified_count:
            raise HTTPException(409, "Het eerdere betaalverzoek kon niet worden afgesloten.")
        reopened = await _deps.db.rent_checkouts.update_one(
            {**scope, "id": link["id"], "status": "transferring", "transfer_id": transfer_id},
            {"$set": {"status": "open"}, "$unset": {"transfer_id": ""}},
        )
        if not reopened.modified_count:
            raise HTTPException(409, "Het betaalverzoek kon niet worden hervat.")
    except Exception as error:
        if source_claimed:
            await _deps.db.rent_checkouts.update_one(
                {**scope, "id": source["id"], "status": "transferring", "transfer_id": transfer_id},
                {"$set": {"status": "review", "review_reason": "transfer_unconfirmed"}},
            )
            await _deps.db.rent_checkouts.update_one(
                {**scope, "id": link["id"], "status": "transferring", "transfer_id": transfer_id},
                {"$set": {"status": "review", "review_reason": "transfer_unconfirmed"}},
            )
            log.exception("Overdracht huurbetaling vereist controle: checkout %s", source["id"])
            raise HTTPException(502, "Het eerdere betaalverzoek vereist controle. Betaal niet opnieuw.") from error
        raise
    return await _deps.db.rent_checkouts.find_one({**scope, "id": link["id"]}, {"_id": 0})


def _replaceable_uni5pay_review(link: dict) -> bool:
    if (link.get("status") != "review" or link.get("method") != "uni5pay_link"
            or link.get("kind") in {"restschuld", "termijnen"} or not link.get("amount_cents")):
        return False
    if link.get("review_reason") == "uni5pay_finality_unconfirmed":
        return bool(link.get("provider_id"))
    return (link.get("review_reason") in {None, "provider_start_unconfirmed"}
            and not link.get("provider_id") and bool(link.get("attempt_id"))
            and bool(link.get("selected_invoice_ids")))


async def _retire_uni5pay_attempt(link: dict, expected_status: str, *, require_active_link: bool = False):
    uncertain_start = expected_status == "review" and _replaceable_uni5pay_review(link) and not link.get("provider_id")
    if (link.get("method") != "uni5pay_link" or link.get("kind") in {"restschuld", "termijnen"}
            or (not link.get("provider_id") and not uncertain_start) or not link.get("amount_cents")):
        raise HTTPException(409, "Het online betaalverzoek kan niet veilig worden afgesloten.")
    previous = {key: link.get(key) for key in (
        "attempt_id", "provider_id", "method", "amount_cents", "currency",
        "selected_invoice_ids", "invoice_snapshot", "provider_order_no",
    )}
    previous["selected_invoice_ids"] = link.get("selected_invoice_ids") or link["invoice_ids"]
    previous["reservation_id"] = link.get("attempt_id") or link["id"]
    if expected_status == "review":
        if not _replaceable_uni5pay_review(link):
            raise HTTPException(409, "Het online betaalverzoek vereist controle.")
        previous["review_reason"] = link.get("review_reason") or "provider_start_unconfirmed"
    if link.get("legacy_initiator"):
        previous["source_checkout_id"] = link["legacy_initiator"]
    previous["status"] = "review" if uncertain_start else "pending"
    previous["closed_at"] = _now()
    query = {"id": link["id"], "company_id": link["company_id"], "status": expected_status,
             "attempt_id": link.get("attempt_id"), "provider_id": link.get("provider_id"),
             "currency": link["currency"]}
    if expected_status == "review":
        query.update({
            "tenant_id": link["tenant_id"], "review_reason": link.get("review_reason"),
            "amount_cents": link["amount_cents"], "selected_invoice_ids": link.get("selected_invoice_ids"),
            "superseded_attempts": link.get("superseded_attempts"),
            "superseded_pending": link.get("superseded_pending"),
            "legacy_initiator": link.get("legacy_initiator"),
            "provider_order_no": link.get("provider_order_no"),
        })
    if require_active_link:
        query["revoked_at"] = {"$exists": False}
    if uncertain_start:
        await _deps.db.online_rent_review_history.with_options(write_concern=_CASH_INVOICE_WRITE_CONCERN).update_one(
            {"_id": {"company_id": link["company_id"], "tenant_id": link["tenant_id"],
                     "claim_id": f"checkout-attempt:{link['attempt_id']}"}},
            {"$setOnInsert": {
                "id": str(uuid.uuid4()), "company_id": link["company_id"], "tenant_id": link["tenant_id"],
                "provider": "uni5pay", "method": "uni5pay_link",
                "provider_reference": link.get("provider_order_no"),
                "amount_cents": link["amount_cents"], "currency": link["currency"],
                "started_at": link.get("attempted_at"), "archived_at": _now(),
            }},
            upsert=True,
        )
    claimed = await _deps.db.rent_checkouts.update_one(
        query,
        {"$set": {"status": "retiring", "attempted_at": _now(),
                  "superseded_pending": bool(link.get("superseded_pending")) if uncertain_start else True,
                  "superseded_reservations_released": False},
         "$push": {"superseded_attempts": previous},
         "$unset": {"provider_id": "", "payment": "", "last_checked": "", "review_reason": "",
                    "provider_order_no": ""}},
    )
    if not claimed.modified_count:
        raise HTTPException(409, "Het betaalverzoek is gewijzigd. Controleer de status opnieuw.")
    try:
        saved = await _deps.db.rent_checkouts.update_one(
            {"id": link["id"], "status": "retiring", "attempt_id": link.get("attempt_id")},
            {"$set": {"status": "open"}},
        )
        if not saved.modified_count:
            raise HTTPException(409, "Het betaalverzoek is gewijzigd.")
    except Exception:
        await _deps.db.rent_checkouts.update_one(
            {"id": link["id"], "status": "retiring"},
            {"$set": {"status": "review", "review_reason": "retirement_unconfirmed"}},
        )
        raise


async def _superseded_provider_tx(link: dict, attempt: dict):
    tx = await _deps.db.kiosk_uni5pay_payments.find_one({
        "id": attempt["provider_id"], "company_id": link["company_id"], "tenant_id": link["tenant_id"],
    }, {"_id": 0})
    if not tx:
        raise HTTPException(404, "De oorspronkelijke Uni5Pay-betaling is niet gevonden.")
    if tx.get("status") != "paid":
        config = await uni5pay._config(link["company_id"])
        key = config.get(f'{tx["mode"]}_api_key')
        if not key:
            raise HTTPException(502, "De Uni5Pay-sleutel voor deze betaling ontbreekt.")
        verification_tx = {**tx, "method": tx.get("provider_method", tx["method"])}
        status = await uni5pay._verified_company_status(verification_tx, key)
        if status == "paid":
            await _deps.db.kiosk_uni5pay_payments.update_one(
                {"id": tx["id"], "company_id": link["company_id"], "tenant_id": link["tenant_id"]},
                {"$set": {"status": "paid", "updated_at": _now().isoformat()}},
            )
            tx["status"] = "paid"
        else:
            # An expired hosted session can be restarted; only a confirmed payment is terminal here.
            tx["status"] = "pending"
    return tx


async def _expire_superseded_reservations(link: dict):
    expiry = link.get("expires_at")
    if (link.get("permanent_link") or not expiry or expiry.replace(tzinfo=timezone.utc) > _now()
            or link.get("superseded_reservations_released")
            or link.get("status") not in {"open", "paid", "failed"}):
        return link
    claimed = await _deps.db.rent_checkouts.update_one(
        {"id": link["id"], "status": link["status"], "attempt_id": link.get("attempt_id"),
         "permanent_link": {"$ne": True},
         "superseded_pending": True},
        {"$set": {"status": "releasing_expired", "attempted_at": _now()}},
    )
    if not claimed.modified_count:
        return await _deps.db.rent_checkouts.find_one({"id": link["id"]}, {"_id": 0})
    try:
        reservation_ids = [item["reservation_id"] for item in link.get("superseded_attempts", [])
                           if item.get("reservation_id")]
        reservation_ids.append(link.get("attempt_id") or link["id"])
        await _deps.db.invoices.update_many(
            {"company_id": link["company_id"], "tenant_id": link["tenant_id"],
             "rent_checkout_reservation": {"$in": reservation_ids}},
            {"$unset": {"rent_checkout_reservation": ""}},
        )
        saved = await _deps.db.rent_checkouts.update_one(
            {"id": link["id"], "status": "releasing_expired", "attempt_id": link.get("attempt_id")},
            {"$set": {"status": link["status"], "attempted_at": link.get("attempted_at") or _now(),
                      "superseded_reservations_released": True}},
        )
        if not saved.modified_count:
            raise HTTPException(409, "Het vrijgeven van de verlopen checkout vereist controle.")
    except Exception:
        await _deps.db.rent_checkouts.update_one(
            {"id": link["id"], "status": "releasing_expired"},
            {"$set": {"status": "review", "review_reason": "expiry_release_unconfirmed"}},
        )
        raise
    return await _deps.db.rent_checkouts.find_one({"id": link["id"]}, {"_id": 0})


async def _check_review_providers(link: dict):
    attempts = [item for item in link.get("superseded_attempts", []) if item.get("status") == "pending"]
    if link.get("method") == "uni5pay_link" and link.get("provider_id"):
        attempts.append(link)
    failed_check = None
    for attempt in attempts:
        try:
            tx = await _superseded_provider_tx(link, attempt)
        except HTTPException as error:
            log.warning("Uni5Pay-verzoek op controle kon niet worden gecontroleerd: checkout %s", link["id"], exc_info=True)
            failed_check = error
            continue
        try:
            actual = mope._amount_to_cents(float(tx["original_amount"]))
        except (KeyError, TypeError, ValueError, HTTPException):
            actual = None
        if actual != attempt.get("amount_cents") or tx.get("currency") != (attempt.get("currency") or link.get("currency")):
            raise HTTPException(502, "De Uni5Pay-gegevens van het verzoek op controle komen niet overeen.")
        if tx.get("status") == "paid":
            await _deps.db.rent_checkouts.update_one(
                {"id": link["id"], "status": "review"},
                {"$addToSet": {"review_paid_provider_ids": attempt["provider_id"]}},
            )
    if link.get("method") in {"mope", "creditcard", "ideal"} and link.get("provider_id"):
        try:
            tx = await _provider_tx(link)
            actual = (tx.get("amount_cents") if link["method"] == "mope"
                      else mope._amount_to_cents(tx.get("amount")))
            if actual != link.get("amount_cents") or tx.get("currency") != link.get("currency"):
                raise HTTPException(502, "De providergegevens van het verzoek op controle komen niet overeen.")
            if tx.get("status") == "paid":
                await _deps.db.rent_checkouts.update_one(
                    {"id": link["id"], "company_id": link["company_id"], "tenant_id": link["tenant_id"],
                     "status": "review", "method": link["method"], "provider_id": link["provider_id"]},
                    {"$addToSet": {"review_paid_provider_ids": link["provider_id"]}},
                )
        except HTTPException as error:
            log.warning("Betaalverzoek op controle kon niet worden gecontroleerd: checkout %s", link["id"], exc_info=True)
            failed_check = error
    if failed_check:
        raise failed_check


async def _sync_superseded(link: dict, *, allow_unavailable: bool = False):
    if not link.get("superseded_pending") or link.get("status") not in {"open", "pending", "paid", "failed"}:
        return link
    attempt = None
    failed_check = None
    for candidate in link.get("superseded_attempts", []):
        if candidate.get("status") != "pending":
            continue
        try:
            tx = await _superseded_provider_tx(link, candidate)
        except HTTPException as error:
            log.warning("Eerder Uni5Pay-verzoek kon niet worden gecontroleerd: checkout %s", link["id"], exc_info=True)
            if not (allow_unavailable and isinstance(error, uni5pay.provider.ProviderUnavailable)):
                failed_check = error
            continue
        try:
            actual = mope._amount_to_cents(float(tx["original_amount"]))
        except (KeyError, TypeError, ValueError, HTTPException):
            actual = None
        if actual != candidate["amount_cents"] or tx.get("currency") != (candidate.get("currency") or link["currency"]):
            await _deps.db.rent_checkouts.update_one(
                {"id": link["id"], "status": link["status"], "attempt_id": link.get("attempt_id"),
                 "currency": link["currency"]},
                {"$set": {"status": "review", "review_reason": "superseded_provider_mismatch"}},
            )
            raise HTTPException(502, "Een eerdere betaling komt niet overeen en vereist controle.")
        if tx.get("status") == "paid":
            attempt = candidate
            break
    if not attempt:
        if failed_check:
            raise failed_check
        return link
    claimed = await _deps.db.rent_checkouts.update_one(
        {"id": link["id"], "status": link["status"], "attempt_id": link.get("attempt_id"),
         "currency": link["currency"], "superseded_attempts": link.get("superseded_attempts"),
         "superseded_pending": link.get("superseded_pending")},
        {"$set": {"status": "previous_processing", "attempted_at": _now()}},
    )
    if not claimed.modified_count:
        return await _deps.db.rent_checkouts.find_one({"id": link["id"]}, {"_id": 0})
    try:
        invoice_ids = attempt["selected_invoice_ids"]
        allowed = {item.get("reservation_id") for item in link.get("superseded_attempts", [])}
        allowed.add(link.get("attempt_id") or link["id"])
        invoices = await _deps.db.invoices.find(
            {"id": {"$in": invoice_ids}, "company_id": link["company_id"], "tenant_id": link["tenant_id"]},
            {"_id": 0, "id": 1, "rent_checkout_reservation": 1},
        ).to_list(None)
        reservations = {}
        for invoice in invoices:
            reservation = invoice.get("rent_checkout_reservation")
            if reservation and reservation not in allowed:
                raise HTTPException(409, "Een factuur behoort tot een ander actief betaalverzoek.")
            if reservation:
                reservations[invoice["id"]] = reservation
        amount = float(Decimal(attempt["amount_cents"]) / 100)
        attempt_currency = attempt.get("currency") or link["currency"]
        await uni5pay.consume_uni5pay_payment(
            attempt["provider_id"], company_id=link["company_id"], tenant_id=link["tenant_id"],
            method="uni5pay_link", amount=amount, currency=attempt_currency,
        )
        payment = await _deps.book_rent_checkout({
            **link, **attempt, "currency": attempt_currency, "invoice_ids": invoice_ids, "reservation_ids": reservations,
        })
        attempts = []
        for item in link["superseded_attempts"]:
            if item.get("provider_id") == attempt["provider_id"]:
                item = {**item, "status": "paid", "payment_id": payment["id"],
                        "receipt_number": payment["receipt_number"], "paid_at": _now()}
            attempts.append(item)
        await _release_attempt_reservations(link, attempt["reservation_id"], attempts, attempt_currency)
        saved = await _deps.db.rent_checkouts.update_one(
            {"id": link["id"], "status": "previous_processing", "attempt_id": link.get("attempt_id")},
            {"$set": {"status": link["status"], "attempted_at": link.get("attempted_at") or _now(),
                      "superseded_attempts": attempts,
                      "superseded_pending": any(item.get("status") == "pending" for item in attempts)}},
        )
        if not saved.modified_count:
            raise HTTPException(409, "De eerdere betaling is verwerkt maar vereist controle.")
    except Exception as error:
        await _deps.db.rent_checkouts.update_one(
            {"id": link["id"], "status": "previous_processing"},
            {"$set": {"status": "review", "review_reason": "superseded_payment_unconfirmed"}},
        )
        log.exception("Eerdere Uni5Pay-betaling vereist controle: checkout %s", link["id"])
        raise HTTPException(502, "Een eerdere betaling is ontvangen, maar vereist controle. Betaal niet opnieuw.") from error
    try:
        await _deps.broadcast_company_event(
            link["company_id"], {"type": "change", "path": "/api/payments", "method": "POST"},
        )
    except Exception:
        log.exception("Live-update eerdere huurbetaling mislukt: checkout %s", link["id"])
    return await _deps.db.rent_checkouts.find_one({"id": link["id"]}, {"_id": 0})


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


def _online_booking_scope(link: dict) -> dict:
    return {
        "id": link["id"], "company_id": link["company_id"], "tenant_id": link["tenant_id"],
        "attempt_id": link.get("attempt_id"), "provider_id": link.get("provider_id"),
        "method": link["method"], "currency": link["currency"], "amount_cents": link["amount_cents"],
        "kind": link.get("kind"), "invoice_ids": link.get("invoice_ids"),
        "selected_invoice_ids": link.get("selected_invoice_ids"),
        "superseded_attempts": link.get("superseded_attempts"),
        "superseded_pending": link.get("superseded_pending"),
        "online_booking_run_id": link.get("online_booking_run_id"),
        "review_reason": "online_booking_processing", "status": {"$in": ["processing", "review"]},
    }


async def _finish_online_booking(link: dict) -> bool:
    from direct_rent_attempts import matches_completed_invoice_receipt

    completion = link.get("online_booking_completion")
    run_id = link.get("online_booking_run_id")
    if (link.get("kind") in {"termijnen", "restschuld"} or not isinstance(completion, dict)
            or not isinstance(run_id, str) or not run_id
            or not isinstance(completion.get("payment_id"), str) or not completion["payment_id"]
            or not isinstance(completion.get("receipt_number"), str) or not completion["receipt_number"]
            or not isinstance(completion.get("paid_at"), datetime)):
        raise RuntimeError("Het afrondpunt van de huurbetaling is ongeldig.")
    reference = {
        "uni5pay_link": "uni5pay_transaction_id", "mope": "mope_payment_request_id",
        "creditcard": "stripe_payment_intent_id", "ideal": "stripe_payment_intent_id",
    }.get(link.get("method"))
    if not reference or not isinstance(link.get("provider_id"), str) or not link["provider_id"]:
        raise RuntimeError("De providergegevens van het afrondpunt zijn ongeldig.")
    query = {**_online_booking_scope(link), "online_booking_completion": completion}

    async def finalize(session):
        current = await _deps.db.rent_checkouts.find_one(query, {"_id": 0}, session=session)
        if not current:
            return False
        receipts = await _deps.db.payments.find({
            "id": completion["payment_id"],
            "company_id": link["company_id"], "tenant_id": link["tenant_id"],
        }, session=session).limit(2).to_list(2)
        if (len(receipts) != 1
                or receipts[0].get("receipt_number") != completion["receipt_number"]
                or receipts[0].get(reference) != link["provider_id"]
                or "credit_application_claim" in receipts[0]
                or "rent_checkout_finalized_at" in receipts[0]
                or not matches_completed_invoice_receipt(
                    receipts[0], attempt_id=link.get("attempt_id") or link["id"],
                    invoice_ids=link.get("selected_invoice_ids") or link.get("invoice_ids"),
                    amount=link["amount_cents"], currency=link["currency"], method=link["method"],
                )):
            raise RuntimeError("De afgeronde huurbetaling komt niet overeen of wordt gewijzigd.")
        receipt = receipts[0]
        locked = await _deps.db.payments.update_one(
            {"_id": receipt["_id"], "credit_application_claim": {"$exists": False},
             "rent_checkout_finalized_at": {"$exists": False}},
            {"$set": {"rent_checkout_finalized_at": completion["paid_at"]}}, session=session,
        )
        if not locked.matched_count:
            raise RuntimeError("De afgeronde huurbetaling wordt gewijzigd.")
        await _release_attempt_reservations(
            link, link.get("attempt_id") or link["id"], link.get("superseded_attempts", []),
            link["currency"], session=session,
        )
        saved = await _deps.db.rent_checkouts.update_one(
            query, {"$set": {
                "status": "paid", "payment_id": completion["payment_id"],
                "receipt_number": completion["receipt_number"], "paid_at": completion["paid_at"],
                "live_update_sent": False,
            }, "$unset": {"review_reason": "", "online_booking_run_id": "", "online_booking_completion": ""}},
            session=session,
        )
        if not saved.matched_count:
            raise RuntimeError("De checkoutstatus is tijdens het afronden gewijzigd.")
        return True

    async with await _deps.db.client.start_session() as session:
        return await session.with_transaction(finalize, write_concern=_CASH_INVOICE_WRITE_CONCERN)


async def _mark_provider_mismatch(link: dict):
    await _deps.db.rent_checkouts.update_one(
        {"id": link["id"], "status": "pending", "attempt_id": link.get("attempt_id")},
        {"$set": {"status": "review"}},
    )
    log.error("Betaalgegevens komen niet overeen; controle vereist: checkout %s", link["id"])


async def _sync(link: dict, *, force: bool = False, allow_unavailable: bool = False):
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
    except uni5pay.provider.ProviderUnavailable:
        if (not allow_unavailable or link.get("method") != "uni5pay_link"
                or link.get("kind") in {"restschuld", "termijnen"}):
            raise
        log.warning("Uni5Pay-status tijdelijk niet beschikbaar: checkout %s", link["id"], exc_info=True)
        return await _deps.db.rent_checkouts.find_one(
            {"id": link["id"], "company_id": link["company_id"], "tenant_id": link["tenant_id"]}, {"_id": 0},
        )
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
    if link["method"] == "uni5pay_link" and tx["status"] in {"cancelled", "canceled", "expired", "failed"}:
        await _deps.db.rent_checkouts.update_one(
            {"id": link["id"], "status": "pending", "attempt_id": link.get("attempt_id")},
            {"$set": {"status": "review", "review_reason": "uni5pay_finality_unconfirmed"}},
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
                {"$set": {"status": "failed", "failure_confirmed": True}},
            )
            if not saved.matched_count:
                raise HTTPException(409, "De checkoutstatus is tijdens het vrijgeven gewijzigd; controleer de betaling.")
        except Exception:
            await _deps.db.rent_checkouts.update_one(
                {"id": link["id"], "status": "processing", "attempt_id": link.get("attempt_id")},
                {"$set": {"status": "review"}},
            )
            raise
        return {**link, "status": "failed", "failure_confirmed": True}
    if tx["status"] != "paid":
        return await _deps.db.rent_checkouts.find_one({"id": link["id"]}, {"_id": 0})
    ordinary_booking = link.get("kind") not in {"termijnen", "restschuld"}
    recoverable_booking = ordinary_booking and await transactions_available(_deps.db)
    booking_run_id = str(uuid.uuid4()) if ordinary_booking else None
    booking_scope = _online_booking_scope({**link, "online_booking_run_id": booking_run_id})
    claim_query = {"id": link["id"], "status": "pending", "attempt_id": link.get("attempt_id")}
    if ordinary_booking:
        claim_query.update({key: value for key, value in booking_scope.items()
                            if key not in {"status", "online_booking_run_id", "review_reason"}})
        claim_query["online_booking_completion"] = {"$exists": False}
    claim = await _deps.db.rent_checkouts.update_one(
        claim_query,
        {"$set": {"status": "processing", "attempted_at": _now(), **(
            {"online_booking_run_id": booking_run_id, "review_reason": "online_booking_processing"}
            if ordinary_booking else {}
        )}},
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
        if ordinary_booking:
            completion = {"payment_id": payment["id"], "receipt_number": payment["receipt_number"],
                          "paid_at": _now()}
            resumed = await _deps.db.rent_checkouts.with_options(
                write_concern=_CASH_INVOICE_WRITE_CONCERN,
            ).update_one(
                {**booking_scope, "online_booking_completion": {"$exists": False}},
                {"$set": {"status": "processing", "attempted_at": _now(), **(
                    {"online_booking_completion": completion} if recoverable_booking else {}
                )}},
            )
            if not resumed.matched_count:
                raise HTTPException(409, "De checkoutstatus is tijdens de verwerking gewijzigd.")
            if recoverable_booking:
                booked = {**link, "online_booking_run_id": booking_run_id,
                          "online_booking_completion": completion}
                if await _finish_online_booking(booked):
                    completed = {**link, "status": "paid", **completion, "live_update_sent": False}
                    await _publish_paid(completed)
                    return completed
                current = await _deps.db.rent_checkouts.find_one({
                    "id": link["id"], "company_id": link["company_id"], "tenant_id": link["tenant_id"],
                    "attempt_id": link.get("attempt_id"), "status": "paid", "payment_id": payment["id"],
                }, {"_id": 0})
                if current:
                    return current
                raise HTTPException(409, "De checkoutstatus is tijdens het afronden gewijzigd.")
        await _release_invoices(link)
        result = {"status": "paid", "payment_id": payment["id"], "receipt_number": payment["receipt_number"],
                  "paid_at": _now(), "live_update_sent": False}
        if link.get("kind") == "termijnen":
            result["receipt_numbers"] = payment["receipt_numbers"]
        save_query = (booking_scope if ordinary_booking else
                      {"id": link["id"], "status": "processing", "attempt_id": link.get("attempt_id")})
        saved = await _deps.db.rent_checkouts.update_one(
            save_query, {"$set": result, "$unset": {"review_reason": "", "online_booking_run_id": ""}},
        )
        if not saved.modified_count:
            raise HTTPException(409, "De checkoutstatus is tijdens de verwerking gewijzigd.")
    except Exception:
        if ordinary_booking:
            await _deps.db.rent_checkouts.update_one(
                {**booking_scope, "online_booking_completion": {"$exists": False}},
                {"$set": {"status": "review", "review_reason": "online_booking_unconfirmed"},
                 "$unset": {"online_booking_run_id": ""}},
            )
            await _deps.db.rent_checkouts.update_one(
                {**booking_scope, "online_booking_completion": {"$exists": True}},
                {"$set": {"status": "review"}},
            )
        else:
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
    tenant = await _deps.db.tenants.find_one(
        {"id": link["tenant_id"], "company_id": link["company_id"]},
        {"_id": 0, "name": 1, "apartment_id": 1, "archived_apartment_id": 1, "archived_apartment_number": 1},
    ) or {}
    debt = link.get("kind") == "restschuld"
    installments = link.get("kind") == "termijnen"
    rows = (await _available_invoices(link)
            if link["status"] == "open" and not debt and not installments else link["invoice_snapshot"])
    if link["status"] == "open" and not debt and not installments:
        _check_currency(rows, link["currency"])
    installment_rows = link.get("installment_snapshot") or []
    if installments and link["status"] == "open":
        from .installment_checkout import current_installments
        installment_rows, _ = await current_installments(link)
    apartment_ids = []
    apartment_label = "Appartement"
    archived_number = tenant.get("archived_apartment_number") if debt else None
    if debt:
        if not archived_number and tenant.get("archived_apartment_id"):
            apartment_ids = [tenant["archived_apartment_id"]]
        apartment_label = "Voormalig appartement"
    elif not installments:
        invoice_ids = list(dict.fromkeys(row["id"] for row in rows if row.get("id")))
        if invoice_ids:
            invoice_apartments = await _deps.db.invoices.find(
                {"id": {"$in": invoice_ids}, "company_id": link["company_id"], "tenant_id": link["tenant_id"]},
                {"_id": 0, "id": 1, "apartment_id": 1},
            ).to_list(len(invoice_ids))
            if len(invoice_apartments) == len(invoice_ids) and all(row.get("apartment_id") for row in invoice_apartments):
                apartment_ids = list(dict.fromkeys(row["apartment_id"] for row in invoice_apartments))
    if not debt and not apartment_ids and tenant.get("apartment_id"):
        apartment_ids = [tenant["apartment_id"]]
        apartment_label = "Huidig appartement"
    apartments = []
    if archived_number:
        apartments = [str(archived_number)]
    elif apartment_ids:
        apartment_docs = await _deps.db.apartments.find(
            {"id": {"$in": apartment_ids}, "company_id": link["company_id"]},
            {"_id": 0, "id": 1, "number": 1},
        ).to_list(len(apartment_ids))
        if len(apartment_docs) == len(apartment_ids):
            apartments = [str(row["number"]) for row in apartment_docs if row.get("number")]
    if apartment_label == "Appartement" and len(apartments) > 1:
        apartment_label = "Appartementen"
    result = {
        "status": link["status"], "company_name": company.get("name") or "Uw verhuurder",
        "tenant_name": tenant.get("name"), "apartment_numbers": apartments, "apartment_label": apartment_label,
        "logo_url": company.get("logo_url"), "currency": link["currency"],
        "amount": float(Decimal(link["amount_cents"]) / 100),
        "expires_at": None if link.get("permanent_link") else link["expires_at"], "receipt_number": link.get("receipt_number"),
        "receipt_numbers": link.get("receipt_numbers") or [],
        "paid_at": link.get("paid_at"),
        "invoices": _invoice_summary(rows),
        "installments": [{key: row.get(key) for key in ("sequence", "due_date", "amount")}
                         for row in installment_rows] if installments else [],
        "kind": link.get("kind") or "huur",
        "methods": await _methods(link["company_id"], link["currency"]) if link["status"] == "open" else [],
        "can_continue": bool(link["status"] == "paid" and link.get("remaining_invoice_ids")),
        "can_retry": bool(link["status"] == "failed" and link.get("permanent_link")
                          and link.get("failure_confirmed") and not debt and not installments),
        "previous_payments": [{key: item.get(key) for key in ("amount_cents", "receipt_number", "paid_at", "currency")}
                              for item in link.get("completed_payments", [])],
        "has_previous_uni5pay": bool(link.get("superseded_attempts")),
        "previous_uni5pay_pending": any(
            item.get("status") == "pending" for item in link.get("superseded_attempts", [])
        ),
        "previous_external_payment": bool(
            link["status"] == "open" and not debt and not installments
            and await _foreign_reservations(link, [row["id"] for row in rows if row["remaining_amount"] > 0])
        ),
    }
    if link.get("permanent_link") and not debt and not installments:
        result["currency_options"] = await _currency_options(link)
        result["can_select_currency"] = bool(
            link["status"] == "open"
            or (link["status"] == "paid" and link.get("live_update_sent"))
            or (link["status"] == "failed" and link.get("failure_confirmed"))
        )
    if link["status"] == "paid":
        if not debt and not installments:
            try:
                result["can_continue"] = bool(_total(await _available_invoices(link)))
            except HTTPException:
                log.warning("Overige facturen niet beschikbaar voor checkout %s", link["id"], exc_info=True)
                result["can_continue"] = False
                result["remaining_invoices_unavailable"] = True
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
    link_hidden_reason = None
    if ((link["status"] == "pending" or _replaceable_uni5pay_review(link))
            and link.get("method") == "uni5pay_link" and not debt and not installments):
        invoice_ids = link.get("selected_invoice_ids") or link.get("invoice_ids") or []
        try:
            if not invoice_ids:
                raise HTTPException(400, "De facturen van dit betaalverzoek ontbreken.")
            current_rows = await _invoices(invoice_ids, link["company_id"], link["tenant_id"])
            _check_currency(current_rows, link["currency"])
        except HTTPException as error:
            log.warning("Actuele factuurstand van checkout %s niet beschikbaar: %s", link["id"], error.detail)
            link_hidden_reason = "invoice_unavailable"
        else:
            current_cents = _total(current_rows)
            result["current_invoices"] = _invoice_summary(current_rows)
            result["current_invoice_amount"] = float(Decimal(current_cents) / 100)
            if current_cents < link["amount_cents"]:
                link_hidden_reason = "lower_balance"
            elif current_cents > link["amount_cents"]:
                link_hidden_reason = "balance_changed"
        if link_hidden_reason:
            result["payment_link_hidden_reason"] = link_hidden_reason
        if link_hidden_reason != "invoice_unavailable":
            can_start_new = current_cents > 0
            if not can_start_new:
                try:
                    all_rows = await _available_invoices(link)
                    _check_currency(all_rows, link["currency"])
                    can_start_new = _total(all_rows) > 0
                except HTTPException as error:
                    log.warning("Overige facturen van checkout %s niet beschikbaar: %s", link["id"], error.detail)
            if not can_start_new:
                can_start_new = any(option.get("available") and option.get("amount", 0) > 0
                                    for option in result.get("currency_options", []))
            result["can_start_new_payment"] = can_start_new and (
                bool(link.get("provider_id")) or _replaceable_uni5pay_review(link)
            )
    if link["status"] == "pending" and link.get("payment"):
        result["payment"] = (
            {key: value for key, value in link["payment"].items() if key not in {"url", "redirect_url"}}
            if link_hidden_reason else link["payment"]
        )
    return result


async def _legacy_target(source: dict, *, force: bool = False, allow_unavailable: bool = False) -> dict:
    scope = {"company_id": source["company_id"], "tenant_id": source["tenant_id"]}
    visited = {source["id"]}
    target_id = source.get("transfer_target")
    while target_id and target_id not in visited and len(visited) <= 60:
        visited.add(target_id)
        target = await _deps.db.rent_checkouts.find_one({**scope, "id": target_id}, {"_id": 0})
        if not target:
            break
        if target["status"] in {"transferred", "legacy_processing"}:
            target_id = target.get("transfer_target")
            continue
        if target.get("superseded_pending") and target["status"] in {"open", "pending", "paid", "failed"}:
            check = True
            if not force:
                claimed = await _deps.db.rent_checkouts.update_one(
                    {**scope, "id": target["id"], "status": target["status"],
                     "$or": [{"superseded_checked": {"$exists": False}},
                             {"superseded_checked": {"$lte": time.time() - 4}}]},
                    {"$set": {"superseded_checked": time.time()}},
                )
                check = bool(claimed.matched_count)
            if check:
                target = await _sync_superseded(target, allow_unavailable=allow_unavailable)
        return await _sync(target, force=force, allow_unavailable=allow_unavailable)
    log.error("Ongeldige overdracht van huur-betaallink: checkout %s", source["id"])
    raise HTTPException(409, "Deze betaallink vereist controle. Neem contact op met uw verhuurder.")


@asynccontextmanager
async def _legacy_claim(source: dict):
    operation = str(uuid.uuid4())
    query = {"id": source["id"], "company_id": source["company_id"], "tenant_id": source["tenant_id"],
             "status": "transferred", "token_hash": source["token_hash"],
             "transfer_target": source.get("transfer_target"), "revoked_at": None, "expires_at": {"$gt": _now()}}
    result = await _deps.db.rent_checkouts.update_one(
        query, {"$set": {"status": "legacy_processing", "legacy_operation": operation, "attempted_at": _now()}},
    )
    if not result.modified_count:
        raise HTTPException(409, "Deze betaallink is gewijzigd of wordt verwerkt. Controleer de status opnieuw.")
    try:
        yield operation
    finally:
        restored = await _deps.db.rent_checkouts.update_one(
            {"id": source["id"], "company_id": source["company_id"], "status": "legacy_processing",
             "legacy_operation": operation},
            {"$set": {"status": "transferred"}, "$unset": {"legacy_operation": ""}},
        )
        if not restored.modified_count:
            raise HTTPException(502, "De status van deze betaallink vereist controle. Betaal niet opnieuw.")


async def _legacy_summary(source: dict, target: dict | None = None):
    target = target or await _legacy_target(source, allow_unavailable=True)
    scope_ids = source.get("invoice_ids") or []
    scoped = {**source, "status": "open", "permanent_link": False,
              "_legacy_scope_invoice_ids": scope_ids, "superseded_pending": False,
              "superseded_attempts": [], "completed_payments": []}
    candidates = []
    if (target.get("legacy_initiator") == source["id"] and target.get("attempt_id")
            and target["status"] in {"pending", "paid"}):
        candidates.append(target["attempt_id"])
    candidates.extend(item.get("attempt_id") for item in reversed(target.get("completed_payments") or [])
                      if item.get("legacy_initiator") == source["id"]
                      or item.get("source_checkout_id") == source["id"])
    candidates.extend(item.get("attempt_id") for item in reversed(target.get("superseded_attempts") or [])
                      if item.get("source_checkout_id") == source["id"])
    candidates.extend(reversed(source.get("legacy_attempt_ids") or []))
    candidates.extend([source.get("legacy_last_attempt_id"), source.get("attempt_id") or source["id"]])
    dismissed = set(source.get("legacy_dismissed_attempt_ids") or [])
    dismissed.add(source.get("legacy_dismissed_attempt_id"))
    for last_id in dict.fromkeys(candidate for candidate in candidates if candidate and candidate not in dismissed):
        payment = await _deps.db.payments.find_one({
            "company_id": source["company_id"], "tenant_id": source["tenant_id"],
            "rent_checkout_id": last_id, "status": "approved",
        }, {"_id": 0})
        paid_ids = (payment or {}).get("invoice_ids") or []
        if not (payment and paid_ids and set(paid_ids).issubset(set(scope_ids))
                and payment.get("currency") == source["currency"]):
            continue
        if payment.get("duplicate_receipt_state") == "review":
            result = await _summary(scoped)
            result.update({"status": "review", "methods": []})
            return result
        rows = await _invoices(paid_ids, source["company_id"], source["tenant_id"])
        scoped.update({
            "status": "paid", "attempt_id": last_id, "payment_id": payment["id"],
            "receipt_number": payment.get("receipt_number"), "paid_at": payment.get("paid_at"),
            "amount_cents": mope._amount_to_cents(payment["amount"]),
            "invoice_snapshot": _invoice_summary(rows), "method": payment.get("method"),
        })
        result = await _summary(scoped)
        result["legacy_receipt_attempt_id"] = last_id
        return result
    result = await _summary(scoped)
    if target["status"] == "review":
        if _legacy_replaceable_uni5pay_review(source, target) and result["status"] != "settled":
            result["can_start_new_payment"] = True
        result.update({"status": "review", "methods": []})
        return result
    if result["status"] == "settled":
        return result
    if source["status"] == "legacy_processing" or target["status"] not in {"open", "paid", "failed", "pending"}:
        result.update({"status": "processing", "methods": []})
        return result
    if target["status"] == "failed" and not target.get("failure_confirmed"):
        result.update({"status": "review", "methods": []})
        return result
    selected = target.get("selected_invoice_ids") or []
    if target["status"] == "pending":
        if (target.get("legacy_initiator") != source["id"] or not selected
                or not set(selected).issubset(set(scope_ids)) or target.get("currency") != source["currency"]):
            result.update({"status": "processing", "methods": [], "legacy_other_payment": True})
            return result
        pending = {**scoped, **{key: target.get(key) for key in (
            "attempt_id", "provider_id", "method", "amount_cents", "invoice_snapshot", "payment",
            "selected_invoice_ids",
        )}, "status": "pending"}
        pending["invoice_snapshot"] = [
            row for row in pending.get("invoice_snapshot") or [] if row.get("id") in scope_ids
        ]
        return await _summary(pending)
    previous_pending = any(
        item.get("status") == "pending" and (item.get("currency") or target["currency"]) == source["currency"]
        and bool(set(item.get("selected_invoice_ids") or []) & set(scope_ids))
        for item in target.get("superseded_attempts", [])
    )
    result["has_previous_uni5pay"] = previous_pending
    result["previous_uni5pay_pending"] = previous_pending
    return result


def _legacy_replaceable_uni5pay_review(source: dict, target: dict) -> bool:
    selected = target.get("selected_invoice_ids")
    scope_ids = source.get("invoice_ids")
    return (bool(_replaceable_uni5pay_review(target))
            and target.get("legacy_initiator") == source["id"]
            and target.get("currency") == source.get("currency")
            and isinstance(selected, list) and bool(selected)
            and isinstance(scope_ids, list)
            and all(isinstance(item, str) and item for item in selected + scope_ids)
            and set(selected).issubset(set(scope_ids)))


async def _legacy_prepare_target(source: dict, target: dict) -> dict:
    scope = {"company_id": source["company_id"], "tenant_id": source["tenant_id"]}
    if target["status"] == "paid" and target.get("live_update_sent"):
        completed = {key: target.get(key) for key in (
            "attempt_id", "provider_id", "method", "amount_cents", "currency", "selected_invoice_ids",
            "invoice_snapshot", "payment_id", "receipt_number", "paid_at", "legacy_initiator",
        )}
        result = await _deps.db.rent_checkouts.update_one(
            {**scope, "id": target["id"], "status": "paid", "attempt_id": target.get("attempt_id"),
             "payment_id": target.get("payment_id"), "currency": target["currency"], "live_update_sent": True},
            {"$set": {"status": "open"}, "$push": {"completed_payments": completed},
             "$unset": {key: "" for key in ("provider_id", "payment", "payment_id", "receipt_number", "paid_at",
                                             "selected_invoice_ids", "remaining_invoice_ids", "live_update_sent",
                                             "last_checked", "legacy_initiator")}},
        )
        if not result.modified_count:
            raise HTTPException(409, "De betaalstatus is gewijzigd. Controleer de betaallink opnieuw.")
        target = await _deps.db.rent_checkouts.find_one({**scope, "id": target["id"]}, {"_id": 0})
    if target["status"] == "failed" and target.get("failure_confirmed"):
        result = await _deps.db.rent_checkouts.update_one(
            {**scope, "id": target["id"], "status": "failed", "attempt_id": target.get("attempt_id"),
             "currency": target["currency"], "failure_confirmed": True},
            {"$set": {"status": "open"}, "$unset": {key: "" for key in (
                "failure_confirmed", "provider_id", "payment", "selected_invoice_ids",
                "remaining_invoice_ids", "last_checked", "legacy_initiator",
            )}},
        )
        if not result.modified_count:
            raise HTTPException(409, "De betaalstatus is gewijzigd. Controleer de betaallink opnieuw.")
        target = await _deps.db.rent_checkouts.find_one({**scope, "id": target["id"]}, {"_id": 0})
    if target["status"] != "open" or target["currency"] == source["currency"]:
        return target
    rows = await _invoices(source["invoice_ids"], source["company_id"], source["tenant_id"])
    _check_currency(rows, source["currency"])
    if not _total(rows):
        return target
    if any(item.get("status") == "pending" and not item.get("reservation_id")
           for item in target.get("superseded_attempts", [])):
        raise HTTPException(409, "Een eerder betaalverzoek mist een reservering en vereist controle.")
    attempts = [{**item, "currency": item.get("currency") or target["currency"],
                 "selected_invoice_ids": item.get("selected_invoice_ids") or target.get("invoice_ids") or []}
                for item in target.get("superseded_attempts", [])]
    completed = [{**item, "currency": item.get("currency") or target["currency"]}
                 for item in target.get("completed_payments", [])]
    result = await _deps.db.rent_checkouts.update_one(
        {**scope, "id": target["id"], "status": "open", "currency": target["currency"],
         "attempt_id": target.get("attempt_id"), "superseded_attempts": target.get("superseded_attempts"),
         "completed_payments": target.get("completed_payments")},
        {"$set": {"currency": source["currency"], "invoice_ids": source["invoice_ids"],
                  "amount_cents": _total(rows), "invoice_snapshot": _invoice_summary(rows),
                  "superseded_attempts": attempts, "completed_payments": completed},
         "$unset": {key: "" for key in ("provider_id", "payment", "selected_invoice_ids",
                                         "remaining_invoice_ids", "last_checked", "legacy_initiator")}},
    )
    if not result.modified_count:
        raise HTTPException(409, "De betaalstatus is gewijzigd. Controleer de betaallink opnieuw.")
    return await _deps.db.rent_checkouts.find_one({**scope, "id": target["id"]}, {"_id": 0})


async def _legacy_start_payment(token: str, source: dict, body: StartIn):
    async with _legacy_claim(source) as operation:
        before = await _invoices(source["invoice_ids"], source["company_id"], source["tenant_id"])
        target = await _legacy_target(source, force=True, allow_unavailable=True)
        after = await _invoices(source["invoice_ids"], source["company_id"], source["tenant_id"])
        if _invoice_summary(before) != _invoice_summary(after):
            return await _legacy_summary(source, target)
        if target["status"] not in {"open", "paid", "failed"}:
            return await _legacy_summary(source, target)
        target = await _legacy_prepare_target(source, target)
        if target["status"] != "open" or target["currency"] != source["currency"]:
            return await _legacy_summary(source, target)
        await _start_payment_for_link(token, body, target, legacy_source={**source, "legacy_operation": operation})
        current = await _legacy_target(source, allow_unavailable=True)
        if current.get("legacy_initiator") == source["id"] and current.get("attempt_id"):
            saved = await _deps.db.rent_checkouts.update_one(
                {"id": source["id"], "company_id": source["company_id"], "status": "legacy_processing",
                 "legacy_operation": operation},
                {"$set": {"legacy_last_attempt_id": current["attempt_id"]}},
            )
            if not saved.matched_count:
                raise HTTPException(502, "De betaalstatus van deze link vereist controle. Betaal niet opnieuw.")
            source = {**source, "legacy_last_attempt_id": current["attempt_id"]}
        return await _legacy_summary(source, current)


@router.get("/public/rent-checkouts/{token}")
async def checkout(token: str, response: Response):
    _private(response)
    link = await _load(token)
    if link["status"] in {"transferred", "legacy_processing"}:
        return await _legacy_summary(link)
    return await _summary(await _sync(link, allow_unavailable=True))


@router.post("/public/rent-checkouts/{token}/new-payment")
async def new_payment(token: str, response: Response):
    _private(response)
    link = await _load(token)
    if link["status"] in {"transferred", "legacy_processing"}:
        async with _legacy_claim(link):
            target = await _legacy_target(link, force=True, allow_unavailable=True)
            selected = target.get("selected_invoice_ids") or []
            if _legacy_replaceable_uni5pay_review(link, target):
                rows = await _invoices(link["invoice_ids"], link["company_id"], link["tenant_id"])
                _check_currency(rows, link["currency"])
                if not _total(rows):
                    raise HTTPException(409, "Deze huurfacturen zijn inmiddels voldaan.")
                await _retire_uni5pay_attempt(target, "review")
                target = await _legacy_target(link, allow_unavailable=True)
            if (target["status"] == "pending" and target.get("method") == "uni5pay_link"
                    and target.get("legacy_initiator") == link["id"] and selected
                    and set(selected).issubset(set(link["invoice_ids"]))
                    and target.get("currency") == link["currency"]):
                await _retire_uni5pay_attempt(target, "pending")
                target = await _legacy_target(link, allow_unavailable=True)
            return await _legacy_summary(link, target)
    link = await _sync(link, force=True, allow_unavailable=True)
    if ((link["status"] != "pending" and not _replaceable_uni5pay_review(link))
            or link.get("method") != "uni5pay_link" or link.get("kind") in {"restschuld", "termijnen"}):
        return await _summary(link)
    ids = link.get("selected_invoice_ids") or link["invoice_ids"]
    rows = await _invoices(ids, link["company_id"], link["tenant_id"])
    _check_currency(rows, link["currency"])
    if not _total(rows):
        rows = await _available_invoices(link)
        _check_currency(rows, link["currency"])
        if not _total(rows) and not any(
            option.get("available") and option.get("amount", 0) > 0
            for option in (await _currency_options(link) if link.get("permanent_link") else [])
        ):
            raise HTTPException(409, "Deze huurfacturen zijn inmiddels voldaan.")
    await _retire_uni5pay_attempt(link, link["status"], require_active_link=True)
    current_link = await _deps.db.rent_checkouts.find_one({"id": link["id"]}, {"_id": 0})
    return await _summary(current_link)


@router.post("/public/rent-checkouts/{token}/payment")
async def start_payment(token: str, body: StartIn, response: Response):
    _private(response)
    link = await _load(token)
    if link["status"] in {"transferred", "legacy_processing"}:
        return await _legacy_start_payment(token, link, body)
    return await _start_payment_for_link(token, body, link)


async def _start_payment_for_link(token: str, body: StartIn, link: dict, *, legacy_source: dict | None = None):
    if link["status"] != "open":
        return await _start_payment_for_link_impl(token, body, link, legacy_source=legacy_source)
    provider = {"mope": "mope", "uni5pay_link": "uni5pay", "creditcard": "stripe", "ideal": "stripe"}.get(body.method)
    invoice_ids = None
    if link.get("kind") not in {"restschuld", "termijnen"}:
        invoice_ids = body.invoice_ids
        if invoice_ids is None:
            invoice_ids = (legacy_source or link).get("invoice_ids")
    async with _online_rent_start_claim(link, provider=provider, invoice_ids=invoice_ids) as claim:
        return await _start_payment_for_link_impl(token, body, link, legacy_source=legacy_source, online_claim=claim)


async def _start_payment_for_link_impl(token: str, body: StartIn, link: dict, *,
                                       legacy_source: dict | None = None, online_claim=None):
    if link["status"] != "open":
        return await _summary(await _sync(link))
    while link.get("superseded_pending"):
        before = sum(item.get("status") == "pending" for item in link.get("superseded_attempts", []))
        link = await _sync_superseded(link, allow_unavailable=True)
        if link["status"] != "open":
            return await _summary(link)
        after = sum(item.get("status") == "pending" for item in link.get("superseded_attempts", []))
        if after < before:
            return await _summary(link)
        break
    if legacy_source:
        link = {**link, "_legacy_scope_invoice_ids": legacy_source["invoice_ids"]}
    if body.method not in {method["id"] for method in await _methods(link["company_id"], link["currency"])}:
        raise HTTPException(400, "Deze betaalmethode is niet beschikbaar.")
    debt = link.get("kind") == "restschuld"
    installments = link.get("kind") == "termijnen"
    if (debt or installments) and body.invoice_ids is not None:
        raise HTTPException(400, "Factuurselectie is niet beschikbaar voor deze betaallink.")
    tenant = await _debt_tenant(link) if debt else None
    all_rows = [] if debt or installments else await _available_invoices(link)
    _check_currency(all_rows, link["currency"])
    selected_ids = body.invoice_ids if body.invoice_ids is not None else [
        row["id"] for row in all_rows if row["remaining_amount"] > 0
    ]
    if not debt and not installments:
        if len(set(selected_ids)) != len(selected_ids) or not set(selected_ids).issubset({row["id"] for row in all_rows}):
            raise HTTPException(400, "Selecteer alleen facturen uit deze betaallink.")
        if body.invoice_ids is not None and any(
            row["id"] in selected_ids and row["remaining_amount"] <= 0 for row in all_rows
        ):
            raise HTTPException(409, "Een geselecteerde factuur staat niet meer open.")
    rows = [row for row in all_rows if row["id"] in selected_ids]
    if rows:
        await recover_cash_invoice_reservations(link["company_id"], link["tenant_id"], selected_ids)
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
    foreign = await _foreign_reservations(link, selected_ids)
    if foreign:
        transferred_any = False
        for reservation in foreign:
            if reservation.startswith(("pos-preparation:", "pos-coordinated:")):
                continue
            transferred = await _transfer_expired_uni5pay(link, reservation)
            if transferred:
                link = transferred
                transferred_any = True
        if transferred_any:
            before = sum(item.get("status") == "pending" for item in link.get("superseded_attempts", []))
            link = await _sync_superseded(link, allow_unavailable=True)
            after = sum(item.get("status") == "pending" for item in link.get("superseded_attempts", []))
            if link["status"] != "open" or after < before:
                return await _summary(link)
    attempt_id = str(uuid.uuid4()) if not debt and not installments else None
    claim_query = {"id": link["id"], "status": "open", "attempt_id": link.get("attempt_id"),
                   "currency": link["currency"], "superseded_attempts": link.get("superseded_attempts"),
                   "superseded_pending": link.get("superseded_pending")}
    if not legacy_source:
        claim_query["revoked_at"] = {"$exists": False}
    claim_update = {"$set": {"status": "creating", "method": body.method, "amount_cents": cents,
                  "attempted_at": _now(), "attempt_id": attempt_id,
                  **({"legacy_initiator": legacy_source["id"]} if legacy_source else {}),
                  **({"invoice_ids": [row["id"] for row in all_rows]} if not debt and not installments else {}),
                  "selected_invoice_ids": selected_ids,
                  "remaining_invoice_ids": [row["id"] for row in all_rows
                                            if row["id"] not in selected_ids and row["remaining_amount"] > 0]}}
    if not legacy_source:
        claim_update["$unset"] = {"legacy_initiator": ""}
    claimed = await _deps.db.rent_checkouts.update_one(claim_query, claim_update)
    if not claimed.modified_count:
        current = await _deps.db.rent_checkouts.find_one({"id": link["id"]}, {"_id": 0})
        if current.get("revoked_at") and not legacy_source:
            raise HTTPException(410, "Deze betaallink is ingetrokken. Neem contact op met uw verhuurder.")
        return await _summary(current)
    if legacy_source:
        try:
            tracked = await _deps.db.rent_checkouts.update_one(
                {"id": legacy_source["id"], "company_id": legacy_source["company_id"],
                 "tenant_id": legacy_source["tenant_id"], "status": "legacy_processing",
                 "legacy_operation": legacy_source["legacy_operation"]},
                {"$addToSet": {"legacy_attempt_ids": attempt_id}},
            )
            if not tracked.matched_count:
                raise HTTPException(409, "De oorspronkelijke betaallink is gewijzigd.")
        except Exception as error:
            await _deps.db.rent_checkouts.update_one(
                {"id": link["id"], "status": "creating", "attempt_id": attempt_id},
                {"$set": {"status": "review", "review_reason": "legacy_attempt_tracking_unconfirmed"}},
            )
            raise HTTPException(502, "De betaalstatus vereist controle. Betaal niet opnieuw.") from error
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
    reserved_rows = []
    pos_invoice_ids = set((online_claim or {}).get("pos_invoice_ids", []))
    for row in rows:
        if row["remaining_amount"] <= 0:
            continue
        if row["id"] in pos_invoice_ids:
            continue
        previous_reservations = [item["reservation_id"] for item in link.get("superseded_attempts", [])
                                 if item.get("status") in {"pending", "review"} and item.get("reservation_id")]
        reserved = await _deps.db.invoices.find_one_and_update(
            {"id": row["id"], "company_id": link["company_id"], "tenant_id": link["tenant_id"],
             "$or": [{"rent_checkout_reservation": {"$exists": False}},
                     {"rent_checkout_reservation": {"$in": [attempt_id, *previous_reservations]}}]},
            {"$set": {"rent_checkout_reservation": attempt_id}},
        )
        if not reserved:
            current_invoice = await _deps.db.invoices.find_one(
                {"id": row["id"], "company_id": link["company_id"], "tenant_id": link["tenant_id"]},
                {"_id": 0, "rent_checkout_reservation": 1},
            )
            current_reservation = (current_invoice or {}).get("rent_checkout_reservation")
            if isinstance(current_reservation, str) and current_reservation.startswith(
                ("pos-preparation:", "pos-coordinated:"),
            ):
                pos_invoice_ids.add(row["id"])
                if online_claim is not None:
                    online_claim["pos_invoice_ids"] = sorted(pos_invoice_ids)
                continue
            await _restore_start_reservations(link, reserved_rows)
            await _deps.db.rent_checkouts.update_one(
                {"id": link["id"], "status": "creating", "attempt_id": attempt_id}, {"$set": {"status": "open"}},
            )
            raise HTTPException(409, "Voor één of meer facturen staat een ander betaalverzoek open. Neem contact op met uw verhuurder en betaal niet opnieuw totdat de betaalstatus is gecontroleerd.")
        reserved_rows.append((row["id"], reserved.get("rent_checkout_reservation")))
    if rows:
        try:
            current_rows = await _invoices(selected_ids, link["company_id"], link["tenant_id"])
            _check_currency(current_rows, link["currency"])
            if _total(current_rows) != cents or _invoice_summary(current_rows) != _invoice_summary(rows):
                raise HTTPException(409, "De facturen zijn gewijzigd. Open de betaallink opnieuw.")
        except Exception:
            await _restore_start_reservations(link, reserved_rows)
            await _deps.db.rent_checkouts.update_one(
                {"id": link["id"], "status": "creating", "attempt_id": attempt_id},
                {"$set": {"status": "open"}},
            )
            raise
    return_url = f"{_origin()}/huur/{token}"
    amount = float(Decimal(cents) / 100)
    cid, tid = link["company_id"], link["tenant_id"]
    if online_claim is not None:
        online_claim["started"] = True
    try:
        if body.method == "mope":
            data = await mope._create_request(cid, tid, amount, link["currency"], "rent_checkout", return_url=return_url)
            provider_id = data["payment_id"]
            payment = {"url": data["url"]}
        elif body.method == "uni5pay_link":
            request_options = {"return_url": return_url}
            if not debt and not installments:
                order_no = uni5pay.provider._merchant_order_no()
                saved_order = await _deps.db.rent_checkouts.with_options(
                    write_concern=_CASH_INVOICE_WRITE_CONCERN,
                ).update_one(
                    {"id": link["id"], "company_id": cid, "tenant_id": tid,
                     "status": "creating", "attempt_id": attempt_id},
                    {"$set": {"provider_order_no": order_no}},
                )
                if not saved_order.matched_count:
                    raise HTTPException(409, "De betaalpoging is gewijzigd.")
                request_options["order_no"] = order_no
            data = await uni5pay._create_request(
                uni5pay.PaymentRequestIn(tenant_id=tid, method="link", amount=amount), cid, tid, **request_options,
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
        if pos_invoice_ids:
            updates["pos_invoice_ids"] = sorted(pos_invoice_ids)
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
        review_update = {"status": "review"}
        if body.method == "uni5pay_link" and not debt and not installments:
            review_update["review_reason"] = "provider_start_unconfirmed"
        await _deps.db.rent_checkouts.update_one(
            {"id": link["id"], "status": "creating", "attempt_id": attempt_id},
            {"$set": review_update},
        )
        log.exception("Aanmaken huurbetaling niet bevestigd: checkout %s", link["id"])
        if body.method == "uni5pay_link" and not debt and not installments:
            raise HTTPException(
                502, "De start van de betaling is niet bevestigd. De eerdere poging blijft bewaard; "
                     "u kunt een nieuwe betaling voorbereiden. Controleer eerst of u al betaald heeft.",
            )
        raise HTTPException(502, "Het starten van de betaling is niet bevestigd. Start geen tweede betaling en neem contact op met uw verhuurder.")


@router.post("/public/rent-checkouts/{token}/currency")
async def select_currency(token: str, body: CurrencyIn, response: Response):
    _private(response)
    link = await _sync(await _load(token), force=True)
    if not link.get("permanent_link") or link.get("kind") in {"restschuld", "termijnen"}:
        raise HTTPException(409, "Deze betaallink ondersteunt geen andere valuta.")
    if body.currency == link["currency"]:
        return await _summary(link)
    if not (link["status"] == "open"
            or (link["status"] == "paid" and link.get("live_update_sent"))
            or (link["status"] == "failed" and link.get("failure_confirmed"))):
        raise HTTPException(409, "De huidige betaling wordt nog gecontroleerd. Rond deze eerst af of bereid een nieuwe betaling voor.")

    ids = await _open_invoice_ids(link["company_id"], link["tenant_id"], body.currency)
    rows = await _invoices(ids, link["company_id"], link["tenant_id"]) if ids else []
    _check_currency(rows, body.currency)
    cents = _total(rows)
    if not cents:
        raise HTTPException(409, "Er staan geen facturen in deze valuta open.")

    if any(item.get("status") == "pending" and not item.get("reservation_id")
           for item in link.get("superseded_attempts", [])):
        raise HTTPException(409, "Een eerder betaalverzoek mist een reservering en vereist controle.")
    attempts = [{**item, "currency": item.get("currency") or link["currency"],
                 "selected_invoice_ids": item.get("selected_invoice_ids") or link.get("invoice_ids") or []}
                for item in link.get("superseded_attempts", [])]
    completed = [{**item, "currency": item.get("currency") or link["currency"]}
                 for item in link.get("completed_payments", [])]
    if link["status"] == "paid":
        completed.append({key: link.get(key) for key in (
            "attempt_id", "provider_id", "method", "amount_cents", "currency", "selected_invoice_ids",
            "invoice_snapshot", "payment_id", "receipt_number", "paid_at", "legacy_initiator",
        )})
    result = await _deps.db.rent_checkouts.update_one(
        {"id": link["id"], "company_id": link["company_id"], "tenant_id": link["tenant_id"],
         "status": link["status"], "currency": link["currency"], "attempt_id": link.get("attempt_id"),
         "superseded_attempts": link.get("superseded_attempts"), "completed_payments": link.get("completed_payments"),
         "permanent_link": True, "revoked_at": {"$exists": False}},
        {"$set": {"status": "open", "currency": body.currency, "invoice_ids": ids, "amount_cents": cents,
                  "invoice_snapshot": _invoice_summary(rows), "superseded_attempts": attempts,
                  "completed_payments": completed},
         "$unset": {key: "" for key in ("provider_id", "payment", "payment_id", "receipt_number", "paid_at",
                                         "selected_invoice_ids", "remaining_invoice_ids", "live_update_sent",
                                         "last_checked", "failure_confirmed", "method")}},
    )
    if not result.modified_count:
        raise HTTPException(409, "De betaling is gewijzigd. Controleer de status en probeer opnieuw.")
    current = await _deps.db.rent_checkouts.find_one({"id": link["id"], "company_id": link["company_id"]}, {"_id": 0})
    return await _summary(current)


@router.post("/public/rent-checkouts/{token}/continue")
async def continue_checkout(token: str, response: Response):
    _private(response)
    link = await _load(token)
    if link["status"] in {"transferred", "legacy_processing"}:
        async with _legacy_claim(link) as operation:
            target = await _legacy_target(link, force=True)
            summary = await _legacy_summary(link, target)
            receipt_id = summary.get("legacy_receipt_attempt_id")
            if receipt_id:
                saved = await _deps.db.rent_checkouts.update_one(
                    {"id": link["id"], "company_id": link["company_id"], "status": "legacy_processing",
                     "legacy_operation": operation},
                    {"$addToSet": {"legacy_dismissed_attempt_ids": receipt_id}},
                )
                if not saved.matched_count:
                    raise HTTPException(502, "De betaalstatus van deze link vereist controle. Betaal niet opnieuw.")
                link = {**link, "legacy_dismissed_attempt_ids": [
                    *(link.get("legacy_dismissed_attempt_ids") or []), receipt_id,
                ]}
            return await _legacy_summary(link, target)
    link = await _sync(link)
    if (link["status"] == "failed" and link.get("permanent_link") and link.get("failure_confirmed")
            and link.get("kind") not in {"restschuld", "termijnen"}):
        rows = await _available_invoices(link)
        _check_currency(rows, link["currency"])
        if not _total(rows):
            raise HTTPException(409, "Deze huurfacturen zijn inmiddels voldaan.")
        await _deps.db.rent_checkouts.update_one(
            {"id": link["id"], "status": "failed", "attempt_id": link.get("attempt_id"), "currency": link["currency"],
             "permanent_link": True, "failure_confirmed": True, "revoked_at": {"$exists": False}},
            {"$set": {"status": "open", "invoice_ids": [row["id"] for row in rows]},
             "$unset": {key: "" for key in ("failure_confirmed", "provider_id", "payment",
                                             "selected_invoice_ids", "remaining_invoice_ids", "last_checked")}},
        )
        current = await _deps.db.rent_checkouts.find_one({"id": link["id"]}, {"_id": 0})
        return await _summary(await _sync(current))
    if (link["status"] != "paid" or not link.get("live_update_sent")
            or link.get("kind") in {"restschuld", "termijnen"}):
        return await _summary(await _sync(link))
    rows = await _available_invoices(link)
    _check_currency(rows, link["currency"])
    if not _total(rows):
        raise HTTPException(409, "Deze huurfacturen zijn inmiddels voldaan.")
    completed = {key: link.get(key) for key in (
        "attempt_id", "provider_id", "method", "amount_cents", "currency", "selected_invoice_ids",
        "invoice_snapshot", "payment_id", "receipt_number", "paid_at",
    )}
    result = await _deps.db.rent_checkouts.update_one(
        {"id": link["id"], "status": "paid", "attempt_id": link.get("attempt_id"), "currency": link["currency"],
         "payment_id": link.get("payment_id"), "live_update_sent": True},
        {"$set": {"status": "open", "invoice_ids": [row["id"] for row in rows]}, "$push": {"completed_payments": completed},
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

    async def refresh_superseded(link):
        async with semaphore:
            try:
                await _deps.db.rent_checkouts.update_one(
                    {"id": link["id"], "superseded_pending": True},
                    {"$set": {"superseded_checked": time.time()}},
                )
                await _sync_superseded(await _expire_superseded_reservations(link))
            except Exception:
                log.exception("Eerdere huurbetaling statuscontrole mislukt: %s", link["id"])

    async def refresh_review(link):
        async with semaphore:
            try:
                await _deps.db.rent_checkouts.update_one(
                    {"id": link["id"], "status": "review"}, {"$set": {"review_checked": time.time()}},
                )
                if link.get("review_reason") == "online_booking_processing" and link.get("online_booking_completion"):
                    if await _finish_online_booking(link):
                        await _publish_paid(link)
                    return
                await _check_review_providers(link)
            except Exception:
                log.exception("Uni5Pay-controle van huurverzoek op review mislukt: %s", link["id"])

    while True:
        try:
            stale_sms = await _deps.db.rent_checkouts.update_many(
                {"permanent_link": True, "sms_status": "sending",
                 "sms_started_at": {"$lt": _now() - timedelta(minutes=10)}},
                {"$set": {"sms_status": "unconfirmed"}},
            )
            if stale_sms.modified_count:
                log.warning("%s huur-betaallink SMS-verzendingen zijn niet bevestigd", stale_sms.modified_count)
            stale = await _deps.db.rent_checkouts.update_many(
                {                                "status": {"$in": ["creating", "processing", "cash_processing", "retiring",
                                   "previous_processing", "releasing_expired", "transferring", "legacy_processing"]},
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
            older = await _deps.db.rent_checkouts.find({
                "superseded_pending": True, "status": {"$in": ["open", "pending", "paid", "failed"]},
            }, {"_id": 0}).sort("superseded_checked", 1).limit(25).to_list(25)
            await asyncio.gather(*(refresh_superseded(link) for link in older))
            reviews = await _deps.db.rent_checkouts.find({
                "status": "review", "$or": [
                    {"superseded_pending": True},
                    {"method": {"$in": ["uni5pay_link", "mope", "creditcard", "ideal"]},
                     "provider_id": {"$exists": True}},
                ],
            }, {"_id": 0}).sort("review_checked", 1).limit(25).to_list(25)
            await asyncio.gather(*(refresh_review(link) for link in reviews))
        except Exception:
            log.exception("Huur-checkout achtergrondcontrole mislukt")
        await asyncio.sleep(5)
