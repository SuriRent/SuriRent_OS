"""Records payment corrections without relying on multi-document transactions."""

from datetime import datetime, timezone

from fastapi import HTTPException


def payment_snapshot(payment):
    fields = (
        "id", "amount", "currency", "method", "status", "paid_at", "created_at",
        "receipt_number", "category", "tenant_id", "invoice_id", "invoice_number", "invoice_ids",
        "allocations", "plan_items", "credit_remaining", "credit_origin", "credit_applied_at",
        "credit_application_state", "credit_application_started_at", "credit_application_invoice_id",
        "pos_terminal_operation_id",
    )
    return {field: payment[field] for field in fields if field in payment}


def status_event(payment, action, actor_id, actor_name, after_status, details=None, changes=None):
    after = {**payment_snapshot(payment), **(changes or {}), "status": after_status}
    return {
        "action": action,
        "at": datetime.now(timezone.utc).isoformat(),
        "by": actor_id,
        "by_name": actor_name or "Onbekend",
        "before": payment_snapshot(payment),
        "after": after,
        **({"details": details} if details else {}),
    }


def created_event(payment, actor_id, actor_name):
    return {
        "action": "payment_created",
        "at": datetime.now(timezone.utc).isoformat(),
        "by": actor_id,
        "by_name": actor_name or "Onbekend",
        "before": None,
        "after": payment_snapshot(payment),
    }


def record_creation(payment, actor_id=None, actor_name=None):
    payment["payment_audit"] = [created_event(
        payment,
        actor_id or payment.get("approved_by_user_id") or payment.get("kiosk_employee_id"),
        actor_name or payment.get("approved_by") or payment.get("kiosk_employee_name") or "Systeem",
    )]
    return payment


async def start_correction(db, claim_id, payment, user, action, details):
    event = {
        "_id": claim_id,
        "id": claim_id,
        "company_id": payment["company_id"],
        "payment_id": payment["id"],
        "action": action,
        "state": "started",
        "at": datetime.now(timezone.utc).isoformat(),
        "by": user.get("id") or user.get("sub"),
        "by_name": user.get("name") or user.get("email") or "Onbekend",
        "details": details,
        "before": {
            **payment_snapshot(payment),
            "payment_audit": payment.get("payment_audit") or [],
        },
    }
    await db.payment_audit.insert_one(event)


async def complete_correction(db, claim_id, company_id, report, after=None):
    result = await db.payment_audit.update_one(
        {"_id": claim_id, "company_id": company_id, "state": "started"},
        {"$set": {
            "state": "completed",
            "completed_at": datetime.now(timezone.utc).isoformat(),
            "report": report,
            "after": payment_snapshot(after) if after is not None else None,
        }},
    )
    if result.matched_count != 1:
        raise HTTPException(502, "De registratie van de betalingscorrectie vereist controle. Probeer niet opnieuw.")


async def recorded_corrections(db, company_id, limit=201):
    rows = await db.payment_audit.find(
        {"company_id": company_id, "action": {"$in": ["delete", "reassign"]}}, {"_id": 0}
    ).sort("at", -1).to_list(limit)
    payment_ids = list({row.get("payment_id") for row in rows if row.get("payment_id")})
    active_payment_ids = set()
    if payment_ids:
        active_payments = await db.payments.find(
            {"company_id": company_id, "id": {"$in": payment_ids}}, {"_id": 0, "id": 1}
        ).to_list(len(payment_ids))
        active_payment_ids = {payment["id"] for payment in active_payments}
    entries = []
    archived_event_payments = set()
    for row in rows:
        before = row.get("before") or {}
        payment_id = row.get("payment_id")
        if payment_id not in active_payment_ids and payment_id not in archived_event_payments:
            entries.extend({
                "entry_id": payment_id,
                "source": "payment",
                "action": event.get("action"),
                "at": event.get("at"),
                "by": event.get("by"),
                "by_name": event.get("by_name"),
                "before": event.get("before"),
                "after": event.get("after"),
                "details": event.get("details"),
            } for event in before.get("payment_audit", []))
            if before.get("payment_audit"):
                archived_event_payments.add(payment_id)
        entries.append({
            "entry_id": payment_id,
            "source": "payment",
            "action": (
                "payment_deleted" if row.get("action") == "delete" and row.get("state") == "completed" else
                "payment_deletion_review" if row.get("action") == "delete" else
                "payment_reassigned" if row.get("state") == "completed" else "payment_reassignment_review"
            ),
            "at": row.get("at"),
            "by": row.get("by"),
            "by_name": row.get("by_name"),
            "before": before,
            "after": row.get("after"),
            "details": row.get("details"),
        })
    return entries


async def recorded_payment_events(db, company_id, limit=201):
    payments = await db.payments.find(
        {"company_id": company_id, "payment_audit.0": {"$exists": True}},
        {"_id": 0, "id": 1, "payment_audit": 1, "created_at": 1},
    ).sort("created_at", -1).to_list(limit)
    entries = []
    for payment in payments:
        for event in payment.get("payment_audit", []):
            entries.append({
                "entry_id": payment["id"],
                "source": "payment",
                "action": event.get("action"),
                "at": event.get("at"),
                "by": event.get("by"),
                "by_name": event.get("by_name"),
                "before": event.get("before"),
                "after": event.get("after"),
                "details": event.get("details"),
            })
    return entries[:limit]
