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
async def test_audited_utility_reversal_rejects_stale_cash_revision(database):
    await database.kasgeld.insert_one({
        "id": "expense", "company_id": "one", "utility_cash_state": "committed",
        "cash_revision": 2, "utility_bills": [],
    })
    audit = {"action": "delete", "before": {"amount": 5}}
    assert not await utility_cash.reverse(database, "one", "expense", audit=audit, expected_revision=1)
    entry = await database.kasgeld.find_one({"id": "expense"})
    assert entry["utility_cash_state"] == "committed"
    assert "cash_audit" not in entry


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


@pytest.mark.asyncio
async def test_restored_utility_booking_does_not_repeat_on_same_request(database):
    await seed(database)
    request = str(uuid.uuid4())
    request_data = {"request_id": request, "amount": 4}
    await database.kasgeld.insert_one({
        "id": "restored", "company_id": "one", "type": "out", "amount": 4, "currency": "SRD",
        "utility_cash_state": "committed", "utility_request": request_data, "utility_bills": [],
    })
    doc = {"id": "new", "company_id": "one", "type": "out", "amount": 4, "currency": "SRD"}
    result = await utility_cash.book(database, doc, request, request_data, 400)
    assert result["id"] == "restored"
    assert await database.kasgeld.count_documents(utility_cash.VISIBLE_CASH) == 1
    with pytest.raises(HTTPException) as error:
        await utility_cash.book(database, doc, request, {**request_data, "amount": 5}, 400)
    assert error.value.status_code == 409
    statuses = await visible(database)
    assert all(statuses[bill]["status"] == "open" for bill in ("a", "b"))


@pytest.mark.asyncio
async def test_link_existing_expense_requires_explicit_difference_and_preserves_balance(database):
    await seed(database)
    await database.kasgeld.insert_one({
        "id": "expense", "company_id": "one", "type": "out", "amount": 4.50,
        "currency": "SRD", "category": "overig", "description": "Eerder betaald",
    })
    request = str(uuid.uuid4())
    data = {"bill_ids": ["a", "b"], "expected_expense_cents": 450,
            "expected_total_cents": 400, "confirm_difference": False, "expected_bill_cents": {"a": 125, "b": 275}}
    with pytest.raises(HTTPException) as error:
        await utility_cash.link_existing(database, "one", "expense", request, data, "admin", "2026-12-14")
    assert error.value.status_code == 400
    data["confirm_difference"] = True
    result = await utility_cash.link_existing(database, "one", "expense", request, data, "admin", "2026-12-14")
    assert result["utility_link_difference_cents"] == 50
    assert result["amount"] == 4.50
    assert await database.kasgeld.count_documents(utility_cash.VISIBLE_CASH) == 1
    statuses = await visible(database)
    assert all(statuses[bill]["status"] == "paid" for bill in ("a", "b"))
    again = await utility_cash.link_existing(database, "one", "expense", request, data, "admin", "2026-12-14")
    assert again["id"] == "expense"
    with pytest.raises(HTTPException):
        await utility_cash.link_existing(database, "one", "expense", request, {**data, "confirm_difference": False}, "admin", "2026-12-14")
    assert await utility_cash.reverse(database, "one", "expense")
    statuses = await visible(database)
    assert all(statuses[bill]["status"] == "open" for bill in ("a", "b"))


@pytest.mark.asyncio
async def test_link_existing_recovery_preserves_expense_during_interruption(database, monkeypatch):
    await seed(database)
    await database.kasgeld.insert_one({
        "id": "expense", "company_id": "one", "type": "out", "amount": 4,
        "currency": "SRD", "description": "Betaald",
    })
    data = {"bill_ids": ["a", "b"], "expected_expense_cents": 400,
            "expected_total_cents": 400, "confirm_difference": False, "expected_bill_cents": {"a": 125, "b": 275}}
    original = utility_cash.process
    monkeypatch.setattr(utility_cash, "process", AsyncMock(side_effect=RuntimeError("interrupted")))
    with pytest.raises(RuntimeError):
        await utility_cash.link_existing(database, "one", "expense", str(uuid.uuid4()), data, "admin", "2026-12-14")
    assert await database.kasgeld.count_documents(utility_cash.VISIBLE_CASH) == 1
    monkeypatch.setattr(utility_cash, "process", original)
    await utility_cash.recover(database)
    assert await database.kasgeld.count_documents(utility_cash.VISIBLE_CASH) == 1
    statuses = await visible(database)
    assert all(statuses[bill]["status"] == "paid" for bill in ("a", "b"))


@pytest.mark.asyncio
async def test_link_existing_rejects_stale_values_and_other_company(database):
    await seed(database)
    await database.kasgeld.insert_one({
        "id": "expense", "company_id": "one", "type": "out", "amount": 4,
        "currency": "SRD", "description": "Betaald",
    })
    data = {"bill_ids": ["a", "b"], "expected_expense_cents": 500,
            "expected_total_cents": 400, "confirm_difference": True, "expected_bill_cents": {"a": 125, "b": 275}}
    with pytest.raises(HTTPException) as error:
        await utility_cash.link_existing(database, "one", "expense", str(uuid.uuid4()), data, "admin", "2026-12-14")
    assert error.value.status_code == 409
    with pytest.raises(HTTPException) as error:
        await utility_cash.link_existing(database, "two", "expense", str(uuid.uuid4()), data, "admin", "2026-12-14")
    assert error.value.status_code == 404
    statuses = await visible(database)
    assert all(statuses[bill]["status"] == "open" for bill in ("a", "b"))


@pytest.mark.asyncio
async def test_link_rejects_changed_cash_or_individual_bills_even_when_total_matches(database):
    await seed(database)
    await database.kasgeld.insert_one({
        "id": "expense", "company_id": "one", "type": "out", "amount": 4,
        "currency": "SRD", "description": "Betaald", "cash_revision": 1,
    })
    data = {"bill_ids": ["a", "b"], "expected_expense_cents": 400, "expected_total_cents": 400,
            "expected_bill_cents": {"a": 125, "b": 275}, "expected_cash_revision": 0,
            "confirm_difference": False}
    with pytest.raises(HTTPException) as error:
        await utility_cash.link_existing(database, "one", "expense", str(uuid.uuid4()), data, "admin", "2026-12-14")
    assert error.value.status_code == 409
    data["expected_cash_revision"] = 1
    await database.utility_bills.update_one({"id": "a", "company_id": "one"}, {"$set": {"amount_cents": 150}})
    await database.utility_bills.update_one({"id": "b", "company_id": "one"}, {"$set": {"amount_cents": 250}})
    with pytest.raises(HTTPException) as error:
        await utility_cash.link_existing(database, "one", "expense", str(uuid.uuid4()), data, "admin", "2026-12-14")
    assert error.value.status_code == 409
    assert await database.kasgeld.count_documents(utility_cash.VISIBLE_CASH) == 1
    statuses = await visible(database)
    assert all(statuses[bill]["status"] == "open" for bill in ("a", "b"))


@pytest.mark.asyncio
async def test_link_failed_reservation_releases_bills_and_allows_new_attempt(database, monkeypatch):
    await seed(database)
    await database.kasgeld.insert_one({
        "id": "expense", "company_id": "one", "type": "out", "amount": 4,
        "currency": "SRD", "description": "Betaald",
    })
    data = {"bill_ids": ["a", "b"], "expected_expense_cents": 400, "expected_total_cents": 400,
            "expected_bill_cents": {"a": 125, "b": 275}, "confirm_difference": False}
    original = utility_cash.process

    async def interrupt_reservation(db, operation):
        await db.utility_bills.update_one({"company_id": "one", "id": "b"}, {"$set": {"status": "paid"}})
        return await original(db, operation)

    monkeypatch.setattr(utility_cash, "process", interrupt_reservation)
    with pytest.raises(HTTPException) as error:
        await utility_cash.link_existing(database, "one", "expense", str(uuid.uuid4()), data, "admin", "2026-12-14")
    assert error.value.status_code == 409
    entry = await database.kasgeld.find_one({"id": "expense", "company_id": "one"})
    assert entry["utility_cash_state"] == "link_cancelled" and entry["utility_cash_cleanup_complete"]
    assert await database.utility_bills.count_documents({"utility_cash_id": "expense"}) == 0
    assert await database.kasgeld.count_documents(utility_cash.VISIBLE_CASH) == 1
    await database.utility_bills.update_one({"company_id": "one", "id": "b"}, {"$set": {"status": "open"}})
    monkeypatch.setattr(utility_cash, "process", original)
    result = await utility_cash.link_existing(database, "one", "expense", str(uuid.uuid4()), data, "admin", "2026-12-14")
    assert result["utility_cash_state"] == "committed"


@pytest.mark.asyncio
async def test_link_existing_rejects_concurrent_link_of_same_bill(database):
    await seed(database)
    await database.kasgeld.insert_many([
        {"id": eid, "company_id": "one", "type": "out", "amount": 4,
         "currency": "SRD", "description": "Betaald"} for eid in ("one", "two")
    ])
    data = {"bill_ids": ["a", "b"], "expected_expense_cents": 400,
            "expected_total_cents": 400, "confirm_difference": False, "expected_bill_cents": {"a": 125, "b": 275}}

    async def attempt(entry):
        try:
            return await utility_cash.link_existing(database, "one", entry, str(uuid.uuid4()), data, "admin", "2026-12-14")
        except HTTPException as error:
            assert error.status_code == 409
            return None

    results = await asyncio.gather(attempt("one"), attempt("two"))
    await utility_cash.recover(database)
    assert sum(result is not None for result in results) <= 1
    assert await database.kasgeld.count_documents(utility_cash.VISIBLE_CASH) == 2
    committed = await database.kasgeld.find({"utility_cash_state": "committed"}).to_list(None)
    assert len(committed) <= 1
    statuses = await visible(database)
    assert all(statuses[bill]["status"] == ("paid" if committed else "open") for bill in ("a", "b"))


@pytest.mark.asyncio
async def test_link_existing_routes_require_admin_and_preserve_balance(database, monkeypatch):
    import httpx
    import server

    await seed(database)
    await database.kasgeld.insert_one({
        "id": "expense", "company_id": "one", "type": "out", "amount": 4.50,
        "currency": "SRD", "description": "Betaald", "created_at": "2026-12-01",
    })
    monkeypatch.setattr(server, "db", database)
    user = {"id": "admin", "role": "admin", "active_company_id": "one"}
    monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user, lambda: user)
    transport = httpx.ASGITransport(app=server.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as api:
        payload = {"request_id": str(uuid.uuid4()), "entry_id": "expense", "bill_ids": ["a", "b"],
                   "expected_expense_cents": 450, "expected_total_cents": 400, "confirm_difference": True,
                   "expected_bill_cents": {"a": 125, "b": 275}}
        user["role"] = "boekhouder"
        assert (await api.get("/api/utility-orders/cash-candidates")).status_code == 403
        assert (await api.post("/api/utility-orders/link-existing-cash", json=payload)).status_code == 403
        user["role"] = "admin"
        user["staff"] = True
        assert (await api.post("/api/utility-orders/link-existing-cash", json=payload)).status_code == 403
        user["staff"] = False
        assert len((await api.get("/api/utility-orders/cash-candidates")).json()) == 1
        before = (await api.get("/api/kasgeld/balance")).json()
        response = await api.post("/api/utility-orders/link-existing-cash", json=payload)
        assert response.status_code == 200, response.text
        assert response.json()["difference_cents"] == 50
        assert (await api.get("/api/kasgeld/balance")).json() == before
        assert (await api.post("/api/utility-orders/link-existing-cash", json=payload)).status_code == 200
        assert (await api.get("/api/utility-orders/cash-candidates")).json() == []


@pytest.mark.asyncio
async def test_manual_edit_and_delete_cannot_race_a_pending_link(database, monkeypatch):
    import httpx
    import server

    await seed(database)
    await database.kasgeld.insert_one({
        "id": "expense", "company_id": "one", "type": "out", "amount": 4,
        "currency": "SRD", "category": "overig", "description": "Betaald",
    })
    monkeypatch.setattr(server, "db", database)
    user = {"id": "admin", "role": "admin", "active_company_id": "one"}
    monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user, lambda: user)
    original = utility_cash.process
    transport = httpx.ASGITransport(app=server.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as api:
        async def edit_while_linking(db, operation):
            update = await api.put("/api/kasgeld/expense", json={
                "type": "out", "amount": 5, "currency": "SRD", "category": "overig", "description": "Nieuw",
            })
            assert update.status_code == 409
            assert (await api.delete("/api/kasgeld/expense")).status_code == 409
            return await original(db, operation)

        monkeypatch.setattr(utility_cash, "process", edit_while_linking)
        payload = {"request_id": str(uuid.uuid4()), "entry_id": "expense", "bill_ids": ["a", "b"],
                   "expected_expense_cents": 400, "expected_total_cents": 400,
                   "expected_bill_cents": {"a": 125, "b": 275}, "confirm_difference": False}
        response = await api.post("/api/utility-orders/link-existing-cash", json=payload)
        assert response.status_code == 200, response.text
        assert (await api.get("/api/kasgeld/balance")).json()["SRD"] == -4


@pytest.mark.asyncio
async def test_manual_cash_creation_is_audited(database, monkeypatch):
    import httpx
    import server

    monkeypatch.setattr(server, "db", database)
    user = {"id": "admin", "name": "Beheerder", "role": "admin", "active_company_id": "one"}
    monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user, lambda: user)
    transport = httpx.ASGITransport(app=server.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as api:
        response = await api.post("/api/kasgeld", json={
            "type": "in", "amount": 1, "currency": "SRD",
            "category": "overig", "description": "Testinleg",
        })
        assert response.status_code == 200, response.text
        entry = await database.kasgeld.find_one({"id": response.json()["id"]}, {"_id": 0})
        assert entry["cash_audit"] == [{
            "action": "create", "at": entry["created_at"], "by": "admin", "by_name": "Beheerder",
            "after": {
                "type": "in", "amount": 1, "currency": "SRD", "description": "Testinleg",
                "category": "overig", "entry_date": entry["entry_date"],
            },
        }]
        history = (await api.get("/api/kasgeld/audit")).json()["items"]
        assert history[0]["action"] == "create"
        assert history[0]["after"]["description"] == "Testinleg"


@pytest.mark.asyncio
async def test_manual_cash_edits_and_deletes_are_audited_without_affecting_balance(database, monkeypatch):
    import httpx
    import server

    await database.kasgeld.insert_one({
        "id": "expense", "company_id": "one", "type": "out", "amount": 10,
        "currency": "SRD", "category": "overig", "description": "Oud",
        "created_at": "2026-12-01T12:00:00+00:00",
    })
    monkeypatch.setattr(server, "db", database)
    user = {"id": "admin", "name": "Beheerder", "role": "admin", "active_company_id": "one"}
    monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user, lambda: user)
    transport = httpx.ASGITransport(app=server.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as api:
        payload = {"type": "out", "amount": 12, "currency": "SRD", "category": "overig",
                   "description": "Nieuw", "entry_date": "2026-12-02"}
        response = await api.put("/api/kasgeld/expense", json=payload)
        assert response.status_code == 200, response.text
        assert (await api.get("/api/kasgeld/balance")).json()["SRD"] == -12
        history = (await api.get("/api/kasgeld/audit")).json()["items"]
        assert history[0]["before"]["amount"] == 10
        assert history[0]["after"]["amount"] == 12
        assert history[0]["by"] == "admin"
        assert (await api.delete("/api/kasgeld/expense")).status_code == 200
        assert (await api.get("/api/kasgeld/balance")).json()["SRD"] == 0
        assert await database.kasgeld.count_documents({"id": "expense", "cash_deleted": True}) == 1
        assert (await api.get("/api/kasgeld")).json() == []
        assert (await api.get("/api/utility-orders/cash-candidates")).json() == []
        assert (await api.post("/api/utility-orders/link-existing-cash", json={
            "request_id": str(uuid.uuid4()), "entry_id": "expense", "bill_ids": ["a"],
            "expected_expense_cents": 1200, "expected_total_cents": 125,
            "expected_bill_cents": {"a": 125}, "confirm_difference": True,
        })).status_code == 404
        history = (await api.get("/api/kasgeld/audit")).json()["items"]
        assert [event["action"] for event in history] == ["delete", "update"]
        assert history[0]["before"]["description"] == "Nieuw"
        await database.kasgeld.update_one({"id": "expense"}, {"$set": {"description": "Later gewijzigd"}})
        history = (await api.get("/api/kasgeld/audit")).json()["items"]
        assert history[0]["before"]["description"] == "Nieuw"
        user["active_company_id"] = "two"
        assert (await api.get("/api/kasgeld/audit")).json()["items"] == []
        user["active_company_id"] = "one"
        user["staff"] = True
        assert (await api.get("/api/kasgeld/audit")).status_code == 403


@pytest.mark.asyncio
async def test_manual_deposit_creation_stores_actor_and_amount_audit(database, monkeypatch):
    import httpx
    import server

    await database.tenants.insert_one({
        "id": "creation-tenant", "company_id": "one", "name": "Huurder",
        "deposit_required": False,
    })
    monkeypatch.setattr(server, "db", database)
    monkeypatch.setattr(server, "_notify_deposit", AsyncMock())
    user = {"id": "admin", "name": "Beheerder", "role": "admin", "active_company_id": "one"}
    monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user, lambda: user)
    transport = httpx.ASGITransport(app=server.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as api:
        response = await api.post("/api/deposits", json={
            "tenant_id": "creation-tenant", "amount": 1250, "currency": "SRD",
        })

    assert response.status_code == 200, response.text
    deposit = await database.deposits.find_one({"id": response.json()["id"]}, {"_id": 0})
    assert deposit["deposit_audit"][0]["action"] == "deposit_created"
    assert deposit["deposit_audit"][0]["by"] == "admin"
    assert deposit["deposit_audit"][0]["by_name"] == "Beheerder"
    assert deposit["deposit_audit"][0]["after"]["amount"] == 1250


@pytest.mark.asyncio
async def test_cash_audit_shows_recorded_salary_and_deposit_events(database, monkeypatch):
    import httpx
    import server

    await database.deposits.insert_many([
        {"id": "deposit", "company_id": "one", "tenant_id": "tenant", "amount": 17000, "currency": "SRD",
         "status": "held", "created_at": "2026-01-01",
         "deposit_audit": [{"action": "deposit_created", "at": "2026-01-01", "by_name": "Oud",
                            "after": {"amount": 17000, "currency": "SRD", "receipt_no": "BB001"}}],
         "cash_status_history": [{"excluded": False, "changed_at": "2026-01-01", "changed_by_name": "Oud"}]},
        {"id": "other", "company_id": "two", "amount": 999, "currency": "SRD",
         "cash_status_history": [{"excluded": True, "changed_at": "2026-12-01"}]},
    ])
    await database.salary_periods.insert_many([
        {"id": "period", "company_id": "one", "employee_name": "Medewerker", "currency": "SRD",
         "period_month": 12, "period_year": 2026, "payouts": [
             {"id": "payout", "amount_cents": 12500, "cash_enabled": True, "reversed": True,
              "created_at": "2026-12-01", "created_by_name": "Betaler",
              "reversed_at": "2026-12-02", "reversed_by_name": "Beheerder"},
             {"id": "not-cash", "amount_cents": 5000, "cash_enabled": False, "reversed": False,
              "created_at": "2026-12-03"},
         ]},
        {"id": "other-period", "company_id": "two", "currency": "SRD", "payouts": [
            {"id": "other-payout", "amount_cents": 1, "cash_enabled": True, "reversed": False,
             "created_at": "2026-12-04"},
        ]},
    ])
    monkeypatch.setattr(server, "db", database)
    user = {"id": "admin", "name": "Beheerder", "role": "admin", "active_company_id": "one"}
    monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user, lambda: user)
    transport = httpx.ASGITransport(app=server.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as api:
        response = await api.put("/api/deposits/deposit/cash-status", json={"excluded": True})
        assert response.status_code == 200, response.text
        await database.deposits.update_one({"id": "deposit"}, {"$set": {"amount": 18000}})
        response = await api.get("/api/kasgeld/audit")
        assert response.status_code == 200, response.text
        events = response.json()["items"]
        assert len(events) == 5
        by_action = {event["action"]: event for event in events}
        assert by_action["salary_payout"]["amount"] == 125
        assert by_action["salary_payout"]["by_name"] == "Betaler"
        assert by_action["salary_reversal"]["by_name"] == "Beheerder"
        assert by_action["deposit_excluded"]["amount"] == 17000
        assert by_action["deposit_included"]["amount"] is None
        assert by_action["deposit_created"]["amount"] == 17000
        assert by_action["deposit_created"]["reference"] == "BB001"

        await database.deposits.insert_one({
            "id": "deleted-deposit", "company_id": "one", "tenant_id": "tenant", "amount": 250,
            "currency": "SRD", "receipt_no": "BB002", "status": "held", "created_at": "2026-12-05",
            "deposit_audit": [{"action": "deposit_created", "at": "2026-12-05", "by_name": "Kas",
                               "after": {"amount": 250, "currency": "SRD", "receipt_no": "BB002"}}],
            "cash_status_history": [{"excluded": True, "before_excluded": False,
                                     "changed_at": "2026-12-05T12:00:00Z", "changed_by_name": "Admin",
                                     "amount": 250, "currency": "SRD"}],
        })
        deleted = await api.delete("/api/deposits/deleted-deposit")
        assert deleted.status_code == 200, deleted.text
        assert await database.deposits.find_one({"id": "deleted-deposit"}) is None
        events = (await api.get("/api/kasgeld/audit")).json()["items"]
        deleted_events = [event for event in events if event["entry_id"] == "deleted-deposit"]
        assert {event["action"] for event in deleted_events} == {
            "deposit_created", "deposit_excluded", "deposit_deleted",
        }
        assert next(event for event in deleted_events if event["action"] == "deposit_deleted")["amount"] == 250

        await database.deposits.insert_one({
            "id": "review-deposit", "company_id": "one", "tenant_id": "tenant", "amount": 90,
            "currency": "USD", "status": "held", "created_at": "2026-12-06",
            "deposit_audit": [{"action": "deposit_created", "at": "2026-12-06", "by_name": "Kas",
                               "after": {"amount": 90, "currency": "USD"}}],
        })
        complete_deletion = server.deposit_audit.complete_deletion
        monkeypatch.setattr(
            server.deposit_audit, "complete_deletion",
            AsyncMock(side_effect=server.HTTPException(502, "audit requires review")),
        )
        response = await api.delete("/api/deposits/review-deposit")
        assert response.status_code == 502
        assert await database.deposits.find_one({"id": "review-deposit"}) is None
        monkeypatch.setattr(server.deposit_audit, "complete_deletion", complete_deletion)
        events = (await api.get("/api/kasgeld/audit")).json()["items"]
        review_events = [event for event in events if event["entry_id"] == "review-deposit"]
        assert {event["action"] for event in review_events} == {"deposit_created", "deposit_deletion_review"}

        user["active_company_id"] = "two"
        other = (await api.get("/api/kasgeld/audit")).json()["items"]
        assert {event["entry_id"] for event in other} == {"other", "other-period:other-payout"}
