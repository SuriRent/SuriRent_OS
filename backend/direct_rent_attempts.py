"""Durable references for direct rent provider requests."""

import asyncio
import logging
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field
from pymongo.read_concern import ReadConcern
from pymongo.write_concern import WriteConcern

_DURABLE = WriteConcern(w="majority", j=True, wtimeout=5000)
log = logging.getLogger("uvicorn.error")


class InstallmentIntent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    plan_id: str = Field(min_length=1, max_length=128)
    seq: int = Field(ge=1)
    amount_cents: int = Field(gt=0)


class BookingIntent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    plain_amount_cents: int = Field(ge=0)
    category: str = Field(min_length=1, max_length=64)
    invoice_ids: list[str] = Field(default_factory=list, max_length=60)
    plan_items: list[InstallmentIntent] = Field(default_factory=list, max_length=60)
    period_month: int | None = Field(default=None, ge=1, le=12)
    period_year: int | None = Field(default=None, ge=1900, le=9999)


async def validate_booking_intent(db, intent, *, company_id, tenant_id, currency, amount_cents):
    if intent is None:
        return None
    # This records the requested allocation and its source data; it does not authorize booking it.
    data = intent.model_dump()
    ids = data["invoice_ids"]
    plans = data["plan_items"]
    if (any(not isinstance(value, str) or not value or len(value) > 128 for value in ids)
            or len(set(ids)) != len(ids)
            or len({(item["plan_id"], item["seq"]) for item in plans}) != len(plans)
            or data["plain_amount_cents"] + sum(item["amount_cents"] for item in plans) != amount_cents
            or (ids and not data["plain_amount_cents"])):
        raise HTTPException(400, "De selectie komt niet overeen met het betaalbedrag.")
    if data["plain_amount_cents"] and data["category"] not in {
        "huur", "servicekosten", "borg", "boete", "internet", "overig", "vooruitbetaling",
    }:
        raise HTTPException(400, "De betaalcategorie is ongeldig.")
    if ids:
        invoices = await db.invoices.find(
            {"id": {"$in": ids}, "company_id": company_id, "tenant_id": tenant_id},
            {"_id": 0, "id": 1, "currency": 1, "status": 1, "archived": 1, "amount": 1,
             "amount_due": 1, "paid_amount": 1, "period_month": 1, "period_year": 1},
        ).to_list(61)
        if (len(invoices) != len(ids) or {row["id"] for row in invoices} != set(ids)
                or any((row.get("currency") or "SRD") != currency for row in invoices)):
            raise HTTPException(400, "De geselecteerde facturen zijn niet beschikbaar voor deze huurder en valuta.")
        data["invoice_snapshot"] = invoices
    plan_ids = list({item["plan_id"] for item in plans})
    if plan_ids:
        records = await db.payment_plans.find(
            {"id": {"$in": plan_ids}, "company_id": company_id, "tenant_id": tenant_id},
            {"_id": 0, "id": 1, "currency": 1, "status": 1, "invoice_ids": 1},
        ).to_list(61)
        if (len(records) != len(plan_ids) or {row["id"] for row in records} != set(plan_ids)
                or any((row.get("currency") or "SRD") != currency for row in records)):
            raise HTTPException(400, "De geselecteerde regelingen zijn niet beschikbaar voor deze huurder en valuta.")
        installments = await db.payment_plan_installments.find(
            {"$or": [{"plan_id": item["plan_id"], "sequence": item["seq"]} for item in plans]},
            {"_id": 0, "plan_id": 1, "sequence": 1, "amount": 1, "due_date": 1, "status": 1},
        ).to_list(61)
        available = [(row.get("plan_id"), row.get("sequence")) for row in installments]
        if any(available.count((item["plan_id"], item["seq"])) != 1 for item in plans):
            raise HTTPException(400, "Een geselecteerde termijn is niet beschikbaar.")
        data["plan_snapshot"] = records
        data["installment_snapshot"] = installments
    return data


async def start(db, *, provider, reference, company_id, tenant_id, method, amount_cents, currency, created_at,
                mode=None, booking_intent=None):
    intent = await validate_booking_intent(
        db, booking_intent, company_id=company_id, tenant_id=tenant_id,
        currency=currency, amount_cents=amount_cents,
    )
    attempt_id = f"{provider}:{reference}"
    await db.direct_rent_provider_attempts.with_options(write_concern=_DURABLE).insert_one({
        "_id": attempt_id, "id": attempt_id, "company_id": company_id, "tenant_id": tenant_id,
        "provider": provider, "provider_reference": reference, "method": method,
        "amount_cents": amount_cents, "currency": currency, "state": "starting", "created_at": created_at,
        **({"mode": mode} if mode else {}),
        **({"booking_intent": intent} if intent is not None else {}),
    })
    return attempt_id


async def finish(db, *, attempt_id, company_id, tenant_id, transaction_id, updated_at):
    updated = await db.direct_rent_provider_attempts.with_options(write_concern=_DURABLE).update_one(
        {"_id": attempt_id, "company_id": company_id, "tenant_id": tenant_id, "state": "starting"},
        {"$set": {"state": "created", "transaction_id": transaction_id, "updated_at": updated_at}},
    )
    if updated.matched_count != 1:
        existing = await db.direct_rent_provider_attempts.find_one({
            "_id": attempt_id, "company_id": company_id, "tenant_id": tenant_id,
            "transaction_id": transaction_id, "state": {"$in": ["created", "paid_unbooked", "completed"]},
        }, {"_id": 1})
        if not existing:
            raise HTTPException(502, "De registratie van het betaalverzoek kon niet worden bevestigd.")


async def record_unverified_uni5pay_notice(db, reference):
    await db.direct_rent_provider_attempts.with_options(write_concern=_DURABLE).update_one(
        {"_id": f"uni5pay:{reference}", "provider": "uni5pay", "provider_reference": reference,
         "state": "starting"},
        {"$set": {"unverified_paid_notification": True}},
    )


async def store_transaction(collection, transaction, *, durable):
    if durable:
        collection = collection.with_options(write_concern=_DURABLE)
    await collection.insert_one(transaction)


def _cents(value):
    try:
        amount = Decimal(str(value))
        cents = amount * 100
        if not amount.is_finite() or amount < 0 or cents != cents.to_integral_value():
            return None
        return int(cents)
    except (InvalidOperation, ValueError, TypeError):
        return None


async def check_created(db, attempt):
    from routes import company_mope, company_uni5pay, rent_checkout

    if attempt.get("auto_booking_state") == "finalizing":
        await finish_auto_booking(db, attempt)
        return
    company_id, tenant_id = attempt["company_id"], attempt["tenant_id"]
    transaction_id, provider = attempt["transaction_id"], attempt["provider"]
    if provider == "uni5pay":
        tx = await company_uni5pay._get_payment(transaction_id, company_id, tenant_id)
        reference_field = "uni5pay_transaction_id"
        actual_amount = tx.get("amount_cents")
    elif provider == "mope":
        tx = await company_mope._get_payment(transaction_id, company_id=company_id, tenant_id=tenant_id)
        if tx.get("status") == "expired":
            raise HTTPException(502, "De definitieve Mopé-betaalstatus kan niet worden bevestigd.")
        reference_field = "mope_payment_request_id"
        actual_amount = tx.get("amount_cents")
    elif provider == "stripe":
        tx = await rent_checkout._provider_tx({
            "company_id": company_id, "tenant_id": tenant_id, "provider_id": transaction_id,
            "method": attempt["method"],
        })
        reference_field = "stripe_payment_intent_id"
        actual_amount = _cents(tx.get("amount"))
    else:
        raise HTTPException(502, "Onbekende betaalprovider.")
    if (tx.get("deposit_checkout_id") or tx.get("currency") != attempt["currency"]
            or actual_amount != attempt["amount_cents"]
            or (attempt.get("mode") and tx.get("mode") != attempt["mode"])
            or (provider == "uni5pay" and f'uni5pay_{tx.get("method")}' != attempt["method"])
            or (provider == "stripe" and tx.get("method") != (
                "card" if attempt["method"] == "creditcard" else attempt["method"]))):
        raise HTTPException(502, "De betaalpoging komt niet overeen met de geregistreerde gegevens.")
    if attempt.get("provider_status") == "paid" and tx.get("status") != "paid":
        raise HTTPException(502, "De betaalprovider bevestigt de eerdere betaalstatus niet meer.")
    if attempt.get("state") == "review":
        if (attempt.get("auto_booking_state") in ("processing", "review")
                and attempt.get("review_reason") == "automatic_booking_interrupted"
                and tx.get("status") == "paid"):
            await recover_confirmed_auto_booking(db, attempt, reference_field)
        return

    now = datetime.now(timezone.utc).isoformat()
    changes = {"provider_status": tx.get("status"), "checked_at": now,
               "verification_failures": 0, "verification_state": "ok"}
    if tx.get("status") == "paid":
        payments = await db.payments.find({
            "company_id": company_id, "tenant_id": tenant_id, reference_field: transaction_id,
            "status": "approved",
        }, {"_id": 0, "amount": 1, "currency": 1}).limit(201).to_list(201)
        amounts = [_cents(payment.get("amount")) for payment in payments]
        if (len(payments) > 200 or any(amount is None for amount in amounts)
                or any(payment.get("currency") != attempt["currency"] for payment in payments)):
            changes.update({"state": "review", "review_reason": "payment_records_mismatch"})
        else:
            recorded = sum(amounts)
            changes["recorded_amount_cents"] = recorded
            changes["state"] = ("completed" if recorded == attempt["amount_cents"] else
                                "paid_unbooked" if recorded < attempt["amount_cents"]
                                and attempt.get("paid_first_seen_at") else
                                "created" if recorded < attempt["amount_cents"] else "review")
            if attempt.get("auto_booking_state") == "processing" and recorded <= attempt["amount_cents"]:
                changes["state"] = "paid_unbooked"
            elif attempt.get("auto_booking_state") == "waiting_invoice" and recorded:
                changes.update({"state": "review", "review_reason": "payment_records_mismatch"})
            if recorded < attempt["amount_cents"] and not attempt.get("paid_first_seen_at"):
                changes["paid_first_seen_at"] = now
            if recorded > attempt["amount_cents"]:
                changes["review_reason"] = "recorded_amount_exceeds_provider"
    updated = await db.direct_rent_provider_attempts.update_one(
        {"_id": attempt["_id"], "company_id": company_id, "tenant_id": tenant_id,
         "state": {"$in": ["created", "paid_unbooked"]},
         "auto_booking_state": (attempt["auto_booking_state"] if "auto_booking_state" in attempt
                                else {"$exists": False})},
        {"$set": changes},
    )
    if not updated.matched_count:
        return
    if changes.get("state") == "paid_unbooked":
        started = attempt.get("auto_booking_started_at")
        if (attempt.get("auto_booking_state") == "processing" and isinstance(started, str)
                and started < (datetime.now(timezone.utc) - timedelta(minutes=15)).isoformat()):
            if await recover_confirmed_auto_booking(db, attempt, reference_field):
                return
            await db.direct_rent_provider_attempts.update_one(
                {"_id": attempt["_id"], "company_id": company_id, "tenant_id": tenant_id,
                 "state": "paid_unbooked", "auto_booking_state": "processing",
                 "auto_booking_run_id": attempt.get("auto_booking_run_id"), "auto_booking_started_at": started},
                {"$set": {"state": "review", "review_reason": "automatic_booking_interrupted"}},
            )
            return
        if changes.get("recorded_amount_cents") == 0:
            await auto_book_invoice_attempt(db, {**attempt, **changes}, reference_field)


def matches_completed_invoice_receipt(payment, *, attempt_id, invoice_ids, amount, currency, method):
    if (not isinstance(amount, int) or isinstance(amount, bool) or amount <= 0
            or not isinstance(invoice_ids, list) or not invoice_ids
            or any(not isinstance(value, str) or not value for value in invoice_ids)
            or len(invoice_ids) != len(set(invoice_ids))):
        return False
    allocated_invoices = payment.get("allocations", [])
    selected = payment.get("invoice_ids")
    if (payment.get("status") != "approved" or payment.get("rent_checkout_id") != attempt_id
            or payment.get("currency") != currency or payment.get("method") != method
            or payment.get("category") != "huur" or _cents(payment.get("amount")) != amount
            or not payment.get("id") or not payment.get("receipt_number")
            or not isinstance(selected, list) or len(selected) != len(invoice_ids)
            or any(not isinstance(value, str) for value in selected)
            or set(selected) != set(invoice_ids)
            or not isinstance(allocated_invoices, list)
            or (payment.get("credit_remaining") is not None
                and _cents(payment["credit_remaining"]) != 0)):
        return False
    allocated = 0
    seen = set()
    for allocation in allocated_invoices:
        if not isinstance(allocation, dict):
            return False
        invoice_id = allocation.get("invoice_id")
        cents = _cents(allocation.get("amount"))
        if invoice_id not in invoice_ids or invoice_id in seen or cents is None or cents <= 0:
            return False
        seen.add(invoice_id)
        allocated += cents
    duplicate = (_cents(payment["duplicate_receipt_amount"])
                 if payment.get("duplicate_receipt_amount") is not None else 0)
    if (duplicate is None or allocated + duplicate != amount
            or (duplicate and payment.get("duplicate_receipt_state") != "review")):
        return False
    return True


async def recover_confirmed_auto_booking(db, attempt, reference_field):
    """Recover only a fully recorded direct booking; never repeat an allocation."""
    intent = attempt.get("booking_intent") or {}
    invoice_ids = intent.get("invoice_ids")
    run_id = attempt.get("auto_booking_run_id")
    started = attempt.get("auto_booking_started_at")
    amount = attempt.get("amount_cents")
    try:
        started_at = datetime.fromisoformat(started)
    except (TypeError, ValueError):
        return False
    booking_state = attempt.get("auto_booking_state")
    if (booking_state not in ("processing", "review")
            or (booking_state == "review" and (
                attempt.get("state") != "review"
                or attempt.get("review_reason") != "automatic_booking_interrupted"))
            or not isinstance(run_id, str) or not run_id
            or started_at.tzinfo is None or started_at >= datetime.now(timezone.utc) - timedelta(minutes=15)
            or intent.get("category") != "huur" or intent.get("plain_amount_cents") != amount
            or intent.get("plan_items")):
        return False
    scope = {"company_id": attempt["company_id"], "tenant_id": attempt["tenant_id"]}
    payments = await db.payments.with_options(read_concern=ReadConcern("majority")).find({
        **scope, reference_field: attempt["transaction_id"],
    }).limit(2).to_list(2)
    if len(payments) != 1 or not matches_completed_invoice_receipt(
        payments[0], attempt_id=attempt["_id"], invoice_ids=invoice_ids, amount=amount,
        currency=attempt["currency"], method=attempt["method"],
    ):
        return False
    provider = {
        "uni5pay": ("kiosk_uni5pay_payments", "id"),
        "mope": ("kiosk_mope_payments", "payment_request_id"),
        "stripe": ("kiosk_stripe_payments", "payment_intent_id"),
    }.get(attempt.get("provider"))
    if not provider:
        return False
    collection_name, id_field = provider
    provider_scope = {
        **scope, id_field: attempt["transaction_id"], "currency": attempt["currency"], "status": "paid",
        "direct_rent_attempt_id": attempt["_id"], "direct_auto_booking_attempt_id": attempt["_id"],
        "deposit_checkout_id": {"$exists": False},
    }
    if attempt["provider"] == "stripe":
        provider_scope.update({"amount": amount / 100, "booked_amount": amount / 100, "consumed": True,
                               "method": "card" if attempt["method"] == "creditcard" else attempt["method"]})
    else:
        provider_scope.update({"amount_cents": amount, "booked_amount_cents": amount})
        if attempt["provider"] == "uni5pay":
            provider_scope["method"] = attempt["method"].removeprefix("uni5pay_")
    if attempt.get("mode"):
        provider_scope["mode"] = attempt["mode"]
    if not await getattr(db, collection_name).with_options(read_concern=ReadConcern("majority")).find_one(
        provider_scope, {"_id": 1},
    ):
        return False
    state = attempt["state"]
    query = {
        **scope, "_id": attempt["_id"], "state": state, "auto_booking_state": booking_state,
        "auto_booking_run_id": run_id, "auto_booking_started_at": attempt.get("auto_booking_started_at"),
    }
    if state == "review":
        query["review_reason"] = "automatic_booking_interrupted"
    saved = await db.direct_rent_provider_attempts.with_options(write_concern=_DURABLE).update_one(
        query, {"$set": {"state": "paid_unbooked", "auto_booking_state": "finalizing",
                         "auto_booking_recovered_at": datetime.now(timezone.utc).isoformat()}},
    )
    if saved.matched_count:
        await finish_auto_booking(db, {**attempt, "state": "paid_unbooked", "auto_booking_state": "finalizing"})
    return True


async def finish_auto_booking(db, attempt):
    intent = attempt.get("booking_intent") or {}
    invoice_ids = intent.get("invoice_ids")
    run_id = attempt.get("auto_booking_run_id")
    if (not isinstance(run_id, str) or not run_id
            or not isinstance(invoice_ids, list) or not invoice_ids
            or any(not isinstance(invoice_id, str) or not invoice_id for invoice_id in invoice_ids)):
        raise RuntimeError("De factuurreserveringen van de afgeronde betaling zijn ongeldig.")
    scope = {"_id": attempt["_id"], "company_id": attempt["company_id"], "tenant_id": attempt["tenant_id"]}
    await db.invoices.with_options(write_concern=_DURABLE).update_many(
        {"company_id": attempt["company_id"], "tenant_id": attempt["tenant_id"],
         "id": {"$in": invoice_ids}, "rent_checkout_reservation": f"invoice-change:direct:{run_id}"},
        {"$unset": {"rent_checkout_reservation": "", "rent_invoice_change_started_at": "",
                    "rent_invoice_change_state": "", "rent_invoice_change_type": ""}},
    )
    completed = await db.direct_rent_provider_attempts.with_options(write_concern=_DURABLE).update_one(
        {**scope, "state": "paid_unbooked", "auto_booking_state": "finalizing", "auto_booking_run_id": run_id},
        {"$set": {"state": "completed", "auto_booking_state": "completed",
                  "recorded_amount_cents": attempt["amount_cents"]},
         "$unset": {"review_reason": ""}},
    )
    if not completed.matched_count:
        existing = await db.direct_rent_provider_attempts.find_one({
            **scope, "state": "completed", "auto_booking_state": "completed", "auto_booking_run_id": run_id,
        }, {"_id": 1})
        if not existing:
            raise RuntimeError("De afgeronde directe huurbetaling kon niet worden bevestigd.")


async def auto_book_invoice_attempt(db, attempt, reference_field):
    """Book a verified direct receipt only when its explicit invoice selection can be isolated."""
    from routes import _deps, rent_checkout

    intent = attempt.get("booking_intent") or {}
    if (attempt.get("provider") not in {"uni5pay", "mope", "stripe"}
            or intent.get("category") != "huur" or not intent.get("invoice_ids")
            or intent.get("plan_items")
            or intent.get("plain_amount_cents") != attempt.get("amount_cents")):
        return
    previous_booking_state = attempt.get("auto_booking_state")
    if previous_booking_state not in (None, "waiting_invoice"):
        return
    scope = {"_id": attempt["_id"], "company_id": attempt["company_id"], "tenant_id": attempt["tenant_id"]}
    if await db.payments.find_one({
        "company_id": attempt["company_id"], "tenant_id": attempt["tenant_id"],
        reference_field: attempt["transaction_id"],
    }, {"_id": 1}):
        return
    await rent_checkout.recover_cash_invoice_reservations(
        attempt["company_id"], attempt["tenant_id"], intent["invoice_ids"], db=db,
    )
    if await db.invoices.find_one({
        "id": {"$in": intent["invoice_ids"]}, "company_id": attempt["company_id"],
        "tenant_id": attempt["tenant_id"],
        "rent_checkout_reservation": {"$exists": True, "$nin": [None, ""]},
    }, {"_id": 1}):
        return
    run_id = str(uuid.uuid4())
    claimed = await db.direct_rent_provider_attempts.with_options(write_concern=_DURABLE).update_one(
        {**scope, "state": "paid_unbooked", "auto_booking_state": (
            "waiting_invoice" if previous_booking_state == "waiting_invoice" else {"$exists": False}
        )},
        {"$set": {"auto_booking_state": "processing", "auto_booking_run_id": run_id,
                  "auto_booking_started_at": datetime.now(timezone.utc).isoformat()}},
    )
    if not claimed.modified_count:
        return
    invoice_scope = {"company_id": attempt["company_id"], "tenant_id": attempt["tenant_id"]}
    invoices = db.invoices.with_options(write_concern=_DURABLE)
    invoice_claim_id = f"invoice-change:direct:{run_id}"
    claimed_invoices = []

    async def release_invoices():
        for invoice_id in claimed_invoices:
            released = await invoices.update_one(
                {**invoice_scope, "id": invoice_id, "rent_checkout_reservation": invoice_claim_id},
                {"$unset": {"rent_checkout_reservation": "", "rent_invoice_change_started_at": "",
                            "rent_invoice_change_state": "", "rent_invoice_change_type": ""}},
            )
            if not released.matched_count:
                raise RuntimeError(f"Factuurreservering verdwenen: {invoice_id}")

    async def mark_invoices_for_review():
        for invoice_id in claimed_invoices:
            try:
                await invoices.update_one(
                    {**invoice_scope, "id": invoice_id, "rent_checkout_reservation": invoice_claim_id},
                    {"$set": {"rent_invoice_change_state": "review"}},
                )
            except Exception:
                log.exception("Markeren directe factuurreservering mislukt: %s", invoice_id)

    collection_name, id_field = {
        "uni5pay": ("kiosk_uni5pay_payments", "id"),
        "mope": ("kiosk_mope_payments", "payment_request_id"),
        "stripe": ("kiosk_stripe_payments", "payment_intent_id"),
    }[attempt["provider"]]
    collection = getattr(db, collection_name).with_options(write_concern=_DURABLE)
    tx_scope = {
        id_field: attempt["transaction_id"], "company_id": attempt["company_id"],
        "tenant_id": attempt["tenant_id"], "currency": attempt["currency"],
        "direct_rent_attempt_id": attempt["_id"], "deposit_checkout_id": {"$exists": False},
        "direct_auto_booking_attempt_id": {"$exists": False},
    }
    if attempt["provider"] == "stripe":
        tx_scope.update({
            "status": {"$in": ["pending", "paid"]}, "amount": attempt["amount_cents"] / 100,
            "method": "card" if attempt["method"] == "creditcard" else attempt["method"],
            "consumed": False, "booked_amount": {"$in": [None, 0]},
        })
        reserve_fields = {"consumed": True, "booked_amount": attempt["amount_cents"] / 100, "status": "paid"}
    else:
        tx_scope.update({"status": "paid", "amount_cents": attempt["amount_cents"], "booked_amount_cents": 0})
        reserve_fields = {"booked_amount_cents": attempt["amount_cents"]}
    if attempt.get("mode"):
        tx_scope["mode"] = attempt["mode"]
    if attempt["provider"] == "uni5pay":
        tx_scope["method"] = attempt["method"].removeprefix("uni5pay_")
    try:
        reserved = await collection.update_one(tx_scope, {"$set": {
            **reserve_fields, "direct_auto_booking_attempt_id": attempt["_id"],
        }})
        if not reserved.modified_count:
            owned_scope = {**tx_scope, "direct_auto_booking_attempt_id": attempt["_id"], **reserve_fields}
            owned = (previous_booking_state == "waiting_invoice"
                     and await collection.find_one(owned_scope, {"_id": 1}))
            if not owned:
                if previous_booking_state == "waiting_invoice":
                    raise RuntimeError("De gereserveerde providerbetaling ontbreekt of is gewijzigd")
                await db.direct_rent_provider_attempts.update_one(
                    {**scope, "auto_booking_state": "processing", "auto_booking_run_id": run_id},
                    {"$unset": {"auto_booking_state": "", "auto_booking_run_id": "", "auto_booking_started_at": ""}},
                )
                return
        for invoice_id in sorted(set(intent["invoice_ids"])):
            claimed_invoices.append(invoice_id)
            invoice_claim = await invoices.update_one(
                {**invoice_scope, "id": invoice_id, "rent_checkout_reservation": {"$exists": False}},
                {"$set": {"rent_checkout_reservation": invoice_claim_id,
                          "rent_invoice_change_started_at": datetime.now(timezone.utc).isoformat(),
                          "rent_invoice_change_state": "reserved", "rent_invoice_change_type": "online betaling"}},
            )
            if not invoice_claim.matched_count:
                claimed_invoices.pop()
                await release_invoices()
                await db.direct_rent_provider_attempts.update_one(
                    {**scope, "auto_booking_state": "processing", "auto_booking_run_id": run_id},
                    {"$set": {"auto_booking_state": "waiting_invoice"},
                     "$unset": {"auto_booking_run_id": "", "auto_booking_started_at": ""}},
                )
                return
        payment = await _deps.book_rent_checkout({
            "id": attempt["_id"], "company_id": attempt["company_id"], "tenant_id": attempt["tenant_id"],
            "provider_id": attempt["transaction_id"], "method": attempt["method"],
            "amount_cents": attempt["amount_cents"], "currency": attempt["currency"],
            "invoice_ids": intent["invoice_ids"],
            "reservation_ids": {invoice_id: invoice_claim_id for invoice_id in claimed_invoices},
        })
        if isinstance(payment, dict) and payment.get("status") == "allocation_review":
            reviewed = await db.direct_rent_provider_attempts.with_options(write_concern=_DURABLE).update_one(
                {**scope, "state": "paid_unbooked", "auto_booking_state": "processing",
                 "auto_booking_run_id": run_id},
                {"$set": {"state": "review", "auto_booking_state": "review",
                          "review_reason": "payment_requires_allocation_review"}},
            )
            if not reviewed.matched_count:
                raise RuntimeError("De directe betaling voor controle kon niet worden vastgelegd.")
            await release_invoices()
            return
        finalizing = await db.direct_rent_provider_attempts.with_options(write_concern=_DURABLE).update_one(
            {**scope, "auto_booking_state": "processing", "auto_booking_run_id": run_id,
             "$or": [{"state": "paid_unbooked"},
                     {"state": "review", "review_reason": "automatic_booking_interrupted"}]},
            {"$set": {"state": "paid_unbooked", "auto_booking_state": "finalizing"}},
        )
        if not finalizing.matched_count:
            raise RuntimeError("De afgeronde directe huurbetaling kon niet worden vastgelegd.")
    except Exception:
        log.exception("Automatisch boeken directe huurbetaling mislukt: %s", attempt["_id"])
        await mark_invoices_for_review()
        await db.direct_rent_provider_attempts.update_one(
            {**scope, "auto_booking_state": "processing", "auto_booking_run_id": run_id},
            {"$set": {"state": "review", "auto_booking_state": "review",
                      "review_reason": "automatic_booking_interrupted"}},
        )
        return
    await finish_auto_booking(db, {**attempt, "auto_booking_state": "finalizing", "auto_booking_run_id": run_id})


async def record_check_failure(db, attempt):
    previous = attempt.get("verification_failures", 0)
    failures = previous + 1 if isinstance(previous, int) and not isinstance(previous, bool) and previous >= 0 else 1
    await db.direct_rent_provider_attempts.update_one(
        {"_id": attempt["_id"], "state": {"$in": ["created", "paid_unbooked"]}},
        {"$set": {
            "verification_failures": failures,
            "verification_state": "unavailable" if failures >= 3 else "retrying",
            "last_verification_error_at": datetime.now(timezone.utc).isoformat(),
        }},
    )


async def recover_starting(db, attempt):
    collection_name, id_field = {
        "uni5pay": ("kiosk_uni5pay_payments", "id"),
        "mope": ("kiosk_mope_payments", "payment_request_id"),
        "stripe": ("kiosk_stripe_payments", "payment_intent_id"),
    }.get(attempt["provider"], (None, None))
    if collection_name is None:
        raise HTTPException(502, "Onbekende betaalprovider.")
    collection = getattr(db, collection_name)
    records = await collection.find({
        "direct_rent_attempt_id": attempt["_id"], "company_id": attempt["company_id"],
        "tenant_id": attempt["tenant_id"],
    }, {"_id": 0}).limit(2).to_list(2)
    if not records:
        return
    if len(records) != 1:
        raise HTTPException(502, "Meerdere providerregistraties voor dezelfde betaalpoging.")
    tx = records[0]
    amount = _cents(tx.get("amount")) if attempt["provider"] == "stripe" else tx.get("amount_cents")
    if (not tx.get(id_field) or tx.get("deposit_checkout_id") or tx.get("currency") != attempt["currency"]
            or amount != attempt["amount_cents"]
            or (attempt.get("mode") and tx.get("mode") != attempt["mode"])
            or (attempt["provider"] == "uni5pay" and f'uni5pay_{tx.get("method")}' != attempt["method"])):
        raise HTTPException(502, "De bewaarde providerregistratie komt niet overeen met de betaalpoging.")
    await finish(
        db, attempt_id=attempt["_id"], company_id=attempt["company_id"], tenant_id=attempt["tenant_id"],
        transaction_id=tx[id_field], updated_at=datetime.now(timezone.utc).isoformat(),
    )


async def poll(db):
    while True:
        try:
            now = datetime.now(timezone.utc)
            interrupted = await db.direct_rent_provider_attempts.find({
                "state": "starting", "created_at": {"$lt": (now - timedelta(minutes=2)).isoformat()},
                "$or": [{"next_recovery_at": {"$exists": False}},
                        {"next_recovery_at": {"$lte": now.isoformat()}}],
            }).sort("next_recovery_at", 1).limit(5).to_list(5)
            for attempt in interrupted:
                scope = {"_id": attempt["_id"], "state": "starting", **(
                    {"next_recovery_at": attempt["next_recovery_at"]} if "next_recovery_at" in attempt
                    else {"next_recovery_at": {"$exists": False}}
                )}
                claim = await db.direct_rent_provider_attempts.update_one(
                    scope, {"$set": {"next_recovery_at": (now + timedelta(minutes=15)).isoformat()}},
                )
                if not claim.modified_count:
                    continue
                try:
                    await recover_starting(db, attempt)
                except Exception:
                    log.exception("Herstel directe huurbetaling mislukt: %s", attempt["_id"])
            due = {"$and": [
                {"$or": [{"state": {"$in": ["created", "paid_unbooked"]}},
                         {"state": "review", "auto_booking_state": {"$in": ["processing", "review"]},
                          "review_reason": "automatic_booking_interrupted"}]},
                {"$or": [{"next_check_at": {"$exists": False}}, {"next_check_at": {"$lte": now.isoformat()}}]},
            ]}
            attempts = await db.direct_rent_provider_attempts.find(due).sort("next_check_at", 1).limit(5).to_list(5)
            for attempt in attempts:
                scope = {"_id": attempt["_id"], "state": attempt["state"], **(
                    {"next_check_at": attempt["next_check_at"]} if "next_check_at" in attempt
                    else {"next_check_at": {"$exists": False}}
                )}
                claim = await db.direct_rent_provider_attempts.update_one(
                    scope, {"$set": {"next_check_at": (
                        now + timedelta(minutes=15 if attempt["state"] == "review" else 5)
                    ).isoformat()}},
                )
                if not claim.modified_count:
                    continue
                try:
                    await check_created(db, attempt)
                except Exception:
                    log.exception("Statuscontrole directe huurbetaling mislukt: %s", attempt["_id"])
                    await record_check_failure(db, attempt)
        except Exception:
            log.exception("Achtergrondcontrole directe huurbetalingen mislukt")
        await asyncio.sleep(60)
