from datetime import datetime, timedelta, timezone
import logging
from math import ceil

from saas_billing_calendar import saas_invoice_overdue_at


TRIAL_GRACE_DAYS = 7
SUBSCRIPTION_GRACE_DAYS = 7


def _parse_datetime(value):
    if not value:
        return None
    try:
        parsed = value if isinstance(value, datetime) else datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


async def oldest_overdue_invoice_at(db, company_id, now):
    oldest = None
    cursor = db.subscription_invoices.find({
        "company_id": company_id,
        "status": {"$in": ["open", "overdue"]},
        "merged_into_invoice_id": {"$exists": False},
    }, {"_id": 0, "id": 1, "amount": 1, "balance_due": 1, "paid_amount": 1,
        "due_date": 1, "period_end": 1})
    async for invoice in cursor:
        try:
            balance = float(invoice.get("balance_due", float(invoice.get("amount") or 0) - float(invoice.get("paid_amount") or 0)))
            overdue_at = saas_invoice_overdue_at(invoice)
        except (TypeError, ValueError):
            logging.getLogger(__name__).exception("Invalid subscription invoice %s", invoice.get("id"))
            continue
        if balance > 0 and overdue_at and overdue_at <= now and (oldest is None or overdue_at < oldest):
            oldest = overdue_at
    return oldest


def billing_access_state(company, now=None, overdue_at=None):
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    now = now.astimezone(timezone.utc)

    trial_ends_at = _parse_datetime(company.get("trial_ends_at"))
    expiry_at = _parse_datetime(company.get("expired_at"))
    status = str(company.get("billing_status") or ("trial" if trial_ends_at else "active")).lower()
    pending_payment = status == "pending_payment"

    if (
        company.get("trial_requires_consent")
        and not company.get("subscription_started_at")
        and status in {"trial", "expired", "active", "cancelled"}
        and trial_ends_at
        and trial_ends_at <= now
    ):
        return {
            "status": "expired",
            "trial_choice_required": True,
            "access_restricted": True,
            "grace_period_days": 0,
            "grace_days_left": 0,
            "restricted_at": trial_ends_at.isoformat(),
            "overdue_at": None,
        }

    if status == "trial" and trial_ends_at and trial_ends_at <= now:
        status = "expired"

    overdue_at = _parse_datetime(overdue_at)
    if overdue_at and overdue_at <= now and status in {"active", "expired", "past_due"}:
        status = "past_due"
        anchor = overdue_at
    else:
        if status in {"expired", "past_due"} and company.get("subscription_started_at"):
            status = "active"
        anchor = trial_ends_at or expiry_at
    grace_days = SUBSCRIPTION_GRACE_DAYS if status == "past_due" else TRIAL_GRACE_DAYS
    restricted_at = (
        anchor + timedelta(days=grace_days)
        if anchor and (status == "expired" or (status == "past_due" and overdue_at))
        else None
    )
    locked_at = _parse_datetime(company.get("billing_overdue_restricted_at"))
    if status == "past_due" and overdue_at and locked_at:
        restricted_at = locked_at
    restricted = pending_payment or bool(restricted_at and now >= restricted_at)
    grace_days_left = (
        max(0, ceil((restricted_at - now).total_seconds() / 86400))
        if restricted_at and not restricted
        else 0
    )

    return {
        "status": status,
        "access_restricted": restricted,
        "grace_period_days": grace_days,
        "grace_days_left": grace_days_left,
        "restricted_at": restricted_at.isoformat() if restricted_at else None,
        "overdue_at": overdue_at.isoformat() if overdue_at and overdue_at <= now else None,
    }


async def company_billing_access(db, company, now):
    overdue_at = await oldest_overdue_invoice_at(db, company["id"], now)
    access = billing_access_state(company, now, overdue_at)
    marker = company.get("billing_overdue_restricted_at")
    if access["status"] == "past_due" and access["access_restricted"] and not marker:
        await db.companies.update_one(
            {"id": company["id"], "billing_overdue_restricted_at": {"$exists": False}},
            {"$set": {"billing_overdue_restricted_at": access["restricted_at"]}},
        )
        current = await db.companies.find_one(
            {"id": company["id"]}, {"_id": 0, "billing_overdue_restricted_at": 1},
        ) or {}
        marker = current.get("billing_overdue_restricted_at")
        overdue_at = await oldest_overdue_invoice_at(db, company["id"], now)
        if not overdue_at and marker:
            await db.companies.update_one(
                {"id": company["id"], "billing_overdue_restricted_at": marker},
                {"$unset": {"billing_overdue_restricted_at": ""}},
            )
            marker = None
        access = billing_access_state({**company, "billing_overdue_restricted_at": marker}, now, overdue_at)
    elif not overdue_at and marker:
        await db.companies.update_one(
            {"id": company["id"], "billing_overdue_restricted_at": marker},
            {"$unset": {"billing_overdue_restricted_at": ""}},
        )
    return access
