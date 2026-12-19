import asyncio
import json
import os
import re
import uuid
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
from motor.motor_asyncio import AsyncIOMotorClient

import cash_history


@pytest.fixture
def local_mongo_url():
    url = os.environ.get("TEST_MONGO_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to a local test database")
    return url


def test_snapshot_matches_live_balances_and_remains_unchanged(monkeypatch, local_mongo_url):
    async def scenario():
        import server

        client = AsyncIOMotorClient(local_mongo_url, serverSelectionTimeoutMS=3000)
        name = f"surirent_cash_snapshot_test_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        try:
            await db.cash_balance_snapshots.create_index(
                [("company_id", 1), ("snapshot_date", 1)], unique=True,
            )
            await db.kasgeld.insert_many([
                {"company_id": "a", "type": "in", "amount": 100},
                {"company_id": "a", "type": "out", "amount": 15, "currency": "SRD"},
                {"company_id": "b", "type": "in", "amount": 999, "currency": "SRD"},
            ])
            await db.payments.insert_many([
                {"company_id": "a", "status": "approved", "amount": 20, "currency": "SRD"},
                {"company_id": "a", "status": "approved", "amount": 50, "method": "borgverrekening"},
                {"company_id": "a", "status": "pending", "amount": 100},
            ])
            await db.deposits.insert_many([
                {"company_id": "a", "amount": 17000, "currency": "SRD"},
                {"company_id": "a", "amount": 25, "cash_excluded": True},
            ])
            await db.salary_periods.insert_one({
                "company_id": "a", "currency": "SRD",
                "payouts": [{"cash_enabled": True, "reversed": False, "amount_cents": 500}],
            })

            expected = {"SRD": 17100.0, "USD": 0.0, "EUR": 0.0}
            assert await server.cash_balance({"active_company_id": "a"}) == expected
            assert await server.kiosk_cash_balance({"company_id": "a"}) == expected
            snapshot = await cash_history.capture_snapshot(db, client, "a", server._cash_balance_snapshot_values)
            assert snapshot["balances"] == expected

            await db.kasgeld.insert_one({"company_id": "a", "type": "in", "amount": 10, "currency": "SRD"})
            assert (await server.cash_balance({"active_company_id": "a"}))["SRD"] == 17110
            recorded = await cash_history.history(db, {"company_id": "a"}, snapshot["snapshot_date"])
            assert recorded["source"] == "snapshot"
            assert recorded["balances"] == expected
            assert (await cash_history.capture_snapshot(db, client, "a", server._cash_balance_snapshot_values))["balances"] == expected
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_kasgeld_receipt_matches_registered_kiosk_total(monkeypatch, local_mongo_url):
    async def scenario():
        import server
        from unittest.mock import AsyncMock

        client = AsyncIOMotorClient(local_mongo_url, serverSelectionTimeoutMS=3000)
        name = f"surirent_cash_receipt_test_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "_kiosk_device_config", AsyncMock(
            return_value={"printer": "kt-v520", "paper_width": 58},
        ))
        try:
            await db.kasgeld.insert_many([
                {"id": "entry", "company_id": "a", "type": "in", "amount": 100,
                 "currency": "SRD", "balance_after": 100, "created_at": "2026-01-01T00:00:00+00:00"},
                {"id": "other", "company_id": "b", "type": "in", "amount": 900, "currency": "SRD"},
            ])
            await db.payments.insert_many([
                {"company_id": "a", "status": "approved", "amount": 20, "currency": "SRD", "method": "bank"},
                {"company_id": "a", "status": "approved", "amount": 50, "currency": "SRD", "method": "unknown"},
            ])
            await db.deposits.insert_one({"company_id": "a", "amount": 30, "currency": "SRD", "method": "cash"})
            await db.salary_periods.insert_one({
                "company_id": "a", "currency": "SRD",
                "payouts": [{"cash_enabled": True, "reversed": False, "amount_cents": 500}],
            })
            await db.cash_reconciliations.insert_one({
                "company_id": "a", "status": "approved", "cash_basis_version": 2,
                "differences": {"SRD": -15, "USD": 0, "EUR": 0},
            })

            session = {"company_id": "a"}
            assert (await server.kiosk_cash_method_summary(session))["registered_total"]["SRD"] == 130
            data = await server.kiosk_kasgeld_print_data("entry", session)
            assert "SRD 130,00" in "\n".join(line["text"] for line in data["lines"])
            await db.kasgeld.insert_one({
                "company_id": "a", "type": "out", "amount": 10, "currency": "SRD",
            })
            assert (await server.kiosk_cash_method_summary(session))["registered_total"]["SRD"] == 120
            data = await server.kiosk_kasgeld_print_data("entry", session)
            assert "SRD 120,00" in "\n".join(line["text"] for line in data["lines"])
            assert (await db.kasgeld.find_one({"id": "entry"}))["balance_after"] == 100
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_daily_scheduler_captures_other_companies_when_one_fails(monkeypatch, local_mongo_url, caplog):
    class StopScheduler(Exception):
        pass

    async def scenario():
        import server

        client = AsyncIOMotorClient(local_mongo_url, serverSelectionTimeoutMS=3000)
        name = f"surirent_cash_scheduler_test_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "client", client)
        now = datetime.now(timezone.utc).astimezone(cash_history.SURINAME)
        simulated_now = now.replace(hour=23, minute=58, second=50, microsecond=0).astimezone(timezone.utc)

        class SimulatedDateTime(datetime):
            @classmethod
            def now(cls, tz=None):
                return simulated_now.astimezone(tz)

        waits = []

        async def sleep(seconds):
            waits.append(seconds)
            if len(waits) > 1:
                raise StopScheduler

        capture = cash_history.capture_snapshot

        async def capture_with_failure(database, mongo_client, company_id, balance_for_scope):
            if company_id == "failed":
                raise RuntimeError("simulated snapshot failure")
            return await capture(database, mongo_client, company_id, balance_for_scope)

        monkeypatch.setattr(server, "datetime", SimulatedDateTime)
        monkeypatch.setattr(server, "asyncio", SimpleNamespace(sleep=sleep))
        monkeypatch.setattr(cash_history, "capture_snapshot", capture_with_failure)
        try:
            await db.cash_balance_snapshots.create_index(
                [("company_id", 1), ("snapshot_date", 1)], unique=True,
            )
            await db.companies.insert_many([{"id": "failed"}, {"id": "a"}, {"id": "b"}])
            await db.kasgeld.insert_many([
                {"company_id": "a", "type": "in", "amount": 100, "currency": "SRD"},
                {"company_id": "b", "type": "in", "amount": 200, "currency": "SRD"},
            ])
            with pytest.raises(StopScheduler):
                await server._daily_cash_balance_snapshot_loop()

            assert waits[0] == 10
            assert "failed for company failed" in caplog.text
            snapshots = await db.cash_balance_snapshots.find({}, {"_id": 0}).to_list(None)
            assert {row["company_id"]: row["balances"]["SRD"] for row in snapshots} == {"a": 100, "b": 200}
            for snapshot in snapshots:
                history = await cash_history.history(db, {"company_id": snapshot["company_id"]}, snapshot["snapshot_date"])
                assert history["source"] == "snapshot"
                assert history["balances"] == snapshot["balances"]
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_snapshot_is_preserved_in_company_backup_and_restore(monkeypatch, local_mongo_url):
    async def scenario():
        import server

        client = AsyncIOMotorClient(local_mongo_url, serverSelectionTimeoutMS=3000)
        name = f"surirent_cash_backup_test_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        try:
            await db.cash_balance_snapshots.create_index(
                [("company_id", 1), ("snapshot_date", 1)], unique=True,
            )
            await db.companies.insert_many([
                {"id": "source", "name": "Source"},
                {"id": "restored", "name": "Restore"},
            ])
            await db.deposits.insert_one({"company_id": "source", "id": "demo", "amount": 17000, "currency": "SRD"})
            snapshot = await cash_history.capture_snapshot(db, client, "source", server._cash_balance_snapshot_values)
            admin = {"active_company_id": "source", "role": "superadmin"}
            backup = json.loads((await server.export_company_backup(admin)).body)
            assert backup["collections"]["cash_balance_snapshots"][0]["balances"]["SRD"] == 17000

            request = server.BackupRestoreRequest(backup=backup, target_company_id="restored")
            await server.restore_company_backup(request, admin)
            await server.restore_company_backup(request, admin)

            restored = await cash_history.history(db, {"company_id": "restored"}, snapshot["snapshot_date"])
            assert restored["source"] == "snapshot"
            assert restored["balances"] == snapshot["balances"]
            assert await db.cash_balance_snapshots.count_documents({"company_id": "restored"}) == 1
            assert (await server.cash_balance({"active_company_id": "restored"}))["SRD"] == 17000
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())
