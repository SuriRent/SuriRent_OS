"""Separate subscription invoices, preserving historical cumulative records."""

from datetime import datetime, timedelta, timezone
from contextlib import asynccontextmanager
from uuid import uuid4

from pymongo.errors import DuplicateKeyError

from saas_billing_calendar import (
    invoice_covers_period, invoice_fully_covers_period, saas_invoice_overdue_at, saas_next_renewal,
)

MERGED_STATUSES = {"merged", "superseded", "cancelled", "void", "archived"}

async def apply_scheduled_plan_change(db, company: dict, now: datetime) -> dict:
    effective_at = company.get("pending_plan_effective_at")
    target = company.get("pending_plan")
    if not effective_at or not target:
        return company
    starts = datetime.fromisoformat(str(effective_at).replace("Z", "+00:00"))
    if starts.tzinfo is None:
        starts = starts.replace(tzinfo=timezone.utc)
    if starts > now:
        return company
    result = await db.companies.update_one(
        {"id": company["id"], "pending_plan": target, "pending_plan_effective_at": effective_at},
        {"$set": {
            "plan": target, "plan_changed_at": now.isoformat(),
            "billing_previous_plan": company_plan_for_period(company, starts - timedelta(days=1)),
            "billing_plan_effective_at": starts.isoformat(),
        }, "$unset": {
            "pending_plan": "", "pending_plan_effective_at": "",
            "pending_invoice_id": "", "pending_charge_key": "",
        }},
    )
    if result.modified_count:
        await db.audit_log.insert_one({
            "id": str(uuid4()), "type": "scheduled_plan_change",
            "company_id": company["id"], "from_plan": company.get("plan"),
            "to_plan": target, "effective_at": starts.isoformat(), "at": now.isoformat(),
        })
    updated = await db.companies.find_one({"id": company["id"]}, {"_id": 0})
    if not updated:
        raise ValueError("Het bedrijf is verwijderd tijdens de pakketwijziging.")
    return updated


def company_plan_for_period(company: dict, period_start: datetime) -> str:
    started_at = company.get("billing_plan_effective_at")
    previous = company.get("billing_previous_plan")
    if started_at and previous:
        starts = datetime.fromisoformat(str(started_at).replace("Z", "+00:00"))
        if starts.tzinfo is None:
            starts = starts.replace(tzinfo=timezone.utc)
        if period_start < starts:
            return previous
    return company.get("plan") or "starter"


class InvoiceOperationConflict(ValueError):
    pass


@asynccontextmanager
async def invoice_financial_operation(db, invoice_ids: list[str], *, deleting: bool = False):
    """Serialize deletion and financial writes across workers without MongoDB transactions."""
    operation_id = uuid4().hex
    attempted = []
    try:
        for invoice_id in sorted(set(invoice_ids)):
            query = {"id": invoice_id, "financial_operation_id": {"$exists": False}}
            if not deleting:
                query["deletion_pending"] = {"$ne": True}
                query["financial_cleanup_pending"] = {"$exists": False}
            attempted.append(invoice_id)
            result = await db.subscription_invoices.update_one(
                query, {"$set": {"financial_operation_id": operation_id}},
            )
            if result.matched_count != 1:
                raise InvoiceOperationConflict(
                    "De factuur is verwijderd of wordt momenteel verwerkt. Vernieuw het overzicht en probeer opnieuw."
                )
        yield
    finally:
        for invoice_id in attempted:
            await db.subscription_invoices.update_one(
                {"id": invoice_id, "financial_operation_id": operation_id},
                {"$unset": {"financial_operation_id": ""}},
            )


async def register_invoice_financial_activity(db, invoice_ids: list[str]) -> None:
    """Reserve each invoice before creating any financial references or contacting a provider."""
    for invoice_id in dict.fromkeys(invoice_ids):
        result = await db.subscription_invoices.update_one(
            {"id": invoice_id, "status": {"$nin": [*MERGED_STATUSES, "paid"]},
             "deletion_pending": {"$ne": True}, "financial_cleanup_pending": {"$exists": False}},
            {"$set": {"financial_activity": True}},
        )
        if result.matched_count != 1:
            raise ValueError("De factuur is verwijderd of niet meer betaalbaar. Vernieuw het overzicht.")


def _period_entry(invoice: dict, charge_key: str) -> dict:
    return {
        "charge_key": charge_key,
        "amount": float(invoice.get("amount") or 0),
        "currency": (invoice.get("currency") or "SRD").upper(),
        "period_start": invoice.get("period_start"),
        "period_end": invoice.get("period_end"),
        "kind": invoice.get("kind") or "subscription",
        "note": invoice.get("note") or "",
        "plan": invoice.get("plan"),
        "installment_seq": invoice.get("installment_seq"),
        "installment_total": invoice.get("installment_total"),
        "due_date": invoice.get("due_date"),
        "saas_plan_id": invoice.get("saas_plan_id"),
        "billing_cycle": invoice.get("billing_cycle"),
        "next_invoice_at": invoice.get("next_invoice_at"),
        "price_difference": invoice.get("price_difference"),
    }


def _subscription_period_key(invoice: dict) -> str | None:
    if invoice.get("kind", "subscription") != "subscription":
        return None
    try:
        start = datetime.fromisoformat(str(invoice["period_start"]).replace("Z", "+00:00"))
        end = datetime.fromisoformat(str(invoice["period_end"]).replace("Z", "+00:00"))
    except (KeyError, TypeError, ValueError):
        return None
    if (start.year, start.month) == (end.year, end.month):
        return f"subscription:{start:%Y-%m}"
    return f"subscription:{start.date().isoformat()}:{end.date().isoformat()}"


async def find_open_company_invoice(db, company_id: str) -> dict | None:
    """Select the oldest outstanding invoice without modifying any invoices."""
    return await db.subscription_invoices.find_one(
        {"company_id": company_id, "merged_into_invoice_id": {"$exists": False},
         "status": {"$in": ["open", "overdue"]}},
        {"_id": 0}, sort=[("created_at", 1)],
    )


async def find_company_invoice_for_period(
    db, company_id: str, period_start: datetime, period_end: datetime | None, *, fully: bool = False,
) -> dict | None:
    if period_end is None:
        return None
    check = invoice_fully_covers_period if fully else invoice_covers_period
    invoices = await db.subscription_invoices.find(
        {"company_id": company_id, "merged_into_invoice_id": {"$exists": False},
         "status": {"$nin": list(MERGED_STATUSES)}}, {"_id": 0},
    ).to_list(1000)
    return next((invoice for invoice in invoices if check(invoice, period_start, period_end)), None)


async def activate_company_after_saas_payment(
    db, company_id: str, now: datetime, get_plan, *,
    plan_in_payment: str | None = None, invoice: dict | None = None,
) -> None:
    company = await db.companies.find_one({"id": company_id}, {"_id": 0}) or {}
    company = await apply_scheduled_plan_change(db, company, now)
    pending = company.get("pending_plan")
    pending_invoice = company.get("pending_invoice_id")
    apply_pending = bool(
        pending and pending != company.get("plan")
        and not company.get("pending_plan_effective_at")
        and (
            (invoice and pending_invoice == invoice.get("id"))
            or (not invoice and not pending_invoice and plan_in_payment == pending)
        )
    )
    target_plan = pending if apply_pending else (company.get("plan") or plan_in_payment)
    plan = await get_plan(target_plan) if target_plan else None
    prorated_upgrade = bool(apply_pending and invoice and invoice.get("price_difference") is not None)
    renews_at = (
        None if str((plan or {}).get("interval") or "month").lower() in {"lifetime", "once"}
        else saas_next_renewal(plan, invoice, now)
    )
    outstanding = await db.subscription_invoices.find(
        {"company_id": company_id, "status": {"$in": ["open", "overdue"]},
         "merged_into_invoice_id": {"$exists": False}}, {"_id": 0},
    ).to_list(1000)
    overdue_dates = []
    for other in outstanding:
        balance = float(other.get("balance_due", float(other.get("amount") or 0) - float(other.get("paid_amount") or 0)))
        overdue_at = saas_invoice_overdue_at(other)
        if balance > 0 and overdue_at and overdue_at <= now:
            overdue_dates.append(overdue_at)
    update = {
        "billing_status": "expired" if overdue_dates else "active",
        "subscription_started_at": company.get("subscription_started_at") or now.isoformat(),
    }
    unset = {} if overdue_dates else {"expired_at": "", "billing_overdue_restricted_at": ""}
    if overdue_dates:
        update["expired_at"] = company.get("expired_at") or min(overdue_dates).isoformat()
    if renews_at and not prorated_upgrade:
        current = company.get("subscription_renews_at")
        current_date = datetime.fromisoformat(str(current).replace("Z", "+00:00")) if current else None
        if current_date and current_date.tzinfo is None:
            current_date = current_date.replace(tzinfo=timezone.utc)
        if not current_date or renews_at > current_date:
            update["subscription_renews_at"] = renews_at.isoformat()
    elif apply_pending and not prorated_upgrade and not renews_at:
        unset["subscription_renews_at"] = ""
    if apply_pending:
        if prorated_upgrade:
            period_start = datetime.fromisoformat(str(invoice["period_start"]).replace("Z", "+00:00"))
            period_end = datetime.fromisoformat(str(invoice["period_end"]).replace("Z", "+00:00"))
            if period_start.tzinfo is None:
                period_start = period_start.replace(tzinfo=timezone.utc)
            if period_end.tzinfo is None:
                period_end = period_end.replace(tzinfo=timezone.utc)
            update.update({
                "billing_previous_plan": company_plan_for_period(company, period_start),
                "billing_plan_effective_at": (period_end + timedelta(days=1)).isoformat(),
            })
        update.update({
            "plan": pending, "pending_plan": None, "pending_invoice_id": None,
            "pending_charge_key": None, "plan_changed_at": now.isoformat(),
        })
    elif company.get("billing_status") == "pending_payment" and (
        not pending_invoice or (invoice and pending_invoice == invoice.get("id"))
    ):
        update["pending_invoice_id"] = None
    update_doc = {"$set": update}
    if unset:
        update_doc["$unset"] = unset
    await db.companies.update_one({"id": company_id}, update_doc)


async def apply_saas_plan_payment(
    db,
    invoice_id: str,
    amount: float,
    plan_id: str | None = None,
    installment_seq: int | None = None,
) -> None:
    """Apply a payment only to schedules belonging to its selected invoice."""
    query = {"invoice_id": invoice_id}
    if plan_id:
        query["id"] = plan_id
    plans = await db.saas_payment_plans.find(query, {"_id": 0}).sort("created_at", 1).to_list(1000)
    remaining = round(float(amount), 2)
    if plan_id and installment_seq is not None:
        plans = [plan for plan in plans if plan.get("id") == plan_id]
    for plan in plans:
        schedule = list(plan.get("schedule") or [])
        terms = sorted(schedule, key=lambda term: term.get("seq") or 0)
        if plan_id and installment_seq is not None:
            terms = [term for term in terms if term.get("seq") == installment_seq]
        for term in terms:
            due = round(max(float(term.get("amount") or 0) - float(term.get("paid_amount") or 0), 0), 2)
            if due <= 0 or remaining <= 0:
                continue
            applied = min(due, remaining)
            term["paid_amount"] = round(float(term.get("paid_amount") or 0) + applied, 2)
            term["status"] = "paid" if term["paid_amount"] >= float(term.get("amount") or 0) else "open"
            remaining = round(remaining - applied, 2)
        await db.saas_payment_plans.update_one(
            {"id": plan["id"]}, {"$set": {"schedule": schedule}},
        )


async def remove_unpaid_invoice_charge(db, invoice_id: str, charge_key: str) -> dict | None:
    invoice = await db.subscription_invoices.find_one({"id": invoice_id}, {"_id": 0})
    if not invoice:
        return None
    async with invoice_financial_operation(db, [invoice_id]):
        invoice = await db.subscription_invoices.find_one({"id": invoice_id}, {"_id": 0})
        if invoice.get("invoice_schema") != "period":
            raise ValueError(
                "Deze pakketwijziging staat op een historische factuur. "
                "Laat de beheerder deze eerst afhandelen; de historische factuur wordt niet aangepast."
            )
        if charge_key not in (invoice.get("charge_keys") or []):
            raise ValueError("De factuurregel voor deze pakketwijziging is niet gevonden.")
        paid_amount = float(invoice.get("paid_amount") or 0)
        if paid_amount > 0:
            raise ValueError("De pakketwijziging kan niet worden geannuleerd omdat er al op is betaald.")
        result = await db.subscription_invoices.update_one(
            {"id": invoice_id, "paid_amount": 0, "status": {"$in": ["open", "overdue"]}},
            {"$set": {"status": "cancelled", "balance_due": 0}, "$unset": {"charge_key": ""}},
        )
        if result.modified_count != 1:
            raise ValueError("De factuur is ondertussen gewijzigd. Vernieuw het overzicht voordat u annuleert.")
    return await db.subscription_invoices.find_one({"id": invoice_id}, {"_id": 0})


async def append_company_invoice_charge(db, invoice: dict, charge_key: str) -> tuple[dict, bool]:
    """Issue a separate invoice once; never append charges to an existing invoice."""
    currency = (invoice.get("currency") or "SRD").upper()
    amount = round(float(invoice.get("amount") or 0), 2)
    if amount <= 0:
        raise ValueError("Het factuurbedrag moet groter zijn dan nul.")
    subscription_key = (
        _subscription_period_key(invoice)
        if charge_key.startswith(("subscription:", "manual:", "activation:")) else None
    )
    key = subscription_key or charge_key
    query = {"company_id": invoice["company_id"], "invoice_schema": "period", "charge_key": key}
    existing = await db.subscription_invoices.find_one(query, {"_id": 0})
    if existing:
        return existing, False

    # A billed legacy month must not be charged again after the transition.
    historical = await db.subscription_invoices.find(
        {"company_id": invoice["company_id"], "invoice_schema": {"$ne": "period"},
         "merged_into_invoice_id": {"$exists": False}, "status": {"$nin": list(MERGED_STATUSES)}},
        {"_id": 0},
    ).to_list(1000)
    for previous in historical:
        entries = previous.get("charge_history") or [previous]
        if charge_key in (previous.get("charge_keys") or []) or any(
            entry.get("charge_key") == charge_key
            or (subscription_key and _subscription_period_key(entry) == subscription_key)
            for entry in entries
        ):
            return previous, False

    new_invoice = {
        **invoice,
        "invoice_schema": "period",
        "invoice_number": invoice.get("invoice_number") or f"INV-{invoice['id'][:8].upper()}",
        "amount": amount,
        "currency": currency,
        "master_invoice": False,
        "paid_amount": 0,
        "balance_due": amount,
        "charge_key": key,
        "charge_keys": [charge_key],
        "charge_history": [_period_entry(invoice, charge_key)],
    }
    try:
        await db.subscription_invoices.insert_one(new_invoice)
    except DuplicateKeyError:
        existing = await db.subscription_invoices.find_one(query, {"_id": 0})
        if not existing:
            raise
        return existing, False
    new_invoice.pop("_id", None)
    return new_invoice, True


async def update_invoice_paid_amount(db, invoice_id: str, amount: float) -> dict | None:
    """Apply a payment only to its invoice and derive the remaining balance."""
    if amount <= 0:
        raise ValueError("Het betaalbedrag moet groter zijn dan nul.")
    invoice = await db.subscription_invoices.find_one_and_update(
        {"id": invoice_id},
        [{"$set": {
            "paid_amount": {"$round": [{"$add": [{"$ifNull": ["$paid_amount", 0]}, amount]}, 2]},
        }}, {"$set": {
            "balance_due": {"$max": [{"$subtract": ["$amount", "$paid_amount"]}, 0]},
            "status": {"$cond": [
                {"$gte": ["$paid_amount", "$amount"]}, "paid",
                {"$cond": [{"$eq": ["$status", "overdue"]}, "overdue", "open"]},
            ]},
        }}],
        projection={"_id": 0},
        return_document=True,
    )
    return invoice
