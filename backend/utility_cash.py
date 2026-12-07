"""Recoverable utility cash bookings for standalone MongoDB."""

import logging

from fastapi import HTTPException
from pymongo.errors import DuplicateKeyError


VISIBLE_CASH = {"utility_cash_state": {"$in": [None, "committed"]}}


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
    if operation["utility_cash_state"] == "preparing":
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
                        {**key, "utility_cash_state": "preparing"},
                        {"$set": {"utility_cash_state": "cancelled"}},
                    )
                    break
        else:
            all_open = await db.utility_bills.find({
                "company_id": operation["company_id"], "status": "open",
            }, {"_id": 0}).to_list(None)
            all_open = await effective_bills(db, operation["company_id"], all_open)
            extra = any(bill["status"] == "open" and bill.get("utility_cash_id") != operation["id"]
                        for bill in all_open)
            await db.kasgeld.update_one(
                {**key, "utility_cash_state": "preparing"},
                {"$set": {"utility_cash_state": "cancelled" if extra else "committed"}},
            )
    current = await db.kasgeld.find_one(key)
    if current and current["utility_cash_state"] in ("cancelled", "reversed") and not current.get("utility_cash_cleanup_complete"):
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


async def book(db, doc, request_id, request_data, amount_cents):
    company_id = doc["company_id"]
    operation_key = f"utility-cash:{company_id}:{request_id}"
    existing = await db.kasgeld.find_one({"_id": operation_key, "company_id": company_id})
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


async def reverse(db, company_id, entry_id):
    operation = await db.kasgeld.find_one_and_update(
        {"company_id": company_id, "id": entry_id, "utility_cash_state": "committed"},
        {"$set": {"utility_cash_state": "reversed", "utility_cash_cleanup_complete": False}}, return_document=True,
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
        {"utility_cash_state": "preparing"},
        {"utility_cash_state": {"$in": ["cancelled", "reversed"]},
         "utility_cash_cleanup_complete": {"$ne": True}},
    ]}).to_list(None)
    for operation in operations:
        try:
            await process(db, operation)
        except Exception:
            logging.getLogger("uvicorn.error").exception("Herstel van gekoppelde kasmutatie %s mislukt", operation["id"])
