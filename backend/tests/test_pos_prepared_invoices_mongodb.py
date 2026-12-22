import asyncio
import hashlib
import os
import re
import uuid

import pytest
from httpx import ASGITransport, AsyncClient
from motor.motor_asyncio import AsyncIOMotorClient

import pos_payment_dispatch as dispatch


def test_prepared_invoices_route_with_real_mongodb(monkeypatch):
    url = os.environ.get("TEST_MONGO_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        os.environ.setdefault("MONGO_URL", url)
        os.environ.setdefault("DB_NAME", "test_unused_pos_prepared")
        os.environ.setdefault("JWT_SECRET", "test-only-pos-prepared-secret")
        import server

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        db_name = f"pos_prepared_{uuid.uuid4().hex}"
        db = client[db_name]
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "1")
        monkeypatch.setenv("POS_LIVE_CONNECTOR_COMPANY_ID", "company")
        monkeypatch.delenv("ENABLE_POS_LIVE_PREPARED_INVOICES", raising=False)
        token = "A" * 43
        headers = {"Authorization": f"Bearer {token}"}
        path = "/api/pos-live-connectors/connector/operations/prepared-invoices"

        def operation(index):
            invoice_id = f"invoice-{index}"
            return {
                "_id": dispatch._key("company", "invoice", invoice_id),
                "company_id": "company", "connector_id": "connector", "mode": "live",
                "state": "coordinated_not_dispatchable", "obligation_kind": "invoice",
                "obligation_id": invoice_id, "tenant_id": f"tenant-{index}",
                "transaction_id": f"transaction-{index}", "amount_cents": 1000, "currency": "SRD",
                "private_field": "never-return-this",
            }

        rows = [operation(i) for i in range(51)]
        excluded = [
            {**operation(100), "company_id": "other"},
            {**operation(101), "connector_id": "other"},
            {**operation(102), "mode": "test"},
            {**operation(103), "state": "dispatched"},
        ]
        try:
            await db.pos_live_connectors.insert_one({
                "_id": "connector", "company_id": "company", "mode": "live", "status": "active",
                "device_hash": hashlib.sha256(token.encode("ascii")).hexdigest(),
            })
            await db.pos_terminal_operations.insert_many(rows + excluded)
            await db.invoices.insert_one({"id": "invoice-0", "status": "unpaid", "paid_amount": 0})
            await db.payments.insert_one({"id": "payment-existing", "status": "pending"})
            before = {
                name: await db[name].find({}).sort("_id", 1).to_list(None)
                for name in ("pos_terminal_operations", "invoices", "payments")
            }
            async with AsyncClient(transport=ASGITransport(app=server.app), base_url="https://test") as api:
                assert (await api.post(path, headers=headers)).status_code == 503
                monkeypatch.setenv("ENABLE_POS_LIVE_PREPARED_INVOICES", "1")
                async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as insecure:
                    assert (await insecure.post(path, headers=headers)).status_code == 400
                assert (await api.post(path)).status_code == 401
                assert (await api.post(path, headers={"Authorization": f"Bearer {'B' * 43}"})).status_code == 401
                assert (await api.post(path.replace("/connector/", "/other/"), headers=headers)).status_code == 401
                for cursor in ("", "A" * 64, "a" * 63, "g" * 64):
                    assert (await api.post(path, params={"after": cursor}, headers=headers)).status_code == 400

                first = await api.post(path, headers=headers)
                assert first.status_code == 200 and first.headers["cache-control"] == "no-store"
                result = first.json()
                assert len(result["operations"]) == 50 and result["truncated"] is True
                assert re.fullmatch(r"[0-9a-f]{64}", result["next_cursor"])
                expected_keys = {"company_id", "connector_id", "invoice_id", "tenant_id", "transaction_id",
                                 "amount_cents", "currency", "state", "dispatch_allowed"}
                assert all(set(item) == expected_keys and item["dispatch_allowed"] is False
                           for item in result["operations"])
                assert "never-return-this" not in first.text
                second = await api.post(path, params={"after": result["next_cursor"]}, headers=headers)
                assert second.status_code == 200
                assert len(second.json()["operations"]) == 1
                assert second.json()["truncated"] is False and second.json()["next_cursor"] is None
                found = result["operations"] + second.json()["operations"]
                assert {item["invoice_id"] for item in found} == {row["obligation_id"] for row in rows}

                await db.pos_live_connectors.update_one({"_id": "connector"}, {"$set": {"status": "revoked"}})
                assert (await api.post(path, headers=headers)).status_code == 401
                await db.pos_live_connectors.update_one({"_id": "connector"}, {"$set": {"status": "active"}})

                bad_values = [
                    ("obligation_kind", "deposit"), ("obligation_id", ""), ("tenant_id", ""),
                    ("transaction_id", ""), ("transaction_id", "transaction/1"),
                    ("transaction_id", "transaction 1"), ("transaction_id", "a" * 129),
                    ("amount_cents", True), ("amount_cents", 0),
                    ("amount_cents", 9007199254740992), ("amount_cents", 1.5),
                    ("currency", "srd"), ("dispatched_at", None), ("terminal_report", None),
                    ("company_id", ["company"]), ("connector_id", ["connector"]),
                    ("mode", ["live"]), ("state", ["coordinated_not_dispatchable"]),
                ]
                row = min(rows, key=lambda value: value["_id"])
                for field, value in bad_values:
                    await db.pos_terminal_operations.update_one({"_id": row["_id"]}, {"$set": {field: value}})
                    assert (await api.post(path, headers=headers)).status_code == 409, (field, value)
                    await db.pos_terminal_operations.replace_one({"_id": row["_id"]}, row)
                await db.pos_terminal_operations.delete_one({"_id": row["_id"]})
                invalid_key = {**row, "_id": "0" * 64}
                await db.pos_terminal_operations.insert_one(invalid_key)
                assert (await api.post(path, headers=headers)).status_code == 409
                await db.pos_terminal_operations.delete_one({"_id": invalid_key["_id"]})
                await db.pos_terminal_operations.insert_one(row)

                sorted_rows = sorted(rows, key=lambda value: value["_id"])
                await db.pos_terminal_operations.update_one(
                    {"_id": sorted_rows[1]["_id"]},
                    {"$set": {"transaction_id": sorted_rows[0]["transaction_id"]}},
                )
                assert (await api.post(path, headers=headers)).status_code == 409
                await db.pos_terminal_operations.replace_one({"_id": sorted_rows[1]["_id"]}, sorted_rows[1])

            for name, documents in before.items():
                assert await db[name].find({}).sort("_id", 1).to_list(None) == documents
            connector = await db.pos_live_connectors.find_one({"_id": "connector"})
            assert re.fullmatch(r"[0-9a-f]{32}", connector["live_authorization_nonce"])
        finally:
            await client.drop_database(db_name)
            client.close()

    asyncio.run(scenario())
