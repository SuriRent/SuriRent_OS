"""Reconstruct cash balances from currently available records."""

from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation

from fastapi import HTTPException
from pymongo.errors import DuplicateKeyError
from pymongo.read_concern import ReadConcern
from pymongo.write_concern import WriteConcern

from utility_cash import VISIBLE_CASH

SURINAME = timezone(timedelta(hours=-3))


def _day(value):
    if not value:
        raise HTTPException(status_code=409, detail="Een kasgegeven heeft geen datum. Het saldo kan niet betrouwbaar worden berekend.")
    try:
        if isinstance(value, str) and len(value) == 10:
            return date.fromisoformat(value)
        parsed = value if isinstance(value, datetime) else datetime.fromisoformat(value.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(SURINAME).date()
    except (TypeError, ValueError, AttributeError):
        raise HTTPException(status_code=409, detail="Een kasgegeven heeft een ongeldige datum. Het saldo kan niet betrouwbaar worden berekend.")


def _amount(value):
    try:
        result = Decimal(str(value))
        if not result.is_finite():
            raise InvalidOperation
        return result
    except (InvalidOperation, ValueError, TypeError):
        raise HTTPException(status_code=409, detail="Een kasgegeven heeft een ongeldig bedrag. Het saldo kan niet betrouwbaar worden berekend.")


def _deposit_excluded_on(row, target):
    history = row.get("cash_status_history") or []
    if not isinstance(history, list) or any(not isinstance(event, dict) for event in history):
        raise HTTPException(status_code=409, detail="De borg-kasstatus heeft geen geldige historie. Het saldo kan niet betrouwbaar worden berekend.")
    if not history:
        excluded = row.get("cash_excluded", False)
        if not isinstance(excluded, bool):
            raise HTTPException(status_code=409, detail="De borg-kasstatus is ongeldig. Het saldo kan niet betrouwbaar worden berekend.")
        if excluded:
            raise HTTPException(status_code=409, detail="De borg is uitgesloten van kasgeld, maar de wijzigingshistorie ontbreekt. Het saldo kan niet betrouwbaar worden berekend.")
        return False
    first = history[0]
    before = first.get("before_excluded")
    if not isinstance(before, bool):
        if not isinstance(first.get("excluded"), bool):
            raise HTTPException(status_code=409, detail="De borg-kasstatus heeft geen geldige historie. Het saldo kan niet betrouwbaar worden berekend.")
        before = not first["excluded"]
    if any(not isinstance(event.get("excluded"), bool) or not event.get("changed_at") for event in history):
        raise HTTPException(status_code=409, detail="Een wijziging van de borg-kasstatus is ongeldig. Het saldo kan niet betrouwbaar worden berekend.")
    excluded = before
    for event in history:
        changed_at = event.get("changed_at")
        if _day(changed_at) > target:
            break
        excluded = event["excluded"]
    return excluded


async def reconstruct(db, scope, requested_date):
    if not scope.get("company_id"):
        raise HTTPException(status_code=400, detail="Geen actief bedrijf geselecteerd.")
    try:
        target = date.fromisoformat(requested_date)
        if target.isoformat() != requested_date:
            raise ValueError
    except (ValueError, TypeError):
        raise HTTPException(status_code=400, detail="Kies een geldige datum.")

    balances = {currency: Decimal("0") for currency in ("SRD", "USD", "EUR")}

    def add(row, when, amount, sign):
        if _day(when) <= target:
            currency = row.get("currency") or "SRD"
            balances[currency] = balances.get(currency, Decimal("0")) + sign * _amount(amount)

    manual = await db.kasgeld.find({**scope, **VISIBLE_CASH}, {"_id": 0}).to_list(None)
    for row in manual:
        add(row, row.get("entry_date") or row.get("created_at"), row.get("amount"),
            1 if row.get("type") == "in" else -1)

    payments = await db.payments.find(
        {**scope, "status": "approved", "method": {"$ne": "borgverrekening"}}, {"_id": 0}
    ).to_list(None)
    for row in payments:
        add(row, row.get("paid_at") or row.get("created_at"), row.get("amount"), 1)

    deposits = await db.deposits.find(
        {**scope, "amount": {"$gt": 0}}, {"_id": 0}
    ).to_list(None)
    for row in deposits:
        if _day(row.get("created_at")) > target or _deposit_excluded_on(row, target):
            continue
        add(row, row.get("created_at"), row.get("amount"), 1)

    periods = await db.salary_periods.find({**scope, "payouts.cash_enabled": True}, {"_id": 0}).to_list(None)
    for period in periods:
        for payout in period.get("payouts", []):
            if not payout.get("cash_enabled") or payout.get("reversed") not in (True, False):
                continue
            amount = _amount(payout.get("amount_cents")) / 100
            add(period, payout.get("created_at"), amount, -1)
            if payout.get("reversed") is True:
                add(period, payout.get("reversed_at"), amount, 1)

    return {"date": target.isoformat(), "balances": {key: float(value) for key, value in balances.items()}}


async def history(db, scope, requested_date):
    target = _target_date(requested_date)
    if not scope.get("company_id"):
        raise HTTPException(status_code=400, detail="Geen actief bedrijf geselecteerd.")
    snapshots = getattr(db, "cash_balance_snapshots", None)
    snapshot = await snapshots.find_one(
        {"company_id": scope["company_id"], "snapshot_date": target.isoformat()},
        {"_id": 0, "snapshot_date": 1, "captured_at": 1, "balances": 1},
    ) if snapshots is not None else None
    if snapshot:
        return {
            "date": snapshot["snapshot_date"],
            "balances": snapshot["balances"],
            "source": "snapshot",
            "captured_at": snapshot["captured_at"],
        }
    result = await reconstruct(db, scope, requested_date)
    result["source"] = "reconstructed"
    return result


async def capture_snapshot(db, client, company_id, balance_for_scope):
    query = None
    try:
        async with await client.start_session() as session:
            async def write(session):
                nonlocal query
                captured_at = datetime.now(timezone.utc)
                snapshot_date = captured_at.astimezone(SURINAME).date().isoformat()
                query = {"company_id": company_id, "snapshot_date": snapshot_date}
                balances = await balance_for_scope({"company_id": company_id}, session=session)
                await db.cash_balance_snapshots.update_one(
                    query,
                    {"$setOnInsert": {
                        **query,
                        "captured_at": captured_at.isoformat(),
                        "balances": balances,
                    }},
                    upsert=True,
                    session=session,
                )
                return await db.cash_balance_snapshots.find_one(query, {"_id": 0}, session=session)

            return await session.with_transaction(
                write,
                read_concern=ReadConcern("snapshot"),
                write_concern=WriteConcern("majority"),
            )
    except DuplicateKeyError:
        if query is None:
            raise
        snapshot = await db.cash_balance_snapshots.find_one(query, {"_id": 0})
        if snapshot is None:
            raise
        return snapshot


def _target_date(requested_date):
    try:
        target = date.fromisoformat(requested_date)
        if target.isoformat() != requested_date:
            raise ValueError
        return target
    except (ValueError, TypeError):
        raise HTTPException(status_code=400, detail="Kies een geldige datum.")


async def recorded_source_events(db, company_id, limit=201):
    """Return recorded salary and deposit events, without inventing missing historical values."""
    events = []
    for action, timestamp, actor in (
        ("salary_payout", "created_at", "created_by"),
        ("salary_reversal", "reversed_at", "reversed_by"),
    ):
        match = {"payouts.cash_enabled": True}
        if action == "salary_reversal":
            match["payouts.reversed"] = True
        else:
            match["payouts.reversed"] = {"$in": [True, False]}
        rows = await db.salary_periods.aggregate([
            {"$match": {"company_id": company_id, "payouts.cash_enabled": True}},
            {"$unwind": "$payouts"},
            {"$match": match},
            {"$sort": {f"payouts.{timestamp}": -1}},
            {"$limit": limit},
            {"$project": {"_id": 0, "id": 1, "employee_name": 1, "currency": 1,
                          "period_month": 1, "period_year": 1, "payouts": 1}},
        ]).to_list(limit)
        for row in rows:
            payout = row["payouts"]
            events.append({
                "entry_id": f"{row['id']}:{payout['id']}", "source": "salary", "action": action,
                "at": payout.get(timestamp), "by": payout.get(actor), "by_name": payout.get(f"{actor}_name"),
                "amount": float(_amount(payout.get("amount_cents")) / 100),
                "currency": row.get("currency") or "SRD", "employee_name": row.get("employee_name"),
                "period_month": row.get("period_month"), "period_year": row.get("period_year"),
            })

    rows = await db.deposits.aggregate([
        {"$match": {"company_id": company_id, "cash_status_history.0": {"$exists": True}}},
        {"$unwind": "$cash_status_history"},
        {"$sort": {"cash_status_history.changed_at": -1}},
        {"$limit": limit},
        {"$project": {"_id": 0, "id": 1, "receipt_no": 1, "cash_status_history": 1}},
    ]).to_list(limit)
    for row in rows:
        event = row["cash_status_history"]
        excluded = event.get("excluded")
        action = ("deposit_excluded" if excluded is True else
                  "deposit_included" if excluded is False else "deposit_status_unknown")
        events.append({
            "entry_id": row["id"], "source": "deposit",
            "action": action,
            "at": event.get("changed_at"), "by": event.get("changed_by"), "by_name": event.get("changed_by_name"),
            "amount": event.get("amount"), "currency": event.get("currency"), "reference": row.get("receipt_no"),
        })
    rows = await db.deposits.aggregate([
        {"$match": {"company_id": company_id, "deposit_audit.0": {"$exists": True}}},
        {"$unwind": "$deposit_audit"},
        {"$sort": {"deposit_audit.at": -1}},
        {"$limit": limit},
        {"$project": {"_id": 0, "id": 1, "receipt_no": 1, "deposit_audit": 1}},
    ]).to_list(limit)
    for row in rows:
        event = row["deposit_audit"]
        details = event.get("after") or event.get("before") or {}
        events.append({
            "entry_id": row["id"], "source": "deposit",
            "action": event.get("action"),
            "at": event.get("at"), "by": event.get("by"), "by_name": event.get("by_name"),
            "amount": details.get("amount"), "currency": details.get("currency") or "SRD",
            "reference": details.get("receipt_no") or row.get("receipt_no"),
            "before": event.get("before"), "after": event.get("after"),
            "details": event.get("details"),
        })
    return events
