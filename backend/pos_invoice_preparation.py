"""Unwired, non-dispatchable POS invoice preparation.

An invoice lock alone cannot exclude payments that have already started or
historical provider attempts. Never use this preparation to issue a sale until
all payment paths and recovery have been coordinated. Conflict checks are
conservative snapshots, not synchronization with the other payment writers.
"""

import hashlib
import json
import re
import uuid
from datetime import datetime, timezone

from fastapi import HTTPException
from pymongo.errors import DuplicateKeyError
from pymongo.read_concern import ReadConcern

from pos_connector_registry import DURABLE_WRITE_CONCERN, valid_identifier
from pos_invoice_quote import invoice_balance_snapshot
from pos_obligation_guard import ensure_guard, inspect_guard, touch_guard


_TENANT_INVOICE_LIMIT = 100


def _collection(db):
    return db.pos_invoice_preparations.with_options(
        write_concern=DURABLE_WRITE_CONCERN, read_concern=ReadConcern("majority"),
    )


def _key(company_id, request_id):
    value = json.dumps([company_id, request_id], ensure_ascii=True, separators=(",", ":"))
    return hashlib.sha256(value.encode("ascii")).hexdigest()


def _summary(doc):
    return {key: doc[key] for key in (
        "request_id", "invoice_id", "amount_cents", "currency", "state", "created_at",
    )}


async def _inspect_provider_history(db, *, company_id, tenant_id, session):
    scope = {"company_id": company_id, "tenant_id": tenant_id}
    result = {}
    for name, collection in (
        ("uni5pay", db.kiosk_uni5pay_payments),
        ("stripe", db.kiosk_stripe_payments),
        ("mope", db.kiosk_mope_payments),
    ):
        result[name] = await collection.find_one(scope, {"_id": 1}, session=session) is not None
    return result


async def _known_conflicts(db, *, company_id, tenant_id, invoice_id, session, provider_history=None):
    scope = {"company_id": company_id, "tenant_id": tenant_id}
    checkout = await db.rent_checkouts.find_one(
        {**scope, "$or": [
            {"superseded_pending": True},
            {"status": {"$in": ["pending", "creating", "processing", "cash_processing", "review",
                                "retiring", "previous_processing", "releasing_expired",
                                "transferring", "legacy_processing"]}},
        ]}, {"_id": 0, "id": 1}, session=session,
    )
    payment = await db.payments.find_one(
        {**scope, "$or": [
            {"status": {"$in": ["pending_approval", "approving", "allocation_review"]}},
            {"duplicate_receipt_state": "review"},
            {"credit_application_state": {"$in": ["processing", "review"]}},
        ]}, {"_id": 0, "id": 1}, session=session,
    )
    operation = await db.pos_terminal_operations.find_one(
        {"company_id": company_id, "obligation_id": invoice_id},
        {"_id": 0, "transaction_id": 1}, session=session,
    )
    if provider_history is None:
        provider_history = await _inspect_provider_history(
            db, company_id=company_id, tenant_id=tenant_id, session=session,
        )
    return {
        "online_checkout": checkout is not None,
        "unconfirmed_payment": payment is not None,
        "terminal_operation": operation is not None,
        "provider_history": any(provider_history.values()),
    }


async def _reject_known_conflicts(db, *, company_id, tenant_id, invoice_id, session):
    conflicts = await _known_conflicts(
        db, company_id=company_id, tenant_id=tenant_id, invoice_id=invoice_id, session=session,
    )
    if any(conflicts.values()):
        raise HTTPException(409, "Een eerdere betaling loopt of vereist controle. Start geen nieuwe betaling.")


async def _tenant_invoice_scope(db, *, company_id, tenant_id, session):
    rows = await db.invoices.find(
        {"company_id": company_id, "tenant_id": tenant_id},
        {"_id": 0, "company_id": 1, "tenant_id": 1, "id": 1}, session=session,
    ).limit(_TENANT_INVOICE_LIMIT + 1).to_list(_TENANT_INVOICE_LIMIT + 1)
    complete = len(rows) <= _TENANT_INVOICE_LIMIT
    invoice_ids = []
    for row in rows[:_TENANT_INVOICE_LIMIT]:
        if (row.get("company_id") != company_id or row.get("tenant_id") != tenant_id
                or not valid_identifier(row.get("id"))):
            complete = False
        else:
            invoice_ids.append(row["id"])
    if len(set(invoice_ids)) != len(invoice_ids):
        complete = False
    if invoice_ids and complete:
        references = await db.invoices.find(
            {"company_id": company_id, "id": {"$in": invoice_ids}},
            {"_id": 0, "company_id": 1, "tenant_id": 1, "id": 1}, session=session,
        ).limit(len(invoice_ids) + 1).to_list(len(invoice_ids) + 1)
        if (len(references) != len(invoice_ids)
                or any(row.get("company_id") != company_id or row.get("tenant_id") != tenant_id
                       or row.get("id") not in invoice_ids for row in references)):
            complete = False
    return invoice_ids, complete


async def _reject_tenant_coordinated_operation(db, *, company_id, tenant_id, session, exclude_key=None):
    invoice_ids, complete = await _tenant_invoice_scope(
        db, company_id=company_id, tenant_id=tenant_id, session=session,
    )
    if not complete:
        raise HTTPException(409, "De factuurhistorie is onvolledig en vereist controle. Start geen betaling.")
    query = {
        "company_id": company_id,
        "$and": [
            {"$or": [{"tenant_id": tenant_id}, {"obligation_id": {"$in": invoice_ids}}]},
            {"$or": [
                {"invoice_reservation": {"$exists": True}},
                {"cancelled_invoice_reservation": {"$exists": True}},
                {"state": {"$in": ["coordinated_not_dispatchable", "authorized_queued", "cancelled_not_dispatchable"]}},
            ]},
        ],
    }
    if exclude_key is not None:
        query["_id"] = {"$ne": exclude_key}
    operation = await db.pos_terminal_operations.find_one(query, {"_id": 1}, session=session)
    if operation is not None:
        raise HTTPException(409, "Een andere POS-reservering vereist controle. Start geen betaling.")


async def inspect_preparation(db, *, company_id, tenant_id, invoice_id, request_id):
    """Return a consistent diagnostic snapshot, never authorization to release a lock."""
    if not all(valid_identifier(value) for value in (company_id, tenant_id, invoice_id, request_id)):
        raise HTTPException(400, "De factuur- of verzoekreferentie is ongeldig.")
    key = _key(company_id, request_id)

    async def inspect(session):
        doc = await _collection(db).find_one({
            "_id": key, "company_id": company_id, "tenant_id": tenant_id,
            "invoice_id": invoice_id, "request_id": request_id,
        }, session=session)
        if doc is None:
            raise HTTPException(404, "Factuurvoorbereiding niet gevonden.")
        invoice = await db.invoices.find_one(
            {"id": invoice_id, "company_id": company_id, "tenant_id": tenant_id},
            {"_id": 0, "rent_checkout_reservation": 1}, session=session,
        )
        tenant = await db.tenants.find_one(
            {"id": tenant_id, "company_id": company_id},
            {"_id": 0, "cash_rent_claim_id": 1, "online_rent_claim_id": 1}, session=session,
        )
        reservation = doc.get("reservation_id")
        if not valid_identifier(reservation) or not reservation.startswith("pos-preparation:"):
            lock_state = "invalid_preparation"
        elif invoice is None:
            lock_state = "invoice_missing"
        elif "rent_checkout_reservation" not in invoice:
            lock_state = "missing"
        elif invoice["rent_checkout_reservation"] != reservation:
            lock_state = "different"
        else:
            lock_state = "held"
        conflicts = await _known_conflicts(
            db, company_id=company_id, tenant_id=tenant_id, invoice_id=invoice_id, session=session,
        )
        guard_status = await inspect_guard(
            db, company_id=company_id, obligation_id=invoice_id,
            expected_generation=doc.get("guard_generation"), session=session,
        )
        return {
            "request_id": request_id,
            "invoice_id": invoice_id,
            "preparation_state": (doc["state"] if doc.get("state") in {
                "prepared_not_dispatchable", "cancelled_not_dispatchable",
            } else "unexpected"),
            "invoice_lock": lock_state,
            "preparation_guard": guard_status["preparation_guard"],
            "guard": guard_status["guard"],
            "tenant_missing": tenant is None,
            "cash_claim": tenant is not None and "cash_rent_claim_id" in tenant,
            "online_claim": tenant is not None and "online_rent_claim_id" in tenant,
            "known_conflicts": conflicts,
            "release_allowed": False,
            "warning": "Momentopname; geen bewijs dat een terminalopdracht afwezig is en geen toestemming tot vrijgave.",
        }

    async with await db.client.start_session() as session:
        return await session.with_transaction(
            inspect, read_concern=ReadConcern("snapshot"), write_concern=DURABLE_WRITE_CONCERN,
        )


async def _existing(db, doc, *, company_id, tenant_id, invoice_id, request_id, guard_generation, session):
    reservation_id = doc.get("reservation_id")
    if (doc.get("company_id"), doc.get("tenant_id"), doc.get("invoice_id"), doc.get("request_id"),
        doc.get("state")) != (company_id, tenant_id, invoice_id, request_id, "prepared_not_dispatchable"):
        raise HTTPException(409, "Dit verzoek bestaat al met andere gegevens. Controleer de betaling.")
    if not valid_identifier(reservation_id) or not reservation_id.startswith("pos-preparation:"):
        raise HTTPException(409, "De factuurreservering vereist controle. Start geen nieuwe betaling.")
    if doc.get("guard_generation") != guard_generation:
        raise HTTPException(409, "De POS-beveiliging vereist controle. Start geen betaling.")
    invoice = await db.invoices.find_one(
        {"id": invoice_id, "company_id": company_id, "tenant_id": tenant_id,
         "rent_checkout_reservation": reservation_id},
        {"_id": 0, "id": 1}, session=session,
    )
    if not invoice:
        raise HTTPException(409, "De factuurreservering vereist controle. Start geen nieuwe betaling.")
    await _reject_known_conflicts(
        db, company_id=company_id, tenant_id=tenant_id, invoice_id=invoice_id, session=session,
    )
    balance = await invoice_balance_snapshot(
        db, company_id=company_id, tenant_id=tenant_id, invoice_id=invoice_id, session=session,
    )
    amount = doc.get("amount_cents")
    if (isinstance(amount, bool) or not isinstance(amount, int) or amount != balance["amount_cents"]
            or doc.get("currency") != balance["currency"]):
        raise HTTPException(409, "Het factuursaldo is gewijzigd en vereist controle. Start geen betaling.")
    return _summary(doc)


async def prepare_invoice(db, *, company_id, tenant_id, invoice_id, request_id):
    if not all(valid_identifier(value) for value in (company_id, tenant_id, invoice_id, request_id)):
        raise HTTPException(400, "De factuur- of verzoekreferentie is ongeldig.")
    key = _key(company_id, request_id)
    collection = _collection(db)
    guard_generation = await ensure_guard(db, company_id=company_id, obligation_id=invoice_id)
    if guard_generation is None:
        raise HTTPException(409, "De POS-beveiliging vereist controle. Start geen betaling.")

    async def prepare(session):
        await touch_guard(db, company_id=company_id, obligation_id=invoice_id, session=session,
                          expected_generation=guard_generation)
        existing = await collection.find_one({"_id": key}, session=session)
        tenants = await db.tenants.find(
            {"id": tenant_id, "company_id": company_id}, {"_id": 1, "id": 1, "company_id": 1}, session=session,
        ).limit(2).to_list(2)
        if (len(tenants) != 1 or tenants[0].get("company_id") != company_id
                or tenants[0].get("id") != tenant_id):
            raise HTTPException(409, "De huurder is niet eenduidig. Start geen betaling.")
        tenant = await db.tenants.update_one(
            {"_id": tenants[0]["_id"], "cash_rent_claim_id": {"$exists": False},
             "online_rent_claim_id": {"$exists": False}},
            {"$set": {"pos_cash_coordination_nonce": uuid.uuid4().hex}}, session=session,
        )
        if not tenant.matched_count:
            raise HTTPException(409, "Een huurbetaling loopt of vereist controle.")
        await _reject_tenant_coordinated_operation(
            db, company_id=company_id, tenant_id=tenant_id, session=session,
        )
        if existing:
            return await _existing(db, existing, company_id=company_id, tenant_id=tenant_id,
                                   invoice_id=invoice_id, request_id=request_id,
                                   guard_generation=guard_generation, session=session)
        previous = await collection.find_one(
            {"company_id": company_id, "invoice_id": invoice_id}, {"_id": 1}, session=session,
        )
        if previous is not None:
            raise HTTPException(409, "Een eerdere POS-voorbereiding vereist controle. Start geen nieuwe betaling.")
        balance = await invoice_balance_snapshot(
            db, company_id=company_id, tenant_id=tenant_id, invoice_id=invoice_id, session=session,
        )
        await _reject_known_conflicts(
            db, company_id=company_id, tenant_id=tenant_id, invoice_id=invoice_id, session=session,
        )
        reservation_id = f"pos-preparation:{uuid.uuid4()}"
        locked = await db.invoices.update_one(
            {"id": invoice_id, "company_id": company_id, "tenant_id": tenant_id,
             "rent_checkout_reservation": {"$exists": False}},
            {"$set": {"rent_checkout_reservation": reservation_id}}, session=session,
        )
        if not locked.modified_count:
            raise HTTPException(409, "Voor deze factuur loopt al een betaling of controle.")
        doc = {
            "_id": key, "company_id": company_id, "tenant_id": tenant_id, "request_id": request_id,
            "invoice_id": invoice_id, "reservation_id": reservation_id,
            "amount_cents": balance["amount_cents"], "currency": balance["currency"],
            "state": "prepared_not_dispatchable", "created_at": datetime.now(timezone.utc).isoformat(),
            "guard_generation": guard_generation,
        }
        await collection.insert_one(doc, session=session)
        return _summary(doc)

    try:
        async with await db.client.start_session() as session:
            return await session.with_transaction(prepare, write_concern=DURABLE_WRITE_CONCERN)
    except DuplicateKeyError:
        raise HTTPException(409, "De factuurvoorbereiding vereist controle. Start geen betaling.") from None


async def cancel_unissued_preparation(db, *, company_id, tenant_id, invoice_id, request_id, actor_id):
    """Cancel only a guarded, non-dispatchable preparation; callers must authorize the actor."""
    if not all(valid_identifier(value) for value in (company_id, tenant_id, invoice_id, request_id, actor_id)):
        raise HTTPException(400, "De factuur-, verzoek- of gebruikersreferentie is ongeldig.")
    key = _key(company_id, request_id)
    collection = _collection(db)
    scope = {"_id": key, "company_id": company_id, "tenant_id": tenant_id,
             "invoice_id": invoice_id, "request_id": request_id}

    async def cancel(session):
        doc = await collection.find_one(scope, session=session)
        if doc is None:
            raise HTTPException(404, "Factuurvoorbereiding niet gevonden.")
        generation = doc.get("guard_generation")
        reservation = doc.get("reservation_id")
        if (doc.get("state") not in {"prepared_not_dispatchable", "cancelled_not_dispatchable"}
                or not isinstance(generation, str) or not re.fullmatch(r"[a-f0-9]{32}", generation)
                or not valid_identifier(reservation) or not reservation.startswith("pos-preparation:")):
            raise HTTPException(409, "Deze voorbereiding vereist controle en kan niet worden vrijgegeven.")
        await touch_guard(db, company_id=company_id, obligation_id=invoice_id, session=session,
                          expected_generation=generation)
        invoices = await db.invoices.find(
            {"company_id": company_id, "id": invoice_id},
            {"_id": 1, "id": 1, "company_id": 1, "tenant_id": 1, "rent_checkout_reservation": 1},
            session=session,
        ).limit(2).to_list(2)
        tenants = await db.tenants.find(
            {"company_id": company_id, "id": tenant_id},
            {"_id": 1, "id": 1, "company_id": 1}, session=session,
        ).limit(2).to_list(2)
        if (len(invoices) != 1 or len(tenants) != 1
                or invoices[0].get("company_id") != company_id or invoices[0].get("id") != invoice_id
                or invoices[0].get("tenant_id") != tenant_id
                or tenants[0].get("company_id") != company_id or tenants[0].get("id") != tenant_id):
            raise HTTPException(409, "De factuur of huurder is niet eenduidig en vereist controle.")
        if doc["state"] == "cancelled_not_dispatchable":
            if (not isinstance(doc.get("cancelled_at"), str) or not valid_identifier(doc.get("cancelled_by"))
                    or invoices[0].get("rent_checkout_reservation") == reservation):
                raise HTTPException(409, "De annulering vereist controle.")
            return {"request_id": request_id, "invoice_id": invoice_id, "state": doc["state"],
                    "cancelled_at": doc["cancelled_at"]}
        tenant = await db.tenants.update_one(
            {"_id": tenants[0]["_id"], "cash_rent_claim_id": {"$exists": False},
             "online_rent_claim_id": {"$exists": False}},
            {"$set": {"pos_cash_coordination_nonce": uuid.uuid4().hex}}, session=session,
        )
        if not tenant.matched_count:
            raise HTTPException(409, "Een huurbetaling loopt of vereist controle.")
        await _reject_tenant_coordinated_operation(
            db, company_id=company_id, tenant_id=tenant_id, session=session,
        )
        await _reject_known_conflicts(
            db, company_id=company_id, tenant_id=tenant_id, invoice_id=invoice_id, session=session,
        )
        balance = await invoice_balance_snapshot(
            db, company_id=company_id, tenant_id=tenant_id, invoice_id=invoice_id, session=session,
        )
        amount = doc.get("amount_cents")
        if (isinstance(amount, bool) or not isinstance(amount, int) or amount != balance["amount_cents"]
                or doc.get("currency") != balance["currency"]):
            raise HTTPException(409, "Het factuursaldo is gewijzigd en vereist controle.")
        released = await db.invoices.update_one(
            {"_id": invoices[0]["_id"], "rent_checkout_reservation": reservation},
            {"$unset": {"rent_checkout_reservation": ""}}, session=session,
        )
        if not released.matched_count:
            raise HTTPException(409, "De factuurreservering vereist controle en is niet vrijgegeven.")
        cancelled_at = datetime.now(timezone.utc).isoformat()
        updated = await collection.update_one(
            {**scope, "state": "prepared_not_dispatchable", "guard_generation": generation,
             "reservation_id": reservation},
            {"$set": {"state": "cancelled_not_dispatchable", "cancelled_at": cancelled_at,
                      "cancelled_by": actor_id}}, session=session,
        )
        if not updated.matched_count:
            raise HTTPException(409, "De voorbereiding is gewijzigd en vereist controle.")
        return {"request_id": request_id, "invoice_id": invoice_id,
                "state": "cancelled_not_dispatchable", "cancelled_at": cancelled_at}

    async with await db.client.start_session() as session:
        return await session.with_transaction(cancel, write_concern=DURABLE_WRITE_CONCERN)
