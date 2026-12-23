"""Coordinate direct online rent payments with other payment operations."""

import logging
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timezone

from fastapi import HTTPException
from pymongo import ReadPreference
from pymongo.errors import PyMongoError
from pymongo.write_concern import WriteConcern

import pos_payment_dispatch
from pos_connector_registry import valid_identifier
from . import _deps

log = logging.getLogger("uvicorn.error")
_DURABLE = WriteConcern(w="majority", j=True, wtimeout=5000)


def _is_linked_pos_review(operation, payment):
    from direct_rent_attempts import _cents

    if not payment or payment.get("status") != "pending_approval" or payment.get("method") != "pin":
        return False
    invoice_ids = payment.get("invoice_ids")
    if not isinstance(invoice_ids, list) or len(invoice_ids) != 1 or not valid_identifier(invoice_ids[0]):
        return False
    company_id, tenant_id, invoice_id = payment.get("company_id"), payment.get("tenant_id"), invoice_ids[0]
    connector_id, transaction_id = operation.get("connector_id"), operation.get("transaction_id")
    if not all(valid_identifier(value) for value in (company_id, tenant_id, connector_id, transaction_id)):
        return False
    expected_id = str(uuid.uuid5(
        uuid.NAMESPACE_URL, f"surirent-pos-review:{company_id}:{connector_id}:{invoice_id}:{transaction_id}",
    ))
    amount = _cents(payment.get("amount"))
    return (
        operation.get("_id") == pos_payment_dispatch._key(company_id, "invoice", invoice_id)
        and operation.get("company_id") == company_id and operation.get("tenant_id") == tenant_id
        and operation.get("obligation_kind") == "invoice" and operation.get("obligation_id") == invoice_id
        and operation.get("mode") == "live" and operation.get("state") == "review"
        and operation.get("terminal_report") == "unverified_terminal_success"
        and operation.get("manual_review_payment_id") == payment.get("id") == expected_id
        and payment.get("pos_terminal_operation_id") == transaction_id
        and payment.get("category") == "huur"
        and payment.get("currency") == operation.get("currency")
        and isinstance(amount, int) and not isinstance(amount, bool) and amount > 0
        and isinstance(operation.get("amount_cents"), int) and not isinstance(operation.get("amount_cents"), bool)
        and amount == operation["amount_cents"]
    )


async def _reject_coordinated_pos_operation(company_id: str, tenant_id: str, invoice_ids=None, *, review_payment=None):
    query = {
        "company_id": company_id, "tenant_id": tenant_id,
        "$or": [
            {"state": {"$in": ["coordinated_not_dispatchable", "authorized_queued"]}},
            {"invoice_reservation": {"$regex": "^pos-coordinated:"}},
        ],
    }
    if invoice_ids is not None:
        query["obligation_id"] = {"$in": invoice_ids}
    if review_payment is None:
        operation = await _deps.db.pos_terminal_operations.with_options(read_preference=ReadPreference.PRIMARY).find_one(
            query, {"_id": 1},
        )
        if operation is not None:
            raise HTTPException(409, "Een POS-factuuropdracht vereist controle. Registreer of betaal niet opnieuw.")
        return
    operations = _deps.db.pos_terminal_operations.with_options(read_preference=ReadPreference.PRIMARY).find(query)
    async for operation in operations:
        if not _is_linked_pos_review(operation, review_payment):
            raise HTTPException(409, "Een POS-factuuropdracht vereist controle. Registreer of betaal niet opnieuw.")


async def _reject_tenant_pos_history(company_id: str, tenant_id: str, invoice_ids=None, *, review_payment=None):
    if invoice_ids is None:
        invoices = _deps.db.invoices.with_options(read_preference=ReadPreference.PRIMARY).find(
            {"company_id": company_id, "tenant_id": tenant_id}, {"_id": 0, "id": 1},
        )
        invoice_ids = [invoice["id"] async for invoice in invoices if valid_identifier(invoice.get("id"))]
        operation_query = {
            "company_id": company_id,
            "$or": [{"tenant_id": tenant_id}, {"obligation_id": {"$in": invoice_ids}}],
        }
    else:
        invoice_ids = [invoice_id for invoice_id in invoice_ids if valid_identifier(invoice_id)]
        if not invoice_ids:
            return
        operation_query = {"company_id": company_id, "obligation_id": {"$in": invoice_ids}}
    operations = _deps.db.pos_terminal_operations.with_options(read_preference=ReadPreference.PRIMARY).find(
        operation_query,
    )
    async for operation in operations:
        if _is_linked_pos_review(operation, review_payment):
            continue
        if not await pos_payment_dispatch.safely_cancelled_invoice_operation(
            _deps.db, operation=operation, company_id=company_id, tenant_id=tenant_id, invoice_ids=invoice_ids,
        ):
            raise HTTPException(409, "Een POS-opdracht vereist controle. Registreer of betaal niet opnieuw.")


async def _unresolved_pos_invoice_ids(company_id: str, tenant_id: str, invoice_ids: list[str]) -> list[str]:
    invoice_ids = [invoice_id for invoice_id in invoice_ids if valid_identifier(invoice_id)]
    if not invoice_ids:
        return []
    operations = _deps.db.pos_terminal_operations.with_options(read_preference=ReadPreference.PRIMARY).find({
        "company_id": company_id, "obligation_kind": "invoice", "obligation_id": {"$in": invoice_ids},
    })
    conflicts = set()
    async for operation in operations:
        if not await pos_payment_dispatch.safely_cancelled_invoice_operation(
            _deps.db, operation=operation, company_id=company_id, tenant_id=tenant_id,
            invoice_ids=invoice_ids,
        ):
            conflicts.add(operation.get("obligation_id"))
    return sorted(conflicts)


async def _archive_online_review(company_id: str, tenant_id: str, *, allow_cash_claim: bool = False):
    scope = {"id": tenant_id, "company_id": company_id, "online_rent_claim_state": "review"}
    if not allow_cash_claim:
        scope["cash_rent_claim_id"] = {"$exists": False}
    else:
        scope["$or"] = [
            {"cash_rent_claim_id": {"$exists": False}},
            {"cash_rent_claim_state": {"$in": ["processing", "review"]},
             "cash_rent_claim_id": {"$exists": True, "$nin": [None, ""]}},
        ]
    previous = await _deps.db.tenants.find_one(
        scope,
        {"_id": 0, "online_rent_claim_id": 1, "online_rent_claim_started_at": 1,
         "online_rent_claim_provider": 1},
    )
    previous_id = (previous or {}).get("online_rent_claim_id")
    if not isinstance(previous_id, str) or not previous_id:
        return None
    try:
        await _deps.db.online_rent_review_history.with_options(write_concern=_DURABLE).update_one(
            {"_id": {"company_id": company_id, "tenant_id": tenant_id, "claim_id": previous_id}},
            {"$setOnInsert": {
                "id": str(uuid.uuid4()), "company_id": company_id, "tenant_id": tenant_id,
                "provider": previous.get("online_rent_claim_provider"),
                "started_at": previous.get("online_rent_claim_started_at"),
                "archived_at": datetime.now(timezone.utc).isoformat(),
            }},
            upsert=True,
        )
    except PyMongoError as error:
        log.exception("Bewaren eerdere online huurpoging mislukt: %s", tenant_id)
        raise HTTPException(503, "De eerdere betaalpoging kon niet worden bewaard. Probeer het later opnieuw.") from error
    return previous_id


@asynccontextmanager
async def _online_rent_start_claim(link, *, provider=None, invoice_ids=None):
    if provider is not None and provider not in ("uni5pay", "mope", "stripe"):
        raise HTTPException(400, "De betaalprovider is ongeldig.")
    tenants = _deps.db.tenants.with_options(write_concern=_DURABLE)
    scope = {"id": link["tenant_id"], "company_id": link["company_id"]}
    claim_id = f"online-rent:{uuid.uuid4()}"
    claim = {"started": False, "pos_invoice_ids": []}

    async def release(*, require_match):
        try:
            result = await tenants.update_one(
                {**scope, "online_rent_claim_id": claim_id},
                {"$unset": {"online_rent_claim_id": "", "online_rent_claim_state": "",
                            "online_rent_claim_started_at": "", "online_rent_claim_provider": ""}},
            )
        except Exception as error:
            log.exception("Vrijgeven online huurreservering mislukt: %s", link["tenant_id"])
            raise HTTPException(502, "De online betaling vereist controle. Betaal niet opnieuw.") from error
        if require_match and not result.matched_count:
            raise HTTPException(502, "De online betaling vereist controle. Betaal niet opnieuw.")

    try:
        fields = {"online_rent_claim_id": claim_id, "online_rent_claim_state": "processing",
                  "online_rent_claim_started_at": datetime.now(timezone.utc).isoformat()}
        if provider is not None:
            fields["online_rent_claim_provider"] = provider
        acquired = await tenants.update_one(
            {**scope, "online_rent_claim_id": {"$exists": False},
             "$or": [{"cash_rent_claim_id": {"$exists": False}},
                     {"cash_rent_claim_state": {"$in": ["processing", "review"]},
                      "cash_rent_claim_id": {"$exists": True, "$nin": [None, ""]}}]},
            {"$set": fields, **({"$unset": {"online_rent_claim_provider": ""}} if provider is None else {})},
        )
        if not acquired.matched_count:
            previous_id = await _archive_online_review(link["company_id"], link["tenant_id"], allow_cash_claim=True)
            if not previous_id:
                raise HTTPException(409, "Een contante of online huurbetaling loopt of vereist controle.")
            acquired = await tenants.update_one(
                {**scope, "online_rent_claim_id": previous_id, "online_rent_claim_state": "review",
                 "$or": [{"cash_rent_claim_id": {"$exists": False}},
                         {"cash_rent_claim_state": {"$in": ["processing", "review"]},
                          "cash_rent_claim_id": {"$exists": True, "$nin": [None, ""]}}]},
                {"$set": fields, **({"$unset": {"online_rent_claim_provider": ""}} if provider is None else {})},
            )
            if not acquired.matched_count:
                raise HTTPException(409, "Een contante of online huurbetaling loopt of vereist controle.")
    except BaseException:
        await release(require_match=False)
        raise
    try:
        if invoice_ids is None:
            await _reject_coordinated_pos_operation(link["company_id"], link["tenant_id"])
            await _reject_tenant_pos_history(link["company_id"], link["tenant_id"])
            reserved = await _deps.db.invoices.with_options(read_preference=ReadPreference.PRIMARY).find_one({
                "company_id": link["company_id"], "tenant_id": link["tenant_id"],
                "rent_checkout_reservation": {"$regex": "^pos-(?:preparation|coordinated):"},
            }, {"_id": 0, "id": 1})
            if reserved is not None:
                raise HTTPException(409, "Een pinbetaling wordt voorbereid of vereist controle. Betaal niet opnieuw.")
        else:
            claim["pos_invoice_ids"] = await _unresolved_pos_invoice_ids(
                link["company_id"], link["tenant_id"], invoice_ids,
            )
            reservation_query = {
                "company_id": link["company_id"], "tenant_id": link["tenant_id"],
                "id": {"$in": invoice_ids},
                "rent_checkout_reservation": {"$regex": "^pos-(?:preparation|coordinated):"},
            }
            reserved = _deps.db.invoices.with_options(read_preference=ReadPreference.PRIMARY).find(
                reservation_query, {"_id": 0, "id": 1},
            )
            async for row in reserved:
                claim["pos_invoice_ids"].append(row["id"])
            claim["pos_invoice_ids"] = sorted(set(claim["pos_invoice_ids"]))
        yield claim
    except BaseException:
        if not claim["started"]:
            await release(require_match=True)
        else:
            try:
                marked = await tenants.update_one(
                    {**scope, "online_rent_claim_id": claim_id},
                    {"$set": {"online_rent_claim_state": "review"}},
                )
                if not marked.matched_count:
                    raise RuntimeError("Online huurreservering ontbreekt")
            except Exception as mark_error:
                log.exception("Markeren online huurreservering mislukt: %s", link["tenant_id"])
                raise HTTPException(502, "De online betaling vereist controle. Betaal niet opnieuw.") from mark_error
        raise
    else:
        await release(require_match=True)


async def _start_direct_provider(company_id, tenant_id, provider, start):
    if provider not in ("uni5pay", "mope", "stripe"):
        raise HTTPException(400, "De betaalprovider is ongeldig.")
    tenant = await _deps.db.tenants.find_one({"id": tenant_id, "company_id": company_id}, {"_id": 1})
    if not tenant:
        raise HTTPException(404, "Huurder niet gevonden.")
    started = False

    def mark_started():
        nonlocal started
        started = True

    try:
        return await start(mark_started)
    except Exception as error:
        if started:
            raise HTTPException(
                502, "Het starten van de betaling is niet bevestigd. De beheerder kan de eerdere poging controleren.",
            ) from error
        raise
