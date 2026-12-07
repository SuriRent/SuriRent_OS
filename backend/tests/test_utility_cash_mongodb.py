"""Standalone MongoDB tests for utility cash bookings; uses an isolated loopback server."""

import asyncio
import os
import uuid
from urllib.parse import urlsplit
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from fastapi import HTTPException
from motor.motor_asyncio import AsyncIOMotorClient

import utility_cash


@pytest_asyncio.fixture
async def database():
    url = os.environ.get("UTILITY_TEST_MONGO_URL")
    if not url:
        pytest.skip("Set UTILITY_TEST_MONGO_URL to an isolated local MongoDB instance")
    address = urlsplit(url)
    if address.scheme != "mongodb" or address.hostname not in ("127.0.0.1", "localhost", "::1") or not address.port:
        pytest.fail("UTILITY_TEST_MONGO_URL must be an explicitly ported loopback MongoDB instance")
    client = AsyncIOMotorClient(url, serverSelectionTimeoutMS=3000)
    name = "utility_cash_test_" + uuid.uuid4().hex
    try:
        await client.admin.command("ping")
        yield client[name]
    finally:
        await client.drop_database(name)
        client.close()


async def seed(db):
    await db.utility_bills.insert_many([
        {"id": "a", "company_id": "one", "status": "open", "amount_cents": 125},
        {"id": "b", "company_id": "one", "status": "open", "amount_cents": 275},
        {"id": "paid", "company_id": "one", "status": "paid", "amount_cents": 900},
        {"id": "other", "company_id": "two", "status": "open", "amount_cents": 1000},
    ])


def doc():
    return {"id": str(uuid.uuid4()), "company_id": "one", "type": "out", "amount": 4,
            "currency": "SRD", "category": "nutsvoorzieningen", "description": "Nuts"}


async def visible(db, company="one"):
    bills = await db.utility_bills.find({"company_id": company}, {"_id": 0}).sort("id", 1).to_list(None)
    return {bill["id"]: bill for bill in await utility_cash.effective_bills(db, company, bills)}


@pytest.mark.asyncio
async def test_exact_total_and_reversal_preserve_other_bills(database):
    await seed(database)
    request = str(uuid.uuid4())
    with pytest.raises(HTTPException):
        await utility_cash.book(database, doc(), request, {"amount": 3.99}, 399)
    assert await database.kasgeld.count_documents({}) == 0
    result = await utility_cash.book(database, doc(), request, {"amount": 4}, 400)
    entry_id = result["id"]
    assert result["utility_cash_state"] == "committed"
    assert {key: bill["status"] for key, bill in (await visible(database)).items()} == {
        "a": "paid", "b": "paid", "paid": "paid",
    }
    assert (await visible(database, "two"))["other"]["status"] == "open"
    assert await utility_cash.open_bills(database, "one") == []
    assert await utility_cash.reverse(database, "one", entry_id)
    assert {key: bill["status"] for key, bill in (await visible(database)).items()} == {
        "a": "open", "b": "open", "paid": "paid",
    }
    assert await database.kasgeld.count_documents({**utility_cash.VISIBLE_CASH}) == 0
    assert await utility_cash.reverse(database, "one", entry_id)
    with pytest.raises(HTTPException):
        await utility_cash.book(database, doc(), request, {"amount": 4}, 400)


@pytest.mark.asyncio
async def test_concurrent_requests_never_book_the_same_bill_twice(database):
    await seed(database)
    ids = [str(uuid.uuid4()) for _ in range(2)]

    async def attempt(request_id):
        try:
            return await utility_cash.book(database, doc(), request_id, {"amount": 4}, 400)
        except HTTPException as error:
            assert error.status_code in (400, 409)
            return None

    await asyncio.gather(*(attempt(request_id) for request_id in ids))
    await utility_cash.recover(database)
    committed = await database.kasgeld.find({"utility_cash_state": "committed"}).to_list(None)
    assert len(committed) <= 1
    bills = await visible(database)
    if committed:
        assert all(bills[bill]["status"] == "paid" for bill in ("a", "b"))
    else:
        assert all(bills[bill]["status"] == "open" for bill in ("a", "b"))


@pytest.mark.asyncio
async def test_recovery_completes_partial_booking_and_idempotent_retry(database):
    await seed(database)
    request = str(uuid.uuid4())
    bills = await utility_cash.open_bills(database, "one")
    operation = {
        **doc(), "_id": f"utility-cash:one:{request}", "id": request,
        "utility_cash_state": "preparing", "utility_request": {"amount": 4},
        "utility_bills": [{"id": b["id"], "amount_cents": b["amount_cents"]} for b in bills],
    }
    await database.kasgeld.insert_one(operation)
    await database.utility_bills.update_one(
        {"id": "a"}, {"$set": {"utility_cash_id": request}, "$inc": {"utility_revision": 1}},
    )
    with pytest.raises(HTTPException):
        await utility_cash.open_bills(database, "one")
    await utility_cash.recover(database)
    first, second = await asyncio.gather(*[
        utility_cash.book(database, doc(), request, {"amount": 4}, 400) for _ in range(2)
    ])
    assert first["id"] == second["id"] == request
    assert await database.kasgeld.count_documents({**utility_cash.VISIBLE_CASH}) == 1
    statuses = await visible(database)
    assert all(statuses[bill]["status"] == "paid" for bill in ("a", "b"))
    with pytest.raises(HTTPException):
        await utility_cash.book(database, doc(), request, {"amount": 5}, 500)


@pytest.mark.asyncio
async def test_booking_recovers_after_interrupted_bill_reservation(database):
    await seed(database)
    request = str(uuid.uuid4())

    class InterruptedBills:
        def __init__(self, collection):
            self.collection = collection
            self.updates = 0

        def __getattr__(self, name):
            return getattr(self.collection, name)

        async def update_one(self, *args, **kwargs):
            self.updates += 1
            if self.updates == 2:
                raise RuntimeError("interrupted")
            return await self.collection.update_one(*args, **kwargs)

    class InterruptedDatabase:
        utility_bills = InterruptedBills(database.utility_bills)
        kasgeld = database.kasgeld

    with pytest.raises(RuntimeError):
        await utility_cash.book(InterruptedDatabase(), doc(), request, {"amount": 4}, 400)
    assert await database.kasgeld.count_documents({**utility_cash.VISIBLE_CASH}) == 0
    await utility_cash.recover(database)
    result = await utility_cash.book(database, doc(), request, {"amount": 4}, 400)
    assert result["utility_cash_state"] == "committed"
    assert all(item["status"] == "paid" for item in (await visible(database)).values())


@pytest.mark.asyncio
async def test_failed_reservation_fences_late_replays_and_recovery(database):
    await seed(database)
    request = str(uuid.uuid4())
    bills = await utility_cash.open_bills(database, "one")
    operation = {
        **doc(), "_id": f"utility-cash:one:{request}", "id": request,
        "utility_cash_state": "preparing", "utility_request": {"amount": 4},
        "utility_bills": [{"id": b["id"], "amount_cents": b["amount_cents"]} for b in bills],
    }
    await database.kasgeld.insert_one(operation)
    await database.utility_bills.update_one({"id": "b"}, {"$set": {"amount_cents": 300}, "$inc": {"utility_revision": 1}})
    result = await utility_cash.process(database, operation)
    assert result["utility_cash_state"] == "cancelled"
    await utility_cash.process(database, operation)
    await utility_cash.recover(database)
    assert await database.utility_bills.count_documents({"utility_cash_id": request}) == 0
    assert await database.kasgeld.count_documents({**utility_cash.VISIBLE_CASH}) == 0
    assert (await visible(database))["a"]["status"] == "open"


@pytest.mark.asyncio
async def test_new_bill_during_booking_cancels_the_snapshot(database):
    await seed(database)
    request = str(uuid.uuid4())
    bills = await utility_cash.open_bills(database, "one")
    operation = {
        **doc(), "_id": f"utility-cash:one:{request}", "id": request,
        "utility_cash_state": "preparing", "utility_request": {"amount": 4},
        "utility_bills": [{"id": b["id"], "amount_cents": b["amount_cents"]} for b in bills],
    }
    await database.kasgeld.insert_one(operation)
    await database.utility_bills.insert_one({"id": "new", "company_id": "one", "status": "open", "amount_cents": 10})
    result = await utility_cash.process(database, operation)
    assert result["utility_cash_state"] == "cancelled"
    assert await database.utility_bills.count_documents({"utility_cash_id": request}) == 0
    assert len(await utility_cash.open_bills(database, "one")) == 3


@pytest.mark.asyncio
async def test_reversal_recovery_does_not_reopen_later_manual_payment(database, monkeypatch):
    await seed(database)
    request = str(uuid.uuid4())
    result = await utility_cash.book(database, doc(), request, {"amount": 4}, 400)
    entry_id = result["id"]
    release = utility_cash._release
    monkeypatch.setattr(utility_cash, "_release", AsyncMock(side_effect=RuntimeError("interrupted")))
    with pytest.raises(RuntimeError):
        await utility_cash.reverse(database, "one", entry_id)
    assert await database.kasgeld.count_documents({**utility_cash.VISIBLE_CASH}) == 0
    monkeypatch.setattr(utility_cash, "_release", release)
    await utility_cash.recover(database)
    await database.utility_bills.update_one(
        {"id": "a", "company_id": "one", "utility_cash_id": {"$exists": False}},
        {"$set": {"status": "paid"}, "$inc": {"utility_revision": 1}},
    )
    await utility_cash.reverse(database, "one", entry_id)
    assert (await visible(database))["a"]["status"] == "paid"
    assert (await visible(database))["b"]["status"] == "open"


@pytest.mark.asyncio
async def test_cash_routes_and_manual_bill_guards(database, monkeypatch):
    import httpx
    import server

    await seed(database)
    monkeypatch.setattr(server, "db", database)
    monkeypatch.setattr(server, "_notify_kiosk_employees", AsyncMock())
    monkeypatch.setattr(server, "_notify_company_admins", AsyncMock())
    user = {"id": "admin", "name": "Admin", "role": "admin", "active_company_id": "one"}
    monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user, lambda: user)
    monkeypatch.setitem(server.app.dependency_overrides, server.get_kiosk_session, lambda: {"company_id": "one"})
    transport = httpx.ASGITransport(app=server.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as api:
        total = await api.get("/api/kiosk/kasgeld/utility-total")
        assert total.status_code == 200 and total.json() == {"count": 2, "total_cents": "400"}
        request = str(uuid.uuid4())
        payload = {"type": "out", "amount": 4, "currency": "USD", "category": "nutsvoorzieningen",
                   "description": "Rekeningen", "request_id": request}
        assert (await api.post("/api/kiosk/kasgeld", json=payload)).status_code == 400
        payload["currency"] = "SRD"
        payload["amount"] = 3.99
        assert (await api.post("/api/kiosk/kasgeld", json=payload)).status_code == 400
        assert await database.kasgeld.count_documents({}) == 0
        payload["amount"] = 4
        created = await api.post("/api/kiosk/kasgeld", json=payload)
        assert created.status_code == 200, created.text
        assert created.json()["utility_linked"] is True
        entry_id = created.json()["id"]
        assert (await api.post("/api/kiosk/kasgeld", json=payload)).json()["id"] == entry_id
        assert (await api.get("/api/kasgeld/balance")).json()["SRD"] == -4
        overview = await api.get("/api/utility-orders")
        assert overview.status_code == 200, overview.text
        assert {bill["id"]: bill["status"] for bill in overview.json()["bills"]}["a"] == "paid"
        assert (await api.put("/api/utility-orders/bills/a/paid", json={"paid": False})).status_code == 409
        assert (await api.put(f"/api/kasgeld/{entry_id}", json={**payload, "amount": 5})).status_code == 409
        await asyncio.sleep(0)
        assert server._notify_company_admins.await_count == 1
        user["active_company_id"] = "two"
        other = await api.post("/api/kasgeld", json={**payload, "amount": 10})
        assert other.status_code == 200 and other.json()["id"] != entry_id
        user["active_company_id"] = "one"
        assert (await api.delete(f"/api/kasgeld/{entry_id}")).status_code == 200
        assert (await api.get("/api/kasgeld/balance")).json()["SRD"] == 0
        assert (await api.get("/api/kasgeld/utility-total")).json() == {"count": 2, "total_cents": "400"}
        assert (await visible(database, "two"))["other"]["status"] == "paid"
        user["active_company_id"] = "two"
        assert (await api.get("/api/kasgeld/balance")).json()["SRD"] == -10
        user["active_company_id"] = "one"
        manual = await api.post("/api/kasgeld", json={
            "type": "out", "amount": 2, "currency": "USD", "category": "overige_kosten", "description": "Overig",
        })
        assert manual.status_code == 200 and manual.json()["utility_linked"] is False
