import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

import budgetsms_service
import server
from messente_service import MessenteError


@pytest.mark.parametrize("old_provider", ["messente", "gatewayapi", "budgetsms"])
def test_sms_uses_budgetsms_for_old_and_new_settings(monkeypatch, old_provider):
    history = SimpleNamespace(insert_one=AsyncMock(), update_one=AsyncMock())
    monkeypatch.setattr(server, "db", SimpleNamespace(sms_history=history))
    send = AsyncMock(return_value={"message_id": "123"})
    monkeypatch.setattr(budgetsms_service, "send_sms", send)
    result = asyncio.run(server._send_company_sms(
        "company", {"sms_provider": old_provider}, "+5971234567", "Test", "Testbericht",
        whatsapp_fallback={"body": "must not be sent"},
    ))
    assert result["channel"] == "sms"
    assert history.insert_one.await_args.args[0]["provider"] == "budgetsms"
    assert "whatsapp_fallback" not in history.insert_one.await_args.args[0]
    assert history.update_one.await_args.args[1]["$set"] == {
        "message_id": "123", "status": "status_unavailable",
    }
    send.assert_awaited_once()


@pytest.mark.parametrize("uncertain,expected", [(False, "rejected"), (True, "unconfirmed")])
def test_failed_sms_does_not_send_whatsapp(monkeypatch, uncertain, expected):
    history = SimpleNamespace(insert_one=AsyncMock(), update_one=AsyncMock())
    monkeypatch.setattr(server, "db", SimpleNamespace(sms_history=history))
    monkeypatch.setattr(budgetsms_service, "send_sms", AsyncMock(
        side_effect=MessenteError("test error", delivery_uncertain=uncertain),
    ))
    with pytest.raises(MessenteError):
        asyncio.run(server._send_company_sms(
            "company", {}, "+5971234567", "Test", "Testbericht",
            whatsapp_fallback={"body": "must not be sent"},
        ))
    assert history.update_one.await_args.args[1]["$set"]["status"] == expected


def test_cancelled_sms_is_recorded_as_unconfirmed(monkeypatch):
    history = SimpleNamespace(insert_one=AsyncMock(), update_one=AsyncMock())
    monkeypatch.setattr(server, "db", SimpleNamespace(sms_history=history))
    monkeypatch.setattr(budgetsms_service, "send_sms", AsyncMock(side_effect=asyncio.CancelledError()))
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(server._send_company_sms("company", {}, "+5971234567", "Test", "Testbericht"))
    assert history.update_one.await_args.args[1]["$set"]["status"] == "unconfirmed"


def test_legacy_whatsapp_channel_is_rejected():
    with pytest.raises(server.HTTPException) as exc:
        asyncio.run(server._messente_send({}, "whatsapp", "+5971234567", "Test"))
    assert exc.value.status_code == 400


def test_concurrent_failed_pin_resets_preserve_original_pin(monkeypatch):
    tenant = {"id": "tenant", "phone": "+5971234567", "pin_hash": "original"}
    guard = {}
    send_started = asyncio.Event()
    finish_send = asyncio.Event()

    async def find_one(*args):
        return dict(tenant)

    async def update_one(query, changes):
        if tenant.get("pin_hash") != query["pin_hash"]:
            return SimpleNamespace(matched_count=0)
        tenant.update(changes.get("$set", {}))
        for key in changes.get("$unset", {}):
            tenant.pop(key, None)
        return SimpleNamespace(matched_count=1)

    async def acquire_guard(query, changes, upsert):
        if guard:
            raise server.DuplicateKeyError("locked")
        guard.update(changes["$set"])
        return None

    async def update_guard(query, changes):
        assert query["token"] == guard["token"]
        guard.update(changes.get("$set", {}))
        for key in changes.get("$unset", {}):
            guard.pop(key, None)
        return SimpleNamespace(matched_count=1)

    async def delete_guard(query):
        if guard.get("token") == query["token"]:
            guard.clear()

    async def send(*args, **kwargs):
        send_started.set()
        await finish_send.wait()
        raise MessenteError("SMS geweigerd")

    monkeypatch.setattr(server, "db", SimpleNamespace(
        tenants=SimpleNamespace(
            find_one=find_one,
            find=lambda *args: SimpleNamespace(to_list=AsyncMock(return_value=[])),
            update_one=update_one,
        ),
        companies=SimpleNamespace(find_one=AsyncMock(return_value={"name": "Bedrijf"})),
        tenant_pin_reset_guards=SimpleNamespace(
            find_one_and_update=acquire_guard, update_one=update_guard, delete_one=delete_guard,
        ),
    ))
    monkeypatch.setattr(server, "_client_ip", lambda request: "test-ip")
    monkeypatch.setattr(server, "_pin_throttle_check", lambda key: None)
    monkeypatch.setattr(server, "_pin_throttle_fail", lambda key: None)
    monkeypatch.setattr(server, "_generate_unique_pin", lambda used: "4321")
    monkeypatch.setattr(server, "hash_password", lambda pin: "candidate")
    monkeypatch.setattr(server, "get_company_section", AsyncMock(return_value={"enabled": True}))
    monkeypatch.setattr(server, "_send_company_sms", send)
    body = server.TenantForgotPinIn(company_id="company", identifier="+5971234567")

    async def concurrent_resets():
        first = asyncio.create_task(server.tenant_forgot_pin(body, request=None))
        await send_started.wait()
        second = await server.tenant_forgot_pin(body, request=None)
        finish_send.set()
        return await first, second

    first, second = asyncio.run(concurrent_resets())
    assert first["via"] == second["via"] == []
    assert tenant["pin_hash"] == "original"
    assert not guard


def test_expired_pin_reset_recovers_original_pin_after_failed_retry(monkeypatch):
    tenant = {
        "id": "tenant", "phone": "+5971234567", "pin_hash": "interrupted",
    }
    old_guard = {
        "token": "old-token", "expires_at": "2000-01-01",
        "candidate": "interrupted", "previous_exists": True, "previous": "original",
    }
    update = AsyncMock(return_value=SimpleNamespace(matched_count=1))
    monkeypatch.setattr(server, "db", SimpleNamespace(
        tenants=SimpleNamespace(
            find_one=AsyncMock(return_value=tenant),
            find=lambda *args: SimpleNamespace(to_list=AsyncMock(return_value=[])),
            update_one=update,
        ),
        companies=SimpleNamespace(find_one=AsyncMock(return_value={"name": "Bedrijf"})),
        tenant_pin_reset_guards=SimpleNamespace(
            find_one_and_update=AsyncMock(return_value=old_guard),
            update_one=AsyncMock(return_value=SimpleNamespace(matched_count=1)), delete_one=AsyncMock(),
        ),
    ))
    monkeypatch.setattr(server, "_client_ip", lambda request: "test-ip")
    monkeypatch.setattr(server, "_pin_throttle_check", lambda key: None)
    monkeypatch.setattr(server, "_pin_throttle_fail", lambda key: None)
    monkeypatch.setattr(server, "_generate_unique_pin", lambda used: "4321")
    monkeypatch.setattr(server, "hash_password", lambda pin: "candidate")
    monkeypatch.setattr(server, "get_company_section", AsyncMock(return_value={"enabled": True}))
    monkeypatch.setattr(server, "_send_company_sms", AsyncMock(side_effect=MessenteError("SMS geweigerd")))

    result = asyncio.run(server.tenant_forgot_pin(
        server.TenantForgotPinIn(company_id="company", identifier="+5971234567"), request=None,
    ))

    assert result["via"] == []
    assert update.await_args.args[1]["$set"]["pin_hash"] == "original"


def test_pin_reset_restores_original_when_setup_fails(monkeypatch):
    update = AsyncMock(return_value=SimpleNamespace(matched_count=1))
    monkeypatch.setattr(server, "db", SimpleNamespace(
        tenants=SimpleNamespace(
            find_one=AsyncMock(return_value={"id": "tenant", "pin_hash": "original"}),
            find=lambda *args: SimpleNamespace(to_list=AsyncMock(return_value=[])),
            update_one=update,
        ),
        companies=SimpleNamespace(find_one=AsyncMock(side_effect=RuntimeError("database unavailable"))),
        tenant_pin_reset_guards=SimpleNamespace(
            find_one_and_update=AsyncMock(return_value=None),
            update_one=AsyncMock(return_value=SimpleNamespace(matched_count=1)), delete_one=AsyncMock(),
        ),
    ))
    monkeypatch.setattr(server, "_client_ip", lambda request: "test-ip")
    monkeypatch.setattr(server, "_pin_throttle_check", lambda key: None)
    monkeypatch.setattr(server, "_generate_unique_pin", lambda used: "4321")
    monkeypatch.setattr(server, "hash_password", lambda pin: "candidate")

    with pytest.raises(RuntimeError, match="database unavailable"):
        asyncio.run(server.tenant_forgot_pin(
            server.TenantForgotPinIn(company_id="company", identifier="tenant@example.test"), request=None,
        ))

    assert update.await_args.args[1] == {"$set": {"pin_hash": "original"}}
