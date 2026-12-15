"""Recoverable utility cash bookings for standalone MongoDB."""

import logging
from decimal import Decimal, InvalidOperation

from fastapi import HTTPException
from pymongo.errors import DuplicateKeyError


VISIBLE_CASH = {
    "utility_cash_state": {"$in": [None, "committed", "link_preparing", "link_cancelled"]},
    "cash_deleted": {"$ne": True},
}


def _revision_filter(bill):
    revision = bill.get("utility_revision")
    return {"utility_revision": revision if revision is not None else {"$exists": False}}


def _next_revision(bill):
    return (bill.get("utility_revision") or 0) + 1


async def effective_bills(db, company_id, bills):
    """Resolve the single-document cash commit into visible bill statuses."""
    ids = list({bill["utility_cash_id"] for bill in bills if bill.get("utility_cash_id")})
    states = {}
    if ids:
        rows = await db.kasgeld.find(
            {"company_id": company_id, "id": {"$in": ids}, "utility_cash_state": {"$exists": True}},
            {"_id": 0, "id": 1, "utility_cash_state": 1},
        ).to_list(None)
        states = {row["id"]: row["utility_cash_state"] for row in rows}
    for bill in bills:
        op_id = bill.get("utility_cash_id")
        if not op_id:
            continue
        state = states.get(op_id)
        if state is None:
            raise HTTPException(status_code=503, detail="De koppeling van een nutsrekening kan niet worden gecontroleerd.")
        if state == "committed":
            bill["status"] = "paid"
        else:
            bill["utility_cash_processing"] = True
    return bills


async def open_bills(db, company_id):
    bills = await db.utility_bills.find(
        {"company_id": company_id, "status": "open"}, {"_id": 0},
    ).sort("id", 1).to_list(None)
    bills = await effective_bills(db, company_id, bills)
    if any(bill.get("utility_cash_processing") for bill in bills):
        raise HTTPException(status_code=409, detail="Een gekoppelde kasmutatie wordt nog verwerkt. Probeer het opnieuw.")
    return [bill for bill in bills if bill["status"] == "open"]


async def _release(db, operation):
    for bill in operation["utility_bills"]:
        revision = _next_revision(bill)
        await db.utility_bills.update_one(
            {"company_id": operation["company_id"], "id": bill["id"], "$or": [
                {"utility_cash_id": operation["id"], "utility_revision": revision},
                {"utility_cash_id": {"$exists": False}, **_revision_filter(bill)},
            ]},
            {"$unset": {"utility_cash_id": ""}, "$inc": {"utility_revision": 1}},
        )


async def process(db, operation):
    """Complete or compensate an operation; concurrent replays are fenced by bill revisions."""
    key = {"_id": operation["_id"], "company_id": operation["company_id"]}
    existing = operation.get("utility_cash_existing") is True
    if existing:
        key["utility_request_id"] = operation["utility_request_id"]
    preparing = "link_preparing" if existing else "preparing"
    cancelled = "link_cancelled" if existing else "cancelled"
    if operation["utility_cash_state"] == preparing:
        for bill in operation["utility_bills"]:
            result = await db.utility_bills.update_one(
                {"company_id": operation["company_id"], "id": bill["id"], "status": "open",
                 "amount_cents": bill["amount_cents"], "utility_cash_id": {"$exists": False},
                 **_revision_filter(bill)},
                {"$set": {"utility_cash_id": operation["id"]}, "$inc": {"utility_revision": 1}},
            )
            if not result.matched_count:
                owned = await db.utility_bills.find_one({
                    "company_id": operation["company_id"], "id": bill["id"],
                    "utility_cash_id": operation["id"], "utility_revision": _next_revision(bill),
                    "status": "open", "amount_cents": bill["amount_cents"],
                }, {"_id": 1})
                if not owned:
                    await db.kasgeld.update_one(
                        {**key, "utility_cash_state": preparing},
                        {"$set": {"utility_cash_state": cancelled}},
                    )
                    break
        else:
            extra = False
            if not existing:
                all_open = await db.utility_bills.find({
                    "company_id": operation["company_id"], "status": "open",
                }, {"_id": 0}).to_list(None)
                all_open = await effective_bills(db, operation["company_id"], all_open)
                extra = any(bill["status"] == "open" and bill.get("utility_cash_id") != operation["id"]
                            for bill in all_open)
            await db.kasgeld.update_one(
                {**key, "utility_cash_state": preparing},
                {"$set": {"utility_cash_state": cancelled if extra else "committed"}},
            )
    current = await db.kasgeld.find_one(key)
    if current and current["utility_cash_state"] in ("cancelled", "link_cancelled", "reversed") and not current.get("utility_cash_cleanup_complete"):
        await _release(db, current)
        remaining = await db.utility_bills.find_one({
            "company_id": current["company_id"], "utility_cash_id": current["id"],
        }, {"_id": 1})
        if remaining:
            raise RuntimeError(f"Unable to release utility bills for cash operation {current['id']}")
        await db.kasgeld.update_one(
            {**key, "utility_cash_state": current["utility_cash_state"]},
            {"$set": {"utility_cash_cleanup_complete": True}},
        )
    return current


async def link_existing(db, company_id, entry_id, request_id, request_data, user_id, now):
    entry = await db.kasgeld.find_one({"company_id": company_id, "id": entry_id, "cash_deleted": {"$ne": True}})
    if not entry:
        raise HTTPException(status_code=404, detail="Kasuitgave niet gevonden.")
    if entry.get("utility_request_id") == request_id:
        if entry.get("utility_request") != request_data:
            raise HTTPException(status_code=409, detail="Deze aanvraag is al met andere gegevens gebruikt.")
        if entry.get("utility_cash_state") == "committed":
            return entry
        if entry.get("utility_cash_state") == "link_preparing":
            result = await process(db, entry)
            if result and result["utility_cash_state"] == "committed":
                return result
        raise HTTPException(status_code=409, detail="De koppeling is niet voltooid. Vernieuw het overzicht.")
    if entry.get("utility_cash_state") not in (None, "link_cancelled") or (
        entry.get("utility_cash_state") == "link_cancelled" and not entry.get("utility_cash_cleanup_complete")
    ):
        raise HTTPException(status_code=409, detail="Deze kasuitgave is al gekoppeld of wordt verwerkt.")
    if entry.get("type") != "out" or entry.get("currency") != "SRD":
        raise HTTPException(status_code=400, detail="Kies een bestaande kasuitgave in SRD.")
    try:
        expense = Decimal(str(entry["amount"])) * 100
        if not expense.is_finite() or expense != expense.to_integral_value() or expense <= 0:
            raise InvalidOperation
    except (KeyError, ValueError, InvalidOperation):
        raise HTTPException(status_code=409, detail="De kasuitgave heeft geen geldig bedrag.")
    if expense != request_data["expected_expense_cents"]:
        raise HTTPException(status_code=409, detail="Het bedrag van de kasuitgave is gewijzigd. Controleer opnieuw.")
    if entry.get("cash_revision") != request_data.get("expected_cash_revision"):
        raise HTTPException(status_code=409, detail="De kasuitgave is gewijzigd. Controleer opnieuw.")

    bill_ids = request_data["bill_ids"]
    bills = await db.utility_bills.find({
        "company_id": company_id, "id": {"$in": bill_ids}, "status": "open",
        "utility_cash_id": {"$exists": False},
    }, {"_id": 0}).to_list(None)
    if len(bills) != len(bill_ids):
        raise HTTPException(status_code=409, detail="Een geselecteerde rekening is gewijzigd of niet meer open.")
    if any(bill["amount_cents"] != request_data["expected_bill_cents"].get(bill["id"]) for bill in bills):
        raise HTTPException(status_code=409, detail="Een rekeningbedrag is gewijzigd. Controleer opnieuw.")
    total = sum(bill["amount_cents"] for bill in bills)
    if total != request_data["expected_total_cents"]:
        raise HTTPException(status_code=409, detail="Het totaal van de rekeningen is gewijzigd. Controleer opnieuw.")
    if total != request_data["expected_expense_cents"] and not request_data["confirm_difference"]:
        raise HTTPException(status_code=400, detail="Bevestig het verschil tussen de kasuitgave en de rekeningen.")

    previous_state = entry.get("utility_cash_state")
    claim = await db.kasgeld.find_one_and_update(
        {"_id": entry["_id"], "company_id": company_id, "type": "out", "currency": "SRD",
         "amount": entry["amount"], "utility_cash_state": previous_state, "cash_deleted": {"$ne": True},
         "cash_revision": request_data.get("expected_cash_revision"),
         **({"utility_cash_cleanup_complete": True} if previous_state == "link_cancelled" else {})},
        {"$set": {
            "utility_cash_state": "link_preparing", "utility_cash_existing": True,
            "utility_cash_cleanup_complete": False, "utility_request_id": request_id,
            "utility_request": request_data, "utility_linked_by": user_id, "utility_linked_at": now,
            "utility_link_difference_cents": request_data["expected_expense_cents"] - total,
            "utility_bills": [
                {"id": bill["id"], "amount_cents": bill["amount_cents"],
                 **({"utility_revision": bill["utility_revision"]} if "utility_revision" in bill else {})}
                for bill in bills
            ],
        }}, return_document=True,
    )
    if not claim:
        raise HTTPException(status_code=409, detail="De kasuitgave is gewijzigd of wordt al gekoppeld.")
    result = await process(db, claim)
    if not result or result["utility_cash_state"] != "committed":
        raise HTTPException(status_code=409, detail="De rekeningen zijn gewijzigd. Er is geen nieuwe kasuitgave geboekt.")
    return result


async def book(db, doc, request_id, request_data, amount_cents):
    company_id = doc["company_id"]
    request_id = str(request_id)
    operation_key = f"utility-cash:{company_id}:{request_id}"
    existing = await db.kasgeld.find_one({"_id": operation_key, "company_id": company_id})
    if not existing:
        restored = await db.kasgeld.find({
            "company_id": company_id, "utility_cash_existing": {"$ne": True},
            "utility_cash_state": {"$exists": True}, "utility_request.request_id": request_id,
        }).limit(2).to_list(2)
        if len(restored) > 1:
            raise HTTPException(status_code=409, detail="Meerdere kasmutaties hebben hetzelfde aanvraagnummer. Controleer het kasoverzicht.")
        existing = restored[0] if restored else None
    if existing:
        if existing["utility_request"] != request_data:
            raise HTTPException(status_code=409, detail="Deze kasmutatie is al met andere gegevens aangevraagd.")
        operation = existing
    else:
        bills = await open_bills(db, company_id)
        if not bills:
            raise HTTPException(status_code=400, detail="Er zijn geen openstaande nutsrekeningen.")
        total = sum(bill["amount_cents"] for bill in bills)
        if total != amount_cents:
            raise HTTPException(status_code=400, detail=f"Het bedrag moet gelijk zijn aan het openstaande totaal: SRD {total // 100},{total % 100:02d}.")
        operation = {
            **doc, "_id": operation_key,
            "utility_cash_state": "preparing", "utility_request": request_data,
            "utility_bills": [
                {"id": bill["id"], "amount_cents": bill["amount_cents"],
                 **({"utility_revision": bill["utility_revision"]} if "utility_revision" in bill else {})}
                for bill in bills
            ],
        }
        try:
            await db.kasgeld.insert_one(operation)
        except DuplicateKeyError:
            operation = await db.kasgeld.find_one({"_id": operation_key, "company_id": company_id})
            if not operation or operation["utility_request"] != request_data:
                raise HTTPException(status_code=409, detail="Deze kasmutatie is al met andere gegevens aangevraagd.")
    operation = await process(db, operation)
    if not operation or operation["utility_cash_state"] != "committed":
        raise HTTPException(status_code=409, detail="De nutsrekeningen zijn gewijzigd of de kasmutatie is teruggedraaid. Controleer het totaal en probeer opnieuw.")
    operation.pop("_id", None)
    return operation


async def reverse(db, company_id, entry_id, audit=None, expected_revision=None):
    update = {"$set": {"utility_cash_state": "reversed", "utility_cash_cleanup_complete": False}}
    if audit:
        update["$push"] = {"cash_audit": audit}
    revision = {"cash_revision": expected_revision} if audit else {}
    operation = await db.kasgeld.find_one_and_update(
        {"company_id": company_id, "id": entry_id, "utility_cash_state": "committed", **revision},
        update, return_document=True,
    )
    if not operation:
        operation = await db.kasgeld.find_one(
            {"company_id": company_id, "id": entry_id, "utility_cash_state": "reversed"},
        )
    if operation:
        await process(db, operation)
    return bool(operation)


async def recover(db):
    operations = await db.kasgeld.find({"$or": [
        {"utility_cash_state": {"$in": ["preparing", "link_preparing"]}},
        {"utility_cash_state": {"$in": ["cancelled", "link_cancelled", "reversed"]},
         "utility_cash_cleanup_complete": {"$ne": True}},
    ]}).to_list(None)
    for operation in operations:
        try:
            await process(db, operation)
        except Exception:
            logging.getLogger("uvicorn.error").exception("Herstel van gekoppelde kasmutatie %s mislukt", operation["id"])
