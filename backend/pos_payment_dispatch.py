"""Unwired persistence primitives for future POS payment dispatch.

Callers must authenticate and authorize the company and connector, derive the
obligation and amount from authoritative records, and coordinate other payment
methods before using these primitives. No function here books a payment.
"""

import hashlib
import json
import re
import uuid
from datetime import datetime, timezone

from fastapi import HTTPException
from pymongo import ReadPreference, ReturnDocument
from pymongo.errors import DuplicateKeyError
from pymongo.read_concern import ReadConcern

from pos_connector_registry import DURABLE_WRITE_CONCERN, TOKEN_PATTERN, valid_identifier
from pos_invoice_preparation import (
    _inspect_provider_history, _known_conflicts, _reject_known_conflicts,
    _reject_tenant_coordinated_operation, _tenant_invoice_scope,
)
from pos_invoice_quote import invoice_balance_snapshot
from pos_obligation_guard import ensure_guard, inspect_guard, touch_guard


_KIND = re.compile(r"[a-z][a-z0-9_]{0,31}\Z")
_CURRENCIES = {"SRD", "USD", "EUR"}
_MAX_SAFE_INTEGER = 9007199254740991
_REPORTS = {"unverified_terminal_pending", "unverified_terminal_success", "review"}
_DEVICE_TOKEN = TOKEN_PATTERN
_DURABLE = DURABLE_WRITE_CONCERN
_identifier = valid_identifier
_COMPANY_HISTORY_LIMIT = 100
_RECOVERY_CANDIDATE_LIMIT = 50
_TENANT_HISTORY_LIMIT = 100


async def kiosk_invoice_snapshot(db, *, company_id, tenant_id, invoice_id, connector_id):
    """Inspect an invoice and known history without reserving or authorizing payment."""
    if not all(_identifier(value) for value in (company_id, tenant_id, invoice_id, connector_id)):
        raise HTTPException(400, "De factuur- of connectorreferentie is ongeldig.")

    async def inspect(session):
        connector = await db.pos_live_connectors.find_one({
            "_id": connector_id, "company_id": company_id, "mode": "live", "status": "active",
            "device_hash": {"$type": "string", "$regex": r"^[a-f0-9]{64}\z"},
        }, {"_id": 1}, session=session)
        if connector is None:
            raise HTTPException(404, "De actieve productieconnector is niet beschikbaar.")
        invoices = await db.invoices.find(
            {"id": invoice_id, "company_id": company_id},
            {"_id": 1, "tenant_id": 1, "rent_checkout_reservation": 1}, session=session,
        ).limit(2).to_list(2)
        if not invoices:
            raise HTTPException(404, "Factuur niet gevonden.")
        if len(invoices) != 1 or invoices[0].get("tenant_id") != tenant_id:
            raise HTTPException(409, "De factuurkoppeling is niet eenduidig.")
        tenants = await db.tenants.find(
            {"id": tenant_id, "company_id": company_id},
            {"_id": 1, "cash_rent_claim_id": 1, "online_rent_claim_id": 1}, session=session,
        ).limit(2).to_list(2)
        if len(tenants) != 1:
            raise HTTPException(409, "De huurderkoppeling is niet eenduidig.")
        balance = await invoice_balance_snapshot(
            db, company_id=company_id, tenant_id=tenant_id, invoice_id=invoice_id, session=session,
        )
        conflicts = await _known_conflicts(
            db, company_id=company_id, tenant_id=tenant_id, invoice_id=invoice_id, session=session,
        )
        invoice_ids, complete = await _tenant_invoice_scope(
            db, company_id=company_id, tenant_id=tenant_id, session=session,
        )
        operation = await db.pos_terminal_operations.find_one({
            "company_id": company_id, "$or": [{"tenant_id": tenant_id}, {"obligation_id": {"$in": invoice_ids}}],
        }, {"_id": 1}, session=session)
        preparation = await db.pos_invoice_preparations.find_one({
            "company_id": company_id, "$or": [{"tenant_id": tenant_id}, {"invoice_id": {"$in": invoice_ids}}],
        }, {"_id": 1}, session=session)
        warnings = {
            "invoice_reservation": "rent_checkout_reservation" in invoices[0],
            "rent_claim": "cash_rent_claim_id" in tenants[0] or "online_rent_claim_id" in tenants[0],
            "online_checkout": conflicts["online_checkout"],
            "unconfirmed_payment": conflicts["unconfirmed_payment"],
            "provider_history": conflicts["provider_history"],
            "pos_operation": True if operation is not None or conflicts["terminal_operation"] else False if complete else None,
            "pos_preparation": True if preparation is not None else False if complete else None,
        }
        return {**balance, "connector_id": connector_id, "state": "snapshot_only",
                "dispatch_allowed": False, "warnings": warnings}

    async with await db.client.start_session() as session:
        return await session.with_transaction(inspect, read_concern=ReadConcern("snapshot"))


async def admin_operation_snapshot(db, *, company_id, connector_id, after=None):
    """Return a bounded, read-only snapshot for an authorized company administrator."""
    if not _identifier(company_id) or not _identifier(connector_id):
        raise HTTPException(400, "De connectorgegevens zijn ongeldig.")
    if after is not None and (not isinstance(after, str) or not re.fullmatch(r"[0-9a-f]{64}", after)):
        raise HTTPException(400, "De verwijzing naar de volgende pagina is ongeldig.")
    connector = await db.pos_live_connectors.find_one(
        {"_id": connector_id, "company_id": company_id, "mode": "live"}, {"_id": 1},
    )
    if connector is None:
        raise HTTPException(404, "Productieconnector niet gevonden.")
    query = {"company_id": company_id, "connector_id": connector_id, "mode": "live"}
    if after is not None:
        query["_id"] = {"$gt": after}
    rows = await db.pos_terminal_operations.find(
        query,
        {"_id": 1, "company_id": 1, "connector_id": 1, "mode": 1, "obligation_kind": 1,
         "obligation_id": 1, "transaction_id": 1, "amount_cents": 1, "currency": 1, "state": 1,
         "terminal_report": 1, "manual_review_payment_id": 1},
    ).sort("_id", 1).limit(_RECOVERY_CANDIDATE_LIMIT + 1).to_list(_RECOVERY_CANDIDATE_LIMIT + 1)
    operations = []
    transaction_ids = set()
    for row in rows[:_RECOVERY_CANDIDATE_LIMIT]:
        kind, obligation_id = row.get("obligation_kind"), row.get("obligation_id")
        amount = row.get("amount_cents")
        transaction_id = row.get("transaction_id")
        if (row.get("company_id") != company_id or row.get("connector_id") != connector_id
                or row.get("mode") != "live" or not isinstance(kind, str) or not _KIND.fullmatch(kind)
                or not _identifier(obligation_id) or row.get("_id") != _key(company_id, kind, obligation_id)
                or not _identifier(transaction_id) or transaction_id in transaction_ids
                or isinstance(amount, bool) or not isinstance(amount, int) or not 0 < amount <= _MAX_SAFE_INTEGER
                or not isinstance(row.get("currency"), str) or row.get("currency") not in _CURRENCIES
                or row.get("state") not in ("queued", "dispatched", "review",
                                            "coordinated_not_dispatchable", "cancelled_not_dispatchable")
                or ("terminal_report" in row and (
                    not isinstance(row["terminal_report"], str) or row["terminal_report"] not in _REPORTS
                    or (row["terminal_report"] == "unverified_terminal_pending" and row["state"] != "dispatched")
                    or (row["terminal_report"] != "unverified_terminal_pending" and row["state"] != "review")
                ))
                or ("manual_review_payment_id" in row
                    and (row.get("state") != "review" or row.get("terminal_report") != "unverified_terminal_success"
                         or not isinstance(row["manual_review_payment_id"], str)
                         or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", row["manual_review_payment_id"])))):
            raise HTTPException(409, "Een POS-opdracht vereist handmatige controle. Start geen nieuwe betaling.")
        transaction_ids.add(transaction_id)
        item = {key: row[key] for key in (
            "obligation_kind", "obligation_id", "transaction_id", "amount_cents", "currency", "state",
        )}
        if "terminal_report" in row:
            item["terminal_report"] = row["terminal_report"]
        if "manual_review_payment_id" in row:
            item["manual_review_payment_id"] = row["manual_review_payment_id"]
        operations.append(item)
    truncated = len(rows) > _RECOVERY_CANDIDATE_LIMIT
    return {"operations": operations, "truncated": truncated,
            "next_cursor": rows[_RECOVERY_CANDIDATE_LIMIT - 1]["_id"] if truncated else None}


def _key(company_id, obligation_kind, obligation_id):
    if not _identifier(company_id) or not isinstance(obligation_kind, str) or not _KIND.fullmatch(obligation_kind) \
            or not _identifier(obligation_id):
        raise HTTPException(400, "De betaalopdracht heeft geen geldige bedrijfs- of betalingsreferentie.")
    identity = json.dumps([company_id, obligation_kind, obligation_id], ensure_ascii=True, separators=(",", ":"))
    return hashlib.sha256(identity.encode("ascii")).hexdigest()


def _collection(db):
    return db.pos_terminal_operations.with_options(write_concern=_DURABLE)


def _summary(doc):
    keys = ("mode", "company_id", "obligation_kind", "obligation_id", "connector_id", "transaction_id",
            "amount_cents", "currency", "state", "created_at", "dispatched_at", "terminal_report")
    return {key: doc[key] for key in keys if key in doc}


def _now():
    return datetime.now(timezone.utc).isoformat()


async def _reject_preparation(db, *, company_id, obligation_id, session):
    preparation = await db.pos_invoice_preparations.find_one(
        {"company_id": company_id, "invoice_id": obligation_id}, {"_id": 1}, session=session,
    )
    locked_invoice = await db.invoices.find_one(
        {"company_id": company_id, "id": obligation_id,
         "rent_checkout_reservation": {"$regex": "^pos-preparation:"}}, {"_id": 1}, session=session,
    )
    if preparation is not None or locked_invoice is not None:
        raise HTTPException(409, "Deze factuurvoorbereiding kan niet worden uitgegeven. Start geen betaling.")


async def _reject_other_operations(db, *, company_id, obligation_id, key, session):
    other = await _collection(db).find_one(
        {"company_id": company_id, "obligation_id": obligation_id, "_id": {"$ne": key}},
        {"_id": 1}, session=session,
    )
    if other is not None:
        raise HTTPException(409, "Een andere POS-opdracht voor deze referentie vereist controle. Start geen betaling.")


async def _reject_coordinated_lock(db, *, company_id, obligation_id, session):
    locked_invoice = await db.invoices.find_one(
        {"company_id": company_id, "id": obligation_id,
         "rent_checkout_reservation": {"$regex": "^pos-coordinated:"}}, {"_id": 1}, session=session,
    )
    if locked_invoice is not None:
        raise HTTPException(409, "Een POS-factuurreservering vereist controle. Start geen betaling.")


async def _reject_tenant_pos_history(db, *, company_id, tenant_id, operation_key, session):
    history = await _inspect_tenant_pos_history(
        db, company_id=company_id, tenant_id=tenant_id, operation_key=operation_key, session=session,
        lock_cancelled=True,
    )
    if history["other_operation"] is not False or history["preparation"] is not False:
        raise HTTPException(409, "Een andere POS-registratie vereist controle. Start geen betaling.")


async def _coordinate_legacy_tenant_if_invoice_exists(db, *, company_id, obligation_id, operation_key, session):
    invoices = await db.invoices.find(
        {"company_id": company_id, "id": obligation_id},
        {"_id": 0, "company_id": 1, "id": 1, "tenant_id": 1}, session=session,
    ).limit(2).to_list(2)
    if not invoices:
        return
    invoice = invoices[0]
    tenant_id = invoice.get("tenant_id")
    if (len(invoices) != 1 or invoice.get("company_id") != company_id
            or invoice.get("id") != obligation_id or not _identifier(tenant_id)):
        raise HTTPException(409, "De factuur of huurder is niet eenduidig. Start geen betaling.")
    tenants = await db.tenants.find(
        {"company_id": company_id, "id": tenant_id}, {"_id": 1, "company_id": 1, "id": 1}, session=session,
    ).limit(2).to_list(2)
    if (len(tenants) != 1 or tenants[0].get("company_id") != company_id or tenants[0].get("id") != tenant_id):
        raise HTTPException(409, "De factuur of huurder is niet eenduidig. Start geen betaling.")
    tenant = await db.tenants.update_one(
        {"_id": tenants[0]["_id"], "cash_rent_claim_id": {"$exists": False},
         "online_rent_claim_id": {"$exists": False}},
        {"$set": {"pos_cash_coordination_nonce": uuid.uuid4().hex}}, session=session,
    )
    if not tenant.matched_count:
        raise HTTPException(409, "Een huurbetaling loopt of vereist controle.")
    await _reject_tenant_coordinated_operation(
        db, company_id=company_id, tenant_id=tenant_id, session=session, exclude_key=operation_key,
    )


async def reserve(db, *, company_id, obligation_kind, obligation_id, connector_id, amount_cents, currency):
    key = _key(company_id, obligation_kind, obligation_id)
    if not _identifier(connector_id) or isinstance(amount_cents, bool) or not isinstance(amount_cents, int) \
            or not 0 < amount_cents <= _MAX_SAFE_INTEGER or not isinstance(currency, str) or currency not in _CURRENCIES:
        raise HTTPException(400, "De betaalopdracht heeft ongeldige betaalgegevens.")
    identity = {
        "company_id": company_id, "obligation_kind": obligation_kind, "obligation_id": obligation_id,
        "connector_id": connector_id, "amount_cents": amount_cents, "currency": currency, "mode": "live",
    }
    collection = _collection(db)
    generation = await ensure_guard(db, company_id=company_id, obligation_id=obligation_id)
    if generation is None:
        raise HTTPException(409, "De POS-beveiliging vereist controle. Start geen betaling.")
    doc = {"_id": key, **identity, "transaction_id": str(uuid.uuid4()), "state": "queued", "created_at": _now(),
           "guard_generation": generation}

    async def create(session):
        await touch_guard(db, company_id=company_id, obligation_id=obligation_id, session=session,
                          expected_generation=generation)
        await _coordinate_legacy_tenant_if_invoice_exists(
            db, company_id=company_id, obligation_id=obligation_id, operation_key=key, session=session,
        )
        await _reject_preparation(db, company_id=company_id, obligation_id=obligation_id, session=session)
        await _reject_coordinated_lock(db, company_id=company_id, obligation_id=obligation_id, session=session)
        await _reject_other_operations(db, company_id=company_id, obligation_id=obligation_id, key=key, session=session)
        existing = await collection.find_one({"_id": key}, session=session)
        if existing is not None:
            if (any(existing.get(field) != value for field, value in identity.items())
                    or existing.get("guard_generation") != generation
                    or "invoice_reservation" in existing or "cancelled_invoice_reservation" in existing):
                raise HTTPException(409, "Deze betalingsreferentie bestaat al met andere gegevens. Controleer de betaling.")
            return _summary(existing)
        await collection.insert_one(doc, session=session)
        return _summary(doc)

    try:
        async with await db.client.start_session() as session:
            return await session.with_transaction(create, write_concern=_DURABLE)
    except DuplicateKeyError:
        raise HTTPException(409, "Deze betalingsreferentie vereist controle. Start geen nieuwe betaling.") from None


async def reserve_coordinated_invoice(db, *, company_id, tenant_id, invoice_id, connector_id):
    """Reserve a rent invoice and a non-dispatchable POS operation atomically."""
    if not all(_identifier(value) for value in (company_id, tenant_id, invoice_id, connector_id)):
        raise HTTPException(400, "De factuur- of connectorreferentie is ongeldig.")
    key = _key(company_id, "invoice", invoice_id)
    generation = await ensure_guard(db, company_id=company_id, obligation_id=invoice_id)
    if generation is None:
        raise HTTPException(409, "De POS-beveiliging vereist controle. Start geen betaling.")
    collection = _collection(db)

    async def create(session):
        connector = await db.pos_live_connectors.update_one(
            {"_id": connector_id, "company_id": company_id, "mode": "live", "status": "active",
             "device_hash": {"$type": "string", "$regex": r"^[a-f0-9]{64}\z"}},
            {"$set": {"live_authorization_nonce": uuid.uuid4().hex}}, session=session,
        )
        if not connector.matched_count:
            raise HTTPException(409, "De productieconnector is niet actief of vereist controle.")
        await touch_guard(db, company_id=company_id, obligation_id=invoice_id, session=session,
                          expected_generation=generation)
        existing = await collection.find_one({"_id": key}, session=session)
        await _reject_preparation(db, company_id=company_id, obligation_id=invoice_id, session=session)
        await _reject_other_operations(db, company_id=company_id, obligation_id=invoice_id, key=key, session=session)

        invoices = await db.invoices.find(
            {"company_id": company_id, "id": invoice_id},
            {"_id": 1, "id": 1, "company_id": 1, "tenant_id": 1, "rent_checkout_reservation": 1},
            session=session,
        ).limit(2).to_list(2)
        tenants = await db.tenants.find(
            {"company_id": company_id, "id": tenant_id}, {"_id": 1, "id": 1, "company_id": 1},
            session=session,
        ).limit(2).to_list(2)
        if (len(invoices) != 1 or len(tenants) != 1
                or invoices[0].get("company_id") != company_id or invoices[0].get("id") != invoice_id
                or invoices[0].get("tenant_id") != tenant_id
                or tenants[0].get("company_id") != company_id or tenants[0].get("id") != tenant_id):
            raise HTTPException(409, "De factuur of huurder is niet eenduidig. Start geen betaling.")
        tenant = await db.tenants.update_one(
            {"_id": tenants[0]["_id"], "cash_rent_claim_id": {"$exists": False},
             "online_rent_claim_id": {"$exists": False}},
            {"$set": {"pos_cash_coordination_nonce": uuid.uuid4().hex}}, session=session,
        )
        if not tenant.matched_count:
            raise HTTPException(409, "Een huurbetaling loopt of vereist controle.")
        await _reject_tenant_pos_history(
            db, company_id=company_id, tenant_id=tenant_id, operation_key=key, session=session,
        )
        balance = await invoice_balance_snapshot(
            db, company_id=company_id, tenant_id=tenant_id, invoice_id=invoice_id, session=session,
        )
        if existing is not None:
            reservation = existing.get("invoice_reservation")
            if (existing.get("company_id") != company_id or existing.get("tenant_id") != tenant_id
                    or existing.get("obligation_kind") != "invoice" or existing.get("obligation_id") != invoice_id
                    or existing.get("connector_id") != connector_id or existing.get("mode") != "live"
                    or existing.get("state") != "coordinated_not_dispatchable"
                    or any(field in existing for field in (
                        "dispatched_at", "terminal_report", "cancelled_invoice_reservation",
                        "cancelled_at", "cancelled_by",
                    ))
                    or existing.get("guard_generation") != generation
                    or not _identifier(existing.get("transaction_id"))
                    or not _identifier(reservation) or not reservation.startswith("pos-coordinated:")
                    or invoices[0].get("rent_checkout_reservation") != reservation
                    or not isinstance(existing.get("amount_cents"), int)
                    or isinstance(existing.get("amount_cents"), bool)
                    or existing.get("amount_cents") != balance["amount_cents"]
                    or existing.get("currency") != balance["currency"]):
                raise HTTPException(409, "Deze POS-reservering vereist controle. Start geen betaling.")
            conflicts = await _known_conflicts(
                db, company_id=company_id, tenant_id=tenant_id, invoice_id=invoice_id, session=session,
            )
            if conflicts["online_checkout"] or conflicts["unconfirmed_payment"] or conflicts["provider_history"]:
                raise HTTPException(409, "Een eerdere betaling loopt of vereist controle. Start geen nieuwe betaling.")
            return _summary(existing)

        await _reject_known_conflicts(
            db, company_id=company_id, tenant_id=tenant_id, invoice_id=invoice_id, session=session,
        )
        reservation = f"pos-coordinated:{uuid.uuid4()}"
        locked = await db.invoices.update_one(
            {"_id": invoices[0]["_id"], "rent_checkout_reservation": {"$exists": False}},
            {"$set": {"rent_checkout_reservation": reservation}}, session=session,
        )
        if not locked.modified_count:
            raise HTTPException(409, "Voor deze factuur loopt al een betaling of controle.")
        operation = {
            "_id": key, "company_id": company_id, "tenant_id": tenant_id, "obligation_kind": "invoice",
            "obligation_id": invoice_id, "connector_id": connector_id, "mode": "live",
            "transaction_id": str(uuid.uuid4()), "amount_cents": balance["amount_cents"], "currency": balance["currency"],
            "state": "coordinated_not_dispatchable", "created_at": _now(), "guard_generation": generation,
            "invoice_reservation": reservation,
        }
        await collection.insert_one(operation, session=session)
        return _summary(operation)

    try:
        async with await db.client.start_session() as session:
            return await session.with_transaction(create, write_concern=_DURABLE)
    except DuplicateKeyError:
        raise HTTPException(409, "De POS-reservering vereist controle. Start geen betaling.") from None


async def cancel_coordinated_invoice(db, *, company_id, tenant_id, invoice_id, actor_id):
    """Cancel only a provably unissued coordinated reservation; caller authorizes actor."""
    if not all(_identifier(value) for value in (company_id, tenant_id, invoice_id, actor_id)):
        raise HTTPException(400, "De factuur-, huurder- of gebruikersreferentie is ongeldig.")
    key = _key(company_id, "invoice", invoice_id)
    collection = _collection(db)

    async def cancel(session):
        operation = await collection.find_one({"_id": key}, session=session)
        if operation is None:
            raise HTTPException(404, "POS-factuuropdracht niet gevonden.")
        state = operation.get("state")
        generation = operation.get("guard_generation")
        reservation = (operation.get("cancelled_invoice_reservation") if state == "cancelled_not_dispatchable"
                       else operation.get("invoice_reservation"))
        if ((operation.get("company_id"), operation.get("tenant_id"), operation.get("obligation_kind"),
             operation.get("obligation_id"), operation.get("mode")) !=
                (company_id, tenant_id, "invoice", invoice_id, "live")
                or state not in ("coordinated_not_dispatchable", "cancelled_not_dispatchable")
                or not isinstance(generation, str) or not re.fullmatch(r"[a-f0-9]{32}", generation)
                or not _identifier(reservation) or not reservation.startswith("pos-coordinated:")
                or not _identifier(operation.get("transaction_id"))
                or not _identifier(operation.get("connector_id"))
                or "dispatched_at" in operation or "terminal_report" in operation):
            raise HTTPException(409, "Deze POS-reservering vereist controle en kan niet worden vrijgegeven.")
        await touch_guard(db, company_id=company_id, obligation_id=invoice_id, session=session,
                          expected_generation=generation)
        invoices = await db.invoices.find(
            {"company_id": company_id, "id": invoice_id},
            {"_id": 1, "id": 1, "company_id": 1, "tenant_id": 1, "rent_checkout_reservation": 1},
            session=session,
        ).limit(2).to_list(2)
        tenants = await db.tenants.find(
            {"company_id": company_id, "id": tenant_id}, {"_id": 1, "id": 1, "company_id": 1},
            session=session,
        ).limit(2).to_list(2)
        if (len(invoices) != 1 or len(tenants) != 1
                or invoices[0].get("company_id") != company_id or invoices[0].get("id") != invoice_id
                or invoices[0].get("tenant_id") != tenant_id
                or tenants[0].get("company_id") != company_id or tenants[0].get("id") != tenant_id):
            raise HTTPException(409, "De factuur of huurder is niet eenduidig en vereist controle.")
        if state == "cancelled_not_dispatchable":
            cancelled_at = operation.get("cancelled_at")
            try:
                cancelled_date = datetime.fromisoformat(cancelled_at) if isinstance(cancelled_at, str) else None
            except ValueError:
                cancelled_date = None
            if (not cancelled_date or cancelled_date.utcoffset() is None
                    or not _identifier(operation.get("cancelled_by"))
                    or "invoice_reservation" in operation
                    or invoices[0].get("rent_checkout_reservation") == reservation):
                raise HTTPException(409, "De annulering vereist controle.")
            return {"invoice_id": invoice_id, "state": state, "cancelled_at": cancelled_at}
        if "cancelled_invoice_reservation" in operation or "cancelled_at" in operation or "cancelled_by" in operation:
            raise HTTPException(409, "Deze POS-reservering vereist controle en kan niet worden vrijgegeven.")
        tenant = await db.tenants.update_one(
            {"_id": tenants[0]["_id"], "cash_rent_claim_id": {"$exists": False},
             "online_rent_claim_id": {"$exists": False}},
            {"$set": {"pos_cash_coordination_nonce": uuid.uuid4().hex}}, session=session,
        )
        if not tenant.matched_count:
            raise HTTPException(409, "Een huurbetaling loopt of vereist controle.")
        await _reject_tenant_pos_history(
            db, company_id=company_id, tenant_id=tenant_id, operation_key=key, session=session,
        )
        await _reject_preparation(db, company_id=company_id, obligation_id=invoice_id, session=session)
        await _reject_other_operations(db, company_id=company_id, obligation_id=invoice_id, key=key, session=session)
        conflicts = await _known_conflicts(
            db, company_id=company_id, tenant_id=tenant_id, invoice_id=invoice_id, session=session,
        )
        if conflicts["online_checkout"] or conflicts["unconfirmed_payment"] or conflicts["provider_history"]:
            raise HTTPException(409, "Een eerdere betaling loopt of vereist controle. De reservering blijft staan.")
        balance = await invoice_balance_snapshot(
            db, company_id=company_id, tenant_id=tenant_id, invoice_id=invoice_id, session=session,
        )
        amount = operation.get("amount_cents")
        if (not isinstance(amount, int) or isinstance(amount, bool) or amount != balance["amount_cents"]
                or operation.get("currency") != balance["currency"]):
            raise HTTPException(409, "Het factuursaldo is gewijzigd en vereist controle.")
        released = await db.invoices.update_one(
            {"_id": invoices[0]["_id"], "rent_checkout_reservation": reservation},
            {"$unset": {"rent_checkout_reservation": ""}}, session=session,
        )
        if not released.matched_count:
            raise HTTPException(409, "De factuurreservering vereist controle en is niet vrijgegeven.")
        cancelled_at = _now()
        updated = await collection.update_one(
            {"_id": key, "state": "coordinated_not_dispatchable",
             "guard_generation": generation, "invoice_reservation": reservation},
            {"$set": {"state": "cancelled_not_dispatchable", "cancelled_at": cancelled_at,
                      "cancelled_by": actor_id, "cancelled_invoice_reservation": reservation},
             "$unset": {"invoice_reservation": ""}}, session=session,
        )
        if not updated.matched_count:
            raise HTTPException(409, "De POS-reservering is gewijzigd en vereist controle.")
        return {"invoice_id": invoice_id, "state": "cancelled_not_dispatchable", "cancelled_at": cancelled_at}

    async with await db.client.start_session() as session:
        return await session.with_transaction(cancel, write_concern=_DURABLE)


async def dispatch(db, *, company_id, obligation_kind, obligation_id, connector_id, transaction_id, session=None):
    key = _key(company_id, obligation_kind, obligation_id)
    if not _identifier(connector_id) or not _identifier(transaction_id):
        raise HTTPException(400, "De connector- of transactiereferentie is ongeldig.")
    async def issue(active_session):
        identity = {"_id": key, "mode": "live", "company_id": company_id, "connector_id": connector_id,
                    "obligation_kind": obligation_kind, "obligation_id": obligation_id,
                    "transaction_id": transaction_id, "state": "queued",
                    "invoice_reservation": {"$exists": False},
                    "cancelled_invoice_reservation": {"$exists": False}}
        existing = await _collection(db).find_one(identity, {"guard_generation": 1}, session=active_session)
        generation = existing.get("guard_generation") if existing else None
        if not isinstance(generation, str) or not re.fullmatch(r"[a-f0-9]{32}", generation):
            raise HTTPException(409, "De POS-beveiliging vereist controle. Start geen betaling.")
        await touch_guard(db, company_id=company_id, obligation_id=obligation_id, session=active_session,
                          expected_generation=generation)
        await _coordinate_legacy_tenant_if_invoice_exists(
            db, company_id=company_id, obligation_id=obligation_id, operation_key=key, session=active_session,
        )
        await _reject_preparation(db, company_id=company_id, obligation_id=obligation_id, session=active_session)
        await _reject_coordinated_lock(db, company_id=company_id, obligation_id=obligation_id, session=active_session)
        await _reject_other_operations(db, company_id=company_id, obligation_id=obligation_id, key=key,
                                       session=active_session)
        doc = await _collection(db).find_one_and_update(
            {**identity, "guard_generation": generation},
            {"$set": {"state": "dispatched", "dispatched_at": _now()}},
            return_document=ReturnDocument.AFTER, session=active_session,
        )
        if not doc:
            raise HTTPException(409, "De betaalopdracht is al opgehaald of vereist controle. Start geen nieuwe betaling.")
        return _summary(doc)

    if session is not None:
        if not session.in_transaction:
            raise HTTPException(409, "De POS-beveiliging vereist een transactie. Start geen betaling.")
        return await issue(session)
    async with await db.client.start_session() as active_session:
        return await active_session.with_transaction(issue, write_concern=_DURABLE)


async def status(db, *, company_id, obligation_kind, obligation_id):
    key = _key(company_id, obligation_kind, obligation_id)
    doc = await _collection(db).find_one({"_id": key, "company_id": company_id})
    if not doc:
        raise HTTPException(404, "Betaalopdracht niet gevonden.")
    return _summary(doc)


async def safely_cancelled_invoice_operation(db, *, operation, company_id, tenant_id, invoice_ids, session=None):
    """Recognize only a cancelled reservation that could not have reached a terminal."""
    cancelled_at = operation.get("cancelled_at")
    try:
        cancelled_date = datetime.fromisoformat(cancelled_at) if isinstance(cancelled_at, str) else None
    except ValueError:
        cancelled_date = None
    reservation = operation.get("cancelled_invoice_reservation")
    invoice_id = operation.get("obligation_id")
    if not (
        operation.get("company_id") == company_id and operation.get("tenant_id") == tenant_id
        and operation.get("obligation_kind") == "invoice" and _identifier(invoice_id) and invoice_id in invoice_ids
        and operation.get("mode") == "live" and operation.get("state") == "cancelled_not_dispatchable"
        and _identifier(reservation) and reservation.startswith("pos-coordinated:")
        and isinstance(operation.get("guard_generation"), str)
        and re.fullmatch(r"[a-f0-9]{32}", operation["guard_generation"])
        and _identifier(operation.get("transaction_id")) and _identifier(operation.get("connector_id"))
        and _identifier(operation.get("cancelled_by")) and cancelled_date is not None
        and cancelled_date.utcoffset() is not None and "invoice_reservation" not in operation
        and "dispatched_at" not in operation and "terminal_report" not in operation
        and operation.get("_id") == _key(company_id, "invoice", invoice_id)
    ):
        return False
    invoices = db.invoices
    tenants = db.tenants
    if session is None:
        invoices = invoices.with_options(read_preference=ReadPreference.PRIMARY)
        tenants = tenants.with_options(read_preference=ReadPreference.PRIMARY)
    matching_invoices = await invoices.find(
        {"company_id": company_id, "id": invoice_id},
        {"_id": 0, "id": 1, "company_id": 1, "tenant_id": 1, "rent_checkout_reservation": 1}, session=session,
    ).limit(2).to_list(2)
    matching_tenants = await tenants.find(
        {"company_id": company_id, "id": tenant_id}, {"_id": 0, "id": 1, "company_id": 1}, session=session,
    ).limit(2).to_list(2)
    guard = await inspect_guard(
        db, company_id=company_id, obligation_id=invoice_id,
        expected_generation=operation["guard_generation"], session=session,
    )
    return (
        len(matching_invoices) == 1 and matching_invoices[0].get("company_id") == company_id
        and matching_invoices[0].get("id") == invoice_id and matching_invoices[0].get("tenant_id") == tenant_id
        and matching_invoices[0].get("rent_checkout_reservation") != reservation
        and len(matching_tenants) == 1 and matching_tenants[0].get("company_id") == company_id
        and matching_tenants[0].get("id") == tenant_id
        and guard["preparation_guard"] == "valid" and guard["guard"] == "matches"
    )


async def _inspect_tenant_pos_history(db, *, company_id, tenant_id, operation_key, session, lock_cancelled=False):
    invoice_ids, complete = await _tenant_invoice_scope(
        db, company_id=company_id, tenant_id=tenant_id, session=session,
    )
    operations = await _collection(db).find({
        "company_id": company_id, "_id": {"$ne": operation_key},
        "$or": [{"tenant_id": tenant_id}, {"obligation_id": {"$in": invoice_ids}}],
    }, session=session).limit(_TENANT_HISTORY_LIMIT + 1).to_list(_TENANT_HISTORY_LIMIT + 1)
    other_operation = False if complete and len(operations) <= _TENANT_HISTORY_LIMIT else None
    for operation in operations[:_TENANT_HISTORY_LIMIT]:
        if not await safely_cancelled_invoice_operation(
            db, operation=operation, company_id=company_id, tenant_id=tenant_id, invoice_ids=invoice_ids,
            session=session,
        ):
            other_operation = True
            break
        if lock_cancelled:
            await touch_guard(
                db, company_id=company_id, obligation_id=operation["obligation_id"], session=session,
                expected_generation=operation["guard_generation"],
            )
    preparation = await db.pos_invoice_preparations.find_one({
        "company_id": company_id,
        "$or": [{"tenant_id": tenant_id}, {"invoice_id": {"$in": invoice_ids}}],
    }, {"_id": 1}, session=session)
    return {
        "other_operation": other_operation,
        "preparation": True if preparation is not None else False if complete else None,
    }


async def _inspect_company_unlinked_pos_history(db, *, company_id, operation_key, session):
    async def records(collection, query):
        return await collection.find(
            query, {"_id": 0, "company_id": 1, "tenant_id": 1, "obligation_kind": 1,
                    "obligation_id": 1, "invoice_id": 1}, session=session,
        ).limit(_COMPANY_HISTORY_LIMIT + 1).to_list(_COMPANY_HISTORY_LIMIT + 1)

    groups = {
        "operation": await records(_collection(db), {"company_id": company_id, "_id": {"$ne": operation_key}}),
        "preparation": await records(db.pos_invoice_preparations, {"company_id": company_id}),
    }
    checked = {kind: rows[:_COMPANY_HISTORY_LIMIT] for kind, rows in groups.items()}
    tenant_ids = {
        row["tenant_id"] for rows in checked.values() for row in rows
        if row.get("company_id") == company_id and valid_identifier(row.get("tenant_id"))
    }
    counts = dict.fromkeys(tenant_ids, 0)
    tenant_scan_complete = True
    if tenant_ids:
        limit = 2 * len(tenant_ids)
        tenants = await db.tenants.find(
            {"company_id": company_id, "id": {"$in": list(tenant_ids)}},
            {"_id": 0, "company_id": 1, "id": 1}, session=session,
        ).limit(limit + 1).to_list(limit + 1)
        tenant_scan_complete = len(tenants) <= limit
        for tenant in tenants[:limit]:
            tenant_id = tenant.get("id")
            if tenant.get("company_id") != company_id or not valid_identifier(tenant_id) or tenant_id not in counts:
                tenant_scan_complete = False
            else:
                counts[tenant_id] += 1

    def invoice_reference(kind, row):
        if row.get("company_id") != company_id or (kind == "operation" and row.get("obligation_kind") != "invoice"):
            return None
        reference = row.get("obligation_id" if kind == "operation" else "invoice_id")
        return reference if valid_identifier(reference) else None

    invoice_ids = {reference for kind, rows in checked.items() for row in rows
                   if (reference := invoice_reference(kind, row)) is not None}
    invoice_counts = dict.fromkeys(invoice_ids, 0)
    invoice_tenants = {}
    invoice_scan_complete = True
    if invoice_ids:
        limit = 2 * len(invoice_ids)
        invoices = await db.invoices.find(
            {"company_id": company_id, "id": {"$in": list(invoice_ids)}},
            {"_id": 0, "company_id": 1, "id": 1, "tenant_id": 1}, session=session,
        ).limit(limit + 1).to_list(limit + 1)
        invoice_scan_complete = len(invoices) <= limit
        for invoice in invoices[:limit]:
            invoice_id = invoice.get("id")
            if invoice.get("company_id") != company_id or not valid_identifier(invoice_id) or invoice_id not in invoice_counts:
                invoice_scan_complete = False
            else:
                invoice_counts[invoice_id] += 1
                invoice_tenants[invoice_id] = invoice.get("tenant_id")

    direct, unverified, invoices_unverified, invoice_tenant_mismatch = {}, {}, {}, {}
    for kind, rows in checked.items():
        invalid = any(row.get("company_id") != company_id or not valid_identifier(row.get("tenant_id")) for row in rows)
        incomplete = len(groups[kind]) > _COMPANY_HISTORY_LIMIT
        direct[kind] = True if invalid else None if incomplete else False
        if invalid or any(counts[row["tenant_id"]] > 1 for row in rows if valid_identifier(row.get("tenant_id"))
                          and row.get("company_id") == company_id):
            unverified[kind] = True
        elif rows and not tenant_scan_complete:
            unverified[kind] = None
        elif any(counts[row["tenant_id"]] == 0 for row in rows):
            unverified[kind] = True
        else:
            unverified[kind] = None if incomplete else False
        references = [invoice_reference(kind, row) for row in rows]
        if any(reference is None or invoice_counts[reference] > 1 for reference in references):
            invoices_unverified[kind] = True
        elif rows and not invoice_scan_complete:
            invoices_unverified[kind] = None
        elif any(invoice_counts[reference] == 0 for reference in references):
            invoices_unverified[kind] = True
        else:
            invoices_unverified[kind] = None if incomplete else False
        comparisons = []
        for row, reference in zip(rows, references):
            direct_tenant = row.get("tenant_id")
            invoice_tenant = invoice_tenants.get(reference)
            if (not invoice_scan_complete or reference is None or invoice_counts[reference] != 1
                    or not valid_identifier(direct_tenant) or not valid_identifier(invoice_tenant)):
                comparisons.append(None)
            else:
                comparisons.append(direct_tenant != invoice_tenant)
        invoice_tenant_mismatch[kind] = (
            True if any(value is True for value in comparisons)
            else None if incomplete or any(value is None for value in comparisons) else False
        )
    return direct, unverified, invoices_unverified, invoice_tenant_mismatch


async def inspect_invoice_coordination(db, *, company_id, invoice_id):
    """Diagnose an existing operation, without authorizing or changing any payment."""
    key = _key(company_id, "invoice", invoice_id)

    async def inspect(session):
        operation = await _collection(db).find_one({
            "_id": key, "company_id": company_id, "obligation_kind": "invoice", "obligation_id": invoice_id,
        }, session=session)
        if operation is None:
            raise HTTPException(404, "POS-opdracht niet gevonden.")
        if (operation.get("company_id"), operation.get("obligation_kind"), operation.get("obligation_id")) != (
            company_id, "invoice", invoice_id,
        ):
            raise HTTPException(409, "De POS-opdracht heeft ongeldige referenties en vereist controle.")

        guard = await inspect_guard(
            db, company_id=company_id, obligation_id=invoice_id,
            expected_generation=operation.get("guard_generation"), session=session,
        )
        invoices = await db.invoices.find(
            {"company_id": company_id, "id": invoice_id},
            {"_id": 0, "id": 1, "company_id": 1, "tenant_id": 1, "rent_checkout_reservation": 1},
            session=session,
        ).limit(2).to_list(2)
        invoice_state = "missing" if not invoices else "unique" if len(invoices) == 1 else "ambiguous"
        (company_unlinked, company_unverified, company_invoice_unverified,
         company_tenant_mismatch) = await _inspect_company_unlinked_pos_history(
            db, company_id=company_id, operation_key=key, session=session,
        )
        result = {
            "invoice_id": invoice_id,
            "operation_state": (operation.get("state") if operation.get("mode") == "live"
                                and operation.get("state") in ("queued", "dispatched", "review",
                                                               "coordinated_not_dispatchable",
                                                               "cancelled_not_dispatchable") else "unexpected"),
            "operation_guard": guard["preparation_guard"],
            "guard": guard["guard"],
            "invoice": invoice_state,
            "invoice_lock": "unknown",
            "coordination_lock": "unknown",
            "coordination_tenant_matches": None,
            "tenant": "unknown",
            "cash_claim": None,
            "online_claim": None,
            "balance_matches_operation": None,
            "known_conflicts": None,
            "provider_history_by_provider": None,
            "tenant_pos_history": None,
            "company_pos_unlinked": company_unlinked,
            "company_pos_unverified": company_unverified,
            "company_pos_invoice_unverified": company_invoice_unverified,
            "company_pos_invoice_tenant_mismatch": company_tenant_mismatch,
            "dispatch_allowed": False,
            "release_allowed": False,
            "warning": "Momentopname van bekende conflicten; geen toestemming om te pinnen of opnieuw te betalen.",
        }
        if invoice_state != "unique":
            return result
        invoice = invoices[0]
        if invoice.get("company_id") != company_id or invoice.get("id") != invoice_id:
            result["invoice"] = "invalid_reference"
            return result
        if "rent_checkout_reservation" not in invoice:
            result["invoice_lock"] = "absent"
        elif valid_identifier(invoice["rent_checkout_reservation"]):
            result["invoice_lock"] = "held"
        else:
            result["invoice_lock"] = "invalid"
        tenant_id = invoice.get("tenant_id")
        state = result["operation_state"]
        if state in ("coordinated_not_dispatchable", "cancelled_not_dispatchable"):
            result["coordination_tenant_matches"] = (
                valid_identifier(tenant_id) and valid_identifier(operation.get("tenant_id"))
                and tenant_id == operation.get("tenant_id")
            )
            reservation = (operation.get("invoice_reservation") if state == "coordinated_not_dispatchable"
                           else operation.get("cancelled_invoice_reservation"))
            malformed = (
                not valid_identifier(reservation) or not reservation.startswith("pos-coordinated:")
                or not valid_identifier(operation.get("transaction_id"))
                or not valid_identifier(operation.get("connector_id"))
                or "dispatched_at" in operation or "terminal_report" in operation
            )
            if state == "coordinated_not_dispatchable":
                malformed = malformed or any(field in operation for field in (
                    "cancelled_invoice_reservation", "cancelled_at", "cancelled_by",
                ))
            else:
                try:
                    cancelled_at = datetime.fromisoformat(operation["cancelled_at"]) \
                        if isinstance(operation.get("cancelled_at"), str) else None
                except ValueError:
                    cancelled_at = None
                malformed = (malformed or "invoice_reservation" in operation
                             or not valid_identifier(operation.get("cancelled_by"))
                             or cancelled_at is None or cancelled_at.utcoffset() is None)
            if malformed:
                result["coordination_lock"] = "invalid_operation"
            elif "rent_checkout_reservation" in invoice and not valid_identifier(invoice["rent_checkout_reservation"]):
                result["coordination_lock"] = "invalid_invoice_lock"
            elif state == "coordinated_not_dispatchable":
                if "rent_checkout_reservation" not in invoice:
                    result["coordination_lock"] = "missing"
                elif invoice["rent_checkout_reservation"] == reservation:
                    result["coordination_lock"] = "held"
                else:
                    result["coordination_lock"] = "different"
            else:
                result["coordination_lock"] = (
                    "unexpectedly_held" if invoice.get("rent_checkout_reservation") == reservation else "released"
                )
        else:
            result["coordination_lock"] = (
                "invalid_operation" if "invoice_reservation" in operation
                or "cancelled_invoice_reservation" in operation else "not_applicable"
            )
        if not valid_identifier(tenant_id):
            result["tenant"] = "invalid_reference"
            return result
        tenants = await db.tenants.find(
            {"company_id": company_id, "id": tenant_id},
            {"_id": 0, "id": 1, "company_id": 1, "cash_rent_claim_id": 1, "online_rent_claim_id": 1},
            session=session,
        ).limit(2).to_list(2)
        if len(tenants) != 1:
            result["tenant"] = "missing" if not tenants else "ambiguous"
            return result
        tenant = tenants[0]
        if tenant.get("company_id") != company_id or tenant.get("id") != tenant_id:
            result["tenant"] = "invalid_reference"
            return result
        result["tenant"] = "unique"
        result["cash_claim"] = "cash_rent_claim_id" in tenant
        result["online_claim"] = "online_rent_claim_id" in tenant
        try:
            balance = await invoice_balance_snapshot(
                db, company_id=company_id, tenant_id=tenant_id, invoice_id=invoice_id, session=session,
            )
        except HTTPException as error:
            if error.status_code not in (404, 409):
                raise
        else:
            amount = operation.get("amount_cents")
            currency = operation.get("currency")
            if isinstance(amount, int) and not isinstance(amount, bool) and 0 < amount <= _MAX_SAFE_INTEGER \
                    and isinstance(currency, str) and currency in _CURRENCIES:
                result["balance_matches_operation"] = (
                    amount == balance["amount_cents"] and currency == balance["currency"]
                )
        provider_history = await _inspect_provider_history(
            db, company_id=company_id, tenant_id=tenant_id, session=session,
        )
        conflicts = await _known_conflicts(
            db, company_id=company_id, tenant_id=tenant_id, invoice_id=invoice_id, session=session,
            provider_history=provider_history,
        )
        other = await _collection(db).find_one({
            "company_id": company_id, "obligation_id": invoice_id, "_id": {"$ne": key},
        }, {"_id": 1}, session=session)
        result["known_conflicts"] = {
            "online_checkout": conflicts["online_checkout"],
            "unconfirmed_payment": conflicts["unconfirmed_payment"],
            "provider_history": conflicts["provider_history"],
            "other_operation_same_reference": other is not None,
        }
        result["provider_history_by_provider"] = provider_history
        result["tenant_pos_history"] = await _inspect_tenant_pos_history(
            db, company_id=company_id, tenant_id=tenant_id, operation_key=key, session=session,
        )
        return result

    async with await db.client.start_session() as session:
        return await session.with_transaction(
            inspect, read_concern=ReadConcern("snapshot"), write_concern=_DURABLE,
        )


async def report_unverified(db, *, company_id, obligation_kind, obligation_id, connector_id, transaction_id, report,
                            session=None):
    key = _key(company_id, obligation_kind, obligation_id)
    if not _identifier(connector_id) or not _identifier(transaction_id) \
            or not isinstance(report, str) or report not in _REPORTS:
        raise HTTPException(400, "De status van de betaalopdracht is ongeldig.")
    identity = {"_id": key, "mode": "live", "company_id": company_id, "connector_id": connector_id,
                "transaction_id": transaction_id}
    updates = {"terminal_report": report}
    if report != "unverified_terminal_pending":
        updates["state"] = "review"
    collection = _collection(db)
    doc = await collection.find_one_and_update(
        {**identity, "state": "dispatched", "$or": [
            {"terminal_report": {"$exists": False}},
            {"terminal_report": "unverified_terminal_pending"},
        ]}, {"$set": updates}, return_document=ReturnDocument.AFTER,
        session=session,
    )
    if not doc and report != "unverified_terminal_pending":
        doc = await collection.find_one({**identity, "state": "review", "terminal_report": report}, session=session)
    if not doc:
        raise HTTPException(409, "De betaalstatus is gewijzigd of vereist controle. Start geen nieuwe betaling.")
    return _summary(doc)


async def _with_active_connector(db, *, company_id, connector_id, device_token, operation):
    if not _identifier(company_id) or not _identifier(connector_id) \
            or not isinstance(device_token, str) or not _DEVICE_TOKEN.fullmatch(device_token):
        raise HTTPException(401, "Ongeldige connectorregistratie.")
    device_hash = hashlib.sha256(device_token.encode("ascii")).hexdigest()

    async def execute(session):
        # A write, rather than a read, serializes this transaction with revocation.
        result = await db.pos_live_connectors.update_one(
            {"_id": connector_id, "company_id": company_id, "mode": "live",
             "status": "active", "device_hash": device_hash},
            {"$set": {"live_authorization_nonce": uuid.uuid4().hex}}, session=session,
        )
        if not result.matched_count:
            raise HTTPException(401, "De productieconnector is niet gekoppeld of is ingetrokken.")
        return await operation(session)

    async with await db.client.start_session() as session:
        return await session.with_transaction(execute, write_concern=_DURABLE)


async def authenticated_dispatch(db, *, device_token, company_id, connector_id, obligation_kind,
                                 obligation_id, transaction_id):
    async def execute(session):
        return await dispatch(db, company_id=company_id, connector_id=connector_id,
                              obligation_kind=obligation_kind, obligation_id=obligation_id,
                              transaction_id=transaction_id, session=session)

    return await _with_active_connector(db, company_id=company_id, connector_id=connector_id,
                                        device_token=device_token, operation=execute)


async def authenticated_inspect(db, *, device_token, company_id, connector_id, obligation_kind,
                                obligation_id, transaction_id):
    key = _key(company_id, obligation_kind, obligation_id)
    if not _identifier(transaction_id):
        raise HTTPException(400, "De transactiereferentie is ongeldig.")

    async def execute(session):
        doc = await _collection(db).find_one({
            "_id": key, "mode": "live", "company_id": company_id, "connector_id": connector_id,
            "obligation_kind": obligation_kind, "obligation_id": obligation_id, "transaction_id": transaction_id,
            "state": {"$in": ["dispatched", "review"]},
        }, session=session)
        if doc is None:
            raise HTTPException(404, "Uitgegeven POS-opdracht niet gevonden.")
        return _summary(doc)

    return await _with_active_connector(db, company_id=company_id, connector_id=connector_id,
                                        device_token=device_token, operation=execute)


async def authenticated_recovery_candidates(db, *, device_token, company_id, connector_id):
    """List bounded issued operations for this connector without changing them."""
    async def execute(session):
        rows = await _collection(db).find(
            {"company_id": company_id, "connector_id": connector_id, "mode": "live",
             "state": {"$in": ["dispatched", "review"]}},
            {"_id": 1, "company_id": 1, "connector_id": 1, "mode": 1, "state": 1,
             "obligation_kind": 1, "obligation_id": 1, "transaction_id": 1},
            session=session,
        ).sort("_id", 1).limit(_RECOVERY_CANDIDATE_LIMIT + 1).to_list(_RECOVERY_CANDIDATE_LIMIT + 1)
        candidates = []
        transactions = set()
        for row in rows[:_RECOVERY_CANDIDATE_LIMIT]:
            kind, obligation_id, transaction_id = (
                row.get("obligation_kind"), row.get("obligation_id"), row.get("transaction_id"),
            )
            if (row.get("company_id") != company_id or row.get("connector_id") != connector_id
                    or row.get("mode") != "live" or row.get("state") not in ("dispatched", "review")
                    or not isinstance(kind, str) or not _KIND.fullmatch(kind) or not _identifier(obligation_id)
                    or not isinstance(transaction_id, str)
                    or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", transaction_id)
                    or transaction_id in transactions
                    or row.get("_id") != _key(company_id, kind, obligation_id)):
                raise HTTPException(409, "Een POS-opdracht vereist controle. Start geen nieuwe betaling.")
            transactions.add(transaction_id)
            candidates.append({key: row[key] for key in (
                "company_id", "connector_id", "obligation_kind", "obligation_id", "transaction_id", "state",
            )})
        return {"operations": candidates, "truncated": len(rows) > _RECOVERY_CANDIDATE_LIMIT}

    return await _with_active_connector(db, company_id=company_id, connector_id=connector_id,
                                        device_token=device_token, operation=execute)


async def authenticated_prepared_invoices(db, *, device_token, company_id, connector_id, after=None):
    """List prepared invoice operations without authorizing or dispatching payment."""
    if after is not None and (not isinstance(after, str) or not re.fullmatch(r"[0-9a-f]{64}", after)):
        raise HTTPException(400, "De verwijzing naar de volgende pagina is ongeldig.")

    async def execute(session):
        query = {"company_id": company_id, "connector_id": connector_id, "mode": "live",
                 "state": "coordinated_not_dispatchable"}
        if after is not None:
            query["_id"] = {"$gt": after}
        rows = await _collection(db).find(
            query,
            {"_id": 1, "company_id": 1, "connector_id": 1, "mode": 1, "state": 1,
             "obligation_kind": 1, "obligation_id": 1, "tenant_id": 1, "transaction_id": 1,
             "amount_cents": 1, "currency": 1, "dispatched_at": 1, "terminal_report": 1},
            session=session,
        ).sort("_id", 1).limit(_RECOVERY_CANDIDATE_LIMIT + 1).to_list(_RECOVERY_CANDIDATE_LIMIT + 1)
        operations = []
        transactions = set()
        for row in rows[:_RECOVERY_CANDIDATE_LIMIT]:
            invoice_id, transaction_id, amount = (
                row.get("obligation_id"), row.get("transaction_id"), row.get("amount_cents"),
            )
            if (row.get("company_id") != company_id or row.get("connector_id") != connector_id
                    or row.get("mode") != "live" or row.get("state") != "coordinated_not_dispatchable"
                    or row.get("obligation_kind") != "invoice" or not _identifier(invoice_id)
                    or not _identifier(row.get("tenant_id")) or not isinstance(transaction_id, str)
                    or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", transaction_id)
                    or transaction_id in transactions or row.get("_id") != _key(company_id, "invoice", invoice_id)
                    or isinstance(amount, bool) or not isinstance(amount, int) or not 0 < amount <= _MAX_SAFE_INTEGER
                    or not isinstance(row.get("currency"), str) or row.get("currency") not in _CURRENCIES
                    or "dispatched_at" in row or "terminal_report" in row):
                raise HTTPException(409, "Een POS-voorbereiding vereist controle. Start geen betaling.")
            transactions.add(transaction_id)
            operations.append({
                "company_id": company_id, "connector_id": connector_id, "invoice_id": invoice_id,
                "tenant_id": row["tenant_id"], "transaction_id": transaction_id, "amount_cents": amount,
                "currency": row["currency"], "state": row["state"], "dispatch_allowed": False,
            })
        truncated = len(rows) > _RECOVERY_CANDIDATE_LIMIT
        return {"operations": operations, "truncated": truncated,
                "next_cursor": rows[_RECOVERY_CANDIDATE_LIMIT - 1]["_id"] if truncated else None}

    return await _with_active_connector(db, company_id=company_id, connector_id=connector_id,
                                        device_token=device_token, operation=execute)


async def authenticated_report_unverified(db, *, device_token, company_id, connector_id, obligation_kind,
                                          obligation_id, transaction_id, report):
    async def execute(session):
        return await report_unverified(db, company_id=company_id, connector_id=connector_id,
                                       obligation_kind=obligation_kind, obligation_id=obligation_id,
                                       transaction_id=transaction_id, report=report, session=session)

    return await _with_active_connector(db, company_id=company_id, connector_id=connector_id,
                                        device_token=device_token, operation=execute)
