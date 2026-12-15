"""Records deposit lifecycle changes without relying on multi-document transactions."""

from datetime import datetime, timezone

from fastapi import HTTPException


def deposit_snapshot(deposit):
    fields = (
        "id", "tenant_id", "apartment_id", "amount", "currency", "method", "status",
        "receipt_no", "cash_excluded", "deduction", "deduction_damage", "deduction_arrears",
        "refund_amount", "refund_note", "amount_due", "damage_items", "arrears_items",
        "move_out", "note", "created_at", "refunded_at",
    )
    return {field: deposit[field] for field in fields if field in deposit}


def status_event(deposit, action, actor_id, actor_name, changes=None, at=None, details=None):
    after = {**deposit_snapshot(deposit), **(changes or {})}
    return {
        "action": action,
        "at": at or datetime.now(timezone.utc).isoformat(),
        "by": actor_id,
        "by_name": actor_name or "Onbekend",
        "before": deposit_snapshot(deposit),
        "after": after,
        **({"details": details} if details else {}),
    }


def created_event(deposit, actor_id=None, actor_name=None):
    return {
        "action": "deposit_created",
        "at": deposit.get("created_at") or datetime.now(timezone.utc).isoformat(),
        "by": actor_id or deposit.get("created_by"),
        "by_name": actor_name or deposit.get("created_by_name") or "Systeem",
        "before": None,
        "after": deposit_snapshot(deposit),
    }


def record_creation(deposit, actor_id=None, actor_name=None):
    deposit["deposit_audit"] = [created_event(deposit, actor_id, actor_name)]
    return deposit


async def start_deletion(db, claim_id, deposit, user):
    await db.deposit_audit.insert_one({
        "_id": claim_id,
        "id": claim_id,
        "company_id": deposit["company_id"],
        "deposit_id": deposit["id"],
        "action": "delete",
        "state": "started",
        "at": datetime.now(timezone.utc).isoformat(),
        "by": user.get("id") or user.get("sub"),
        "by_name": user.get("name") or user.get("email") or "Onbekend",
        "before": {
            **deposit_snapshot(deposit),
            "deposit_audit": deposit.get("deposit_audit") or [],
            "cash_status_history": deposit.get("cash_status_history") or [],
        },
    })


async def complete_deletion(db, claim_id, company_id):
    result = await db.deposit_audit.update_one(
        {"_id": claim_id, "company_id": company_id, "state": "started"},
        {"$set": {
            "state": "completed",
            "completed_at": datetime.now(timezone.utc).isoformat(),
        }},
    )
    if result.matched_count != 1:
        raise HTTPException(502, "De registratie van de borgverwijdering vereist controle. Probeer niet opnieuw.")


async def cancel_deletion(db, claim_id, company_id):
    result = await db.deposit_audit.update_one(
        {"_id": claim_id, "company_id": company_id, "state": "started"},
        {"$set": {
            "state": "cancelled",
            "completed_at": datetime.now(timezone.utc).isoformat(),
        }},
    )
    if result.matched_count != 1:
        raise HTTPException(502, "De registratie van de borgverwijdering vereist controle. Probeer niet opnieuw.")


def _event_entry(deposit_id, event, receipt_no=None):
    after = event.get("after") or {}
    before = event.get("before") or {}
    current = after or before
    return {
        "entry_id": deposit_id,
        "source": "deposit",
        "action": event.get("action"),
        "at": event.get("at"),
        "by": event.get("by"),
        "by_name": event.get("by_name"),
        "amount": current.get("amount"),
        "currency": current.get("currency") or "SRD",
        "reference": current.get("receipt_no") or receipt_no,
        "before": event.get("before"),
        "after": event.get("after"),
        "details": event.get("details"),
    }


def _cash_status_entry(deposit_id, event, receipt_no=None):
    excluded = event.get("excluded")
    action = ("deposit_excluded" if excluded is True else
              "deposit_included" if excluded is False else "deposit_status_unknown")
    return {
        "entry_id": deposit_id,
        "source": "deposit",
        "action": action,
        "at": event.get("changed_at"),
        "by": event.get("changed_by"),
        "by_name": event.get("changed_by_name"),
        "amount": event.get("amount"),
        "currency": event.get("currency") or "SRD",
        "reference": receipt_no,
    }


async def recorded_deletions(db, company_id, limit=201):
    rows = await db.deposit_audit.find(
        {"company_id": company_id, "action": "delete", "state": {"$ne": "cancelled"}},
        {"_id": 0},
    ).sort("at", -1).to_list(limit)
    deposit_ids = list({row.get("deposit_id") for row in rows if row.get("deposit_id")})
    active_ids = set()
    if deposit_ids:
        active = await db.deposits.find(
            {"company_id": company_id, "id": {"$in": deposit_ids}}, {"_id": 0, "id": 1}
        ).to_list(len(deposit_ids))
        active_ids = {row["id"] for row in active}
    entries = []
    replayed = set()
    for row in rows:
        deposit_id = row.get("deposit_id")
        before = row.get("before") or {}
        if deposit_id not in active_ids and deposit_id not in replayed:
            entries.extend(
                _event_entry(deposit_id, event, before.get("receipt_no"))
                for event in before.get("deposit_audit", [])
            )
            entries.extend(
                _cash_status_entry(deposit_id, event, before.get("receipt_no"))
                for event in before.get("cash_status_history", [])
            )
            if before.get("deposit_audit") or before.get("cash_status_history"):
                replayed.add(deposit_id)
        entries.append({
            "entry_id": deposit_id,
            "source": "deposit",
            "action": (
                "deposit_deleted" if row.get("state") == "completed" else "deposit_deletion_review"
            ),
            "at": row.get("at"),
            "by": row.get("by"),
            "by_name": row.get("by_name"),
            "amount": before.get("amount"),
            "currency": before.get("currency") or "SRD",
            "reference": before.get("receipt_no"),
            "before": before,
        })
    return entries
