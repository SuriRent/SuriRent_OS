"""Opt-in integration test against a disposable, loopback-only MongoDB server."""
import asyncio
import json
import os
import uuid
from urllib.parse import urlsplit

import pytest
from fastapi import HTTPException


def test_salary_payouts_with_isolated_mongodb(monkeypatch):
    mongo_url = os.environ.get("SALARY_TEST_MONGO_URL")
    if not mongo_url:
        pytest.skip("Set SALARY_TEST_MONGO_URL to an isolated local MongoDB instance")
    address = urlsplit(mongo_url)
    if address.scheme != "mongodb" or address.hostname not in ("127.0.0.1", "localhost", "::1") or not address.port:
        pytest.fail("SALARY_TEST_MONGO_URL must point to an explicitly ported loopback MongoDB instance")

    import server
    import httpx
    from motor.motor_asyncio import AsyncIOMotorClient

    async def run():
        client = AsyncIOMotorClient(mongo_url, serverSelectionTimeoutMS=3000)
        name = "salary_test_" + uuid.uuid4().hex
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        user = {"id": "admin-a", "name": "Admin", "role": "admin", "active_company_id": "company-a"}
        other = {**user, "active_company_id": "company-b"}
        await db.salary_periods.create_index(
            [("company_id", 1), ("employee_id", 1), ("period_year", 1), ("period_month", 1)], unique=True
        )

        def body(employee, amount, month=1, cash=False, request_id=None):
            return server.SalaryPayoutIn(
                employee_id=employee, amount=amount, period_month=month, period_year=2026,
                request_id=request_id or uuid.uuid4(), cash_enabled=cash,
            )

        async def rejected(awaitable, *statuses):
            with pytest.raises(HTTPException) as exc:
                await awaitable
            assert exc.value.status_code in statuses

        try:
            await db.employees.insert_many([
                {"id": "e1", "company_id": "company-a", "name": "One", "active": True, "monthly_salary": 1000, "currency": "SRD"},
                {"id": "e1", "company_id": "company-b", "name": "Other", "active": True, "monthly_salary": 300, "currency": "USD"},
                {"id": "race", "company_id": "company-a", "name": "Race", "active": True, "monthly_salary": 1000, "currency": "SRD"},
            ])
            async def bookkeeper():
                return {**user, "role": "boekhouder"}

            monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user, bookkeeper)
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app), base_url="http://test") as api:
                forbidden = await api.post("/api/salary-payouts", json={
                    "employee_id": "e1", "period_month": 1, "period_year": 2026,
                    "amount": "10", "request_id": str(uuid.uuid4()), "cash_enabled": False,
                })
                assert forbidden.status_code == 403
                assert await db.salary_periods.count_documents({}) == 0
            monkeypatch.delitem(server.app.dependency_overrides, server.get_current_user)
            first = body("e1", "250.25")
            period = await server.create_salary_payout(first, user)
            assert (period["salary"], period["paid"], period["remaining"]) == (1000, 250.25, 749.75)
            assert (await server.create_salary_payout(first, user))["paid"] == 250.25
            await rejected(server.create_salary_payout(body("e1", "250.26", request_id=first.request_id), user), 409)
            await rejected(server.create_salary_payout(body("e1", "0.001"), user), 400)
            await rejected(server.create_salary_payout(body("e1", "0"), user), 400)
            await rejected(server.create_salary_payout(body("e1", "750"), user), 409)
            await db.employees.update_one({"id": "e1", "company_id": "company-a"}, {"$set": {"monthly_salary": 1500, "currency": "EUR"}})
            await server.update_salary_payout_settings(server.SalaryPayoutSettingsIn(cash_enabled=True), user)
            await rejected(server.create_salary_payout(body("e1", "10"), user), 409)
            second = await server.create_salary_payout(body("e1", "100", cash=True), user)
            assert (second["salary"], second["paid"], second["remaining"], second["currency"]) == (1000, 350.25, 649.75, "SRD")
            next_month = await server.create_salary_payout(body("e1", "300", month=2, cash=True), user)
            assert (next_month["salary"], next_month["currency"]) == (1500, "EUR")
            other_period = await server.create_salary_payout(body("e1", "50"), other)
            assert (other_period["salary"], other_period["currency"]) == (300, "USD")
            assert len((await server.list_salary_payouts(1, 2026, other))["periods"]) == 1
            await rejected(server.reverse_salary_payout(second["id"], second["payouts"][1]["id"], other), 404)
            assert await server.cash_balance(user) == {"SRD": -100, "USD": 0, "EUR": -300}
            assert await server.kiosk_cash_balance({"company_id": "company-a"}) == {"SRD": -100, "USD": 0, "EUR": -300}
            entries = await server._salary_cash_entries({"company_id": "company-a"})
            assert len(entries) == 2 and all(entry["source"] == "salary" for entry in entries)
            payout_id = second["payouts"][1]["id"]
            reversed_result = await server.reverse_salary_payout(second["id"], payout_id, user)
            assert reversed_result["paid"] == 250.25
            await rejected(server.reverse_salary_payout(second["id"], payout_id, user), 409)
            assert await server.cash_balance(user) == {"SRD": 0, "USD": 0, "EUR": -300}
            entries = await server._salary_cash_entries({"company_id": "company-a"})
            assert sorted((e["type"], e["amount"]) for e in entries if e["currency"] == "SRD") == [("in", 100), ("out", 100)]
            await rejected(server.delete_employee("e1", user), 409)
            await db.companies.insert_many([{"id": "company-a", "name": "Source"}, {"id": "company-c", "name": "Restore"}])
            superuser = {**user, "role": "superadmin"}
            backup = json.loads((await server.export_company_backup(superuser)).body)
            assert len(backup["collections"]["salary_periods"]) == 2
            restored = await server.restore_company_backup(
                server.BackupRestoreRequest(backup=backup, target_company_id="company-c"), superuser
            )
            assert restored["collections"]["salary_periods"]["inserted"] == 2
            restored_user = {**user, "active_company_id": "company-c"}
            assert await server.cash_balance(restored_user) == {"SRD": 0, "USD": 0, "EUR": -300}
            assert (await server.list_salary_payouts(1, 2026, restored_user))["cash_enabled"] is True
            await rejected(server.delete_employee("e1", restored_user), 409)

            results = await asyncio.gather(
                server.create_salary_payout(body("race", "600", cash=True), user),
                server.create_salary_payout(body("race", "600", cash=True), user),
                return_exceptions=True,
            )
            assert sum(isinstance(result, dict) for result in results) == 1
            assert sum(isinstance(result, HTTPException) and result.status_code == 409 for result in results) == 1
            repeat = body("race", "200", cash=True)
            results = await asyncio.gather(server.create_salary_payout(repeat, user), server.create_salary_payout(repeat, user))
            assert all(result["paid"] == 800 for result in results)
            race_period = results[0]
            reversals = await asyncio.gather(
                server.reverse_salary_payout(race_period["id"], str(repeat.request_id), user),
                server.reverse_salary_payout(race_period["id"], str(repeat.request_id), user),
                return_exceptions=True,
            )
            assert sum(isinstance(result, dict) for result in reversals) == 1
            assert sum(isinstance(result, HTTPException) and result.status_code == 409 for result in reversals) == 1
            assert (await db.salary_periods.find_one({"id": race_period["id"]}))["paid_cents"] == 60000

            for i in range(20):
                eid = f"delete-race-{i}"
                await db.employees.insert_one({"id": eid, "company_id": "company-a", "active": True, "monthly_salary": 100, "currency": "SRD"})
                payout, deletion = await asyncio.gather(
                    server.create_salary_payout(body(eid, "25", cash=True), user),
                    server.delete_employee(eid, user),
                    return_exceptions=True,
                )
                employee = await db.employees.find_one({"id": eid, "company_id": "company-a"})
                saved = await db.salary_periods.find_one({"employee_id": eid, "company_id": "company-a"})
                assert (saved is None and employee is None and isinstance(payout, HTTPException) and isinstance(deletion, dict)) or (
                    saved is not None and employee is not None and isinstance(payout, dict)
                    and isinstance(deletion, HTTPException) and deletion.status_code == 409
                )

            class DelayedEmployees:
                def __init__(self):
                    self.claim_reached = asyncio.Event()
                    self.allow_claim = asyncio.Event()

                def __getattr__(self, attr):
                    return getattr(db.employees, attr)

                async def find_one_and_update(self, *args, **kwargs):
                    self.claim_reached.set()
                    await self.allow_claim.wait()
                    return await db.employees.find_one_and_update(*args, **kwargs)

            class DatabaseProxy:
                def __init__(self, employees):
                    self.employees = employees

                def __getattr__(self, attr):
                    return getattr(db, attr)

            eid = "delete-before-claim"
            await db.employees.insert_one({"id": eid, "company_id": "company-a", "active": True, "monthly_salary": 100, "currency": "SRD"})
            delayed = DelayedEmployees()
            monkeypatch.setattr(server, "db", DatabaseProxy(delayed))
            task = asyncio.create_task(server.create_salary_payout(body(eid, "25", cash=True), user))
            await asyncio.wait_for(delayed.claim_reached.wait(), timeout=5)
            assert await server.delete_employee(eid, user) == {"ok": True}
            delayed.allow_claim.set()
            await rejected(task, 409)
            assert await db.salary_periods.find_one({"employee_id": eid}) is None
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(run())
