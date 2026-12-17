"""Opt-in PIN recovery concurrency test using an isolated local MongoDB."""
import asyncio
import os
import uuid
from unittest.mock import AsyncMock
from urllib.parse import urlsplit

import pytest
from motor.motor_asyncio import AsyncIOMotorClient

import server
from messente_service import MessenteError


def test_concurrent_pin_recovery_with_mongodb(monkeypatch):
    mongo_url = os.environ.get("PIN_TEST_MONGO_URL")
    if not mongo_url:
        pytest.skip("Set PIN_TEST_MONGO_URL to an isolated local MongoDB")
    address = urlsplit(mongo_url)
    if address.scheme != "mongodb" or address.hostname not in ("127.0.0.1", "localhost", "::1") or not address.port:
        pytest.fail("PIN_TEST_MONGO_URL must point to an explicitly ported loopback MongoDB")

    async def scenario():
        client = AsyncIOMotorClient(mongo_url, serverSelectionTimeoutMS=5000)
        name = "pin_recovery_test_" + uuid.uuid4().hex
        db = client[name]
        send_started = asyncio.Event()
        finish_send = asyncio.Event()

        async def send(*args, **kwargs):
            send_started.set()
            await finish_send.wait()
            raise MessenteError("SMS geweigerd")

        try:
            await client.admin.command("ping")
            await db.tenants.insert_one({
                "id": "tenant", "company_id": "company", "email": "test@example.test",
                "phone": "+5971234567", "pin_hash": "original",
            })
            await db.companies.insert_one({"id": "company", "name": "Testbedrijf"})
            monkeypatch.setattr(server, "db", db)
            monkeypatch.setattr(server, "_client_ip", lambda request: "test-ip")
            monkeypatch.setattr(server, "_pin_throttle_check", lambda key: None)
            monkeypatch.setattr(server, "_pin_throttle_fail", lambda key: None)
            monkeypatch.setattr(server, "_generate_unique_pin", lambda used: "4321")
            monkeypatch.setattr(server, "hash_password", lambda pin: "candidate")
            monkeypatch.setattr(server, "get_company_section", AsyncMock(
                side_effect=lambda cid, section: {"enabled": section == "messente"},
            ))
            sms = AsyncMock(side_effect=send)
            monkeypatch.setattr(server, "_send_company_sms", sms)
            body = server.TenantForgotPinIn(company_id="company", identifier="test@example.test")

            first = asyncio.create_task(server.tenant_forgot_pin(body, request=None))
            await asyncio.wait_for(send_started.wait(), 5)
            second = await asyncio.wait_for(server.tenant_forgot_pin(body, request=None), 5)
            finish_send.set()
            assert (await asyncio.wait_for(first, 5))["via"] == []
            assert second["via"] == []
            assert (await db.tenants.find_one({"id": "tenant"}))["pin_hash"] == "original"
            assert await db.tenant_pin_reset_guards.count_documents({}) == 0
            sms.assert_awaited_once()

            await db.tenants.update_one({"id": "tenant"}, {"$set": {"pin_hash": "interrupted"}})
            await db.tenant_pin_reset_guards.insert_one({
                "_id": "tenant", "token": "old-token", "expires_at": "2000-01-01",
                "candidate": "interrupted", "previous_exists": True, "previous": "original",
            })
            monkeypatch.setattr(server, "_send_company_sms", AsyncMock(side_effect=MessenteError("SMS geweigerd")))
            assert (await server.tenant_forgot_pin(body, request=None))["via"] == []
            assert (await db.tenants.find_one({"id": "tenant"}))["pin_hash"] == "original"
            assert await db.tenant_pin_reset_guards.count_documents({}) == 0

            monkeypatch.setattr(server, "_pin_throttle_clear", lambda key: None)
            monkeypatch.setattr(server, "_send_company_sms", AsyncMock(return_value={"channel": "sms"}))
            assert (await server.tenant_forgot_pin(body, request=None))["via"] == ["sms"]
            assert (await db.tenants.find_one({"id": "tenant"}))["pin_hash"] == "candidate"
            assert await db.tenant_pin_reset_guards.count_documents({}) == 0
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())
