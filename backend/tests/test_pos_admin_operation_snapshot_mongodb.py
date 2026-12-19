import asyncio
import os
import re
import uuid

import pytest
from httpx import ASGITransport, AsyncClient
from motor.motor_asyncio import AsyncIOMotorClient


def test_admin_snapshot_with_real_mongodb(monkeypatch):
    url = os.environ.get("TEST_MONGO_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        os.environ.setdefault("MONGO_URL", url)
        os.environ.setdefault("DB_NAME", "test_unused_pos_admin_snapshot")
        os.environ.setdefault("JWT_SECRET", "test-only-pos-admin-snapshot-secret")
        import pos_payment_dispatch as dispatch
        import server

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        db_name = f"pos_admin_snapshot_{uuid.uuid4().hex}"
        db = client[db_name]
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "0")
        user = {"id": "admin", "active_company_id": "company", "role": "admin"}
        path = "/api/settings/pos-live-connectors/connector/operations"
        rows = [{
            "_id": dispatch._key("company", "invoice", f"invoice-{index}"),
            "company_id": "company", "connector_id": "connector", "mode": "live",
            "obligation_kind": "invoice", "obligation_id": f"invoice-{index}",
            "transaction_id": f"transaction-{index}", "amount_cents": 1000, "currency": "SRD",
            "state": "review", "private_field": "never-return-this",
        } for index in range(51)]
        try:
            await db.pos_live_connectors.insert_one({
                "_id": "connector", "company_id": "company", "mode": "live", "status": "revoked",
            })
            await db.pos_terminal_operations.insert_many(rows)
            before = await db.pos_terminal_operations.find({}).sort("_id", 1).to_list(None)
            async with AsyncClient(transport=ASGITransport(app=server.app), base_url="https://test") as api:
                assert (await api.get(path)).status_code == 401
                monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user, lambda: user)
                response = await api.get(path)
                assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
                assert len(response.json()["operations"]) == 50 and response.json()["truncated"] is True
                continuation = await api.get(path, params={"after": response.json()["next_cursor"]})
                assert continuation.status_code == 200 and continuation.json()["truncated"] is False
                assert len(continuation.json()["operations"]) == 1
                assert continuation.json()["next_cursor"] is None
                assert {item["transaction_id"] for item in response.json()["operations"]}.isdisjoint(
                    item["transaction_id"] for item in continuation.json()["operations"]
                )
                assert "never-return-this" not in response.text
                user["active_company_id"] = "other"
                assert (await api.get(path)).status_code == 404
                user["active_company_id"] = "company"
                assert (await api.get(path, headers={"Origin": "https://attacker.example"})).status_code == 403
            assert await db.pos_terminal_operations.find({}).sort("_id", 1).to_list(None) == before
        finally:
            await client.drop_database(db_name)
            client.close()

    asyncio.run(scenario())
