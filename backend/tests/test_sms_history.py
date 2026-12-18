import asyncio
import hashlib
import hmac
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from httpx import ASGITransport, AsyncClient


@pytest.fixture(scope="module", autouse=True)
def server_loop():
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    yield
    loop.close()
    asyncio.set_event_loop(None)


def test_sms_saves_metadata_without_message_content(monkeypatch):
    import server
    import budgetsms_service

    insert, update = AsyncMock(), AsyncMock()
    send = AsyncMock(return_value={"message_id": "123"})
    monkeypatch.setattr(server, "db", SimpleNamespace(sms_history=SimpleNamespace(insert_one=insert, update_one=update)))
    monkeypatch.setattr(budgetsms_service, "send_sms", send)
    asyncio.run(server._send_company_sms("company-1", {"api_password": "secret"}, "+5971234567", "PIN 1234", "PIN-herstel"))
    record = insert.await_args.args[0]
    assert record["company_id"] == "company-1"
    assert record["to"] == "+5971234567"
    assert "PIN 1234" not in repr(record)
    assert "callback_secret" not in record
    assert record["provider"] == "budgetsms"
    assert update.await_args_list[-1].args[1]["$set"] == {
        "message_id": "123", "status": "status_unavailable",
    }


def test_sms_history_stores_full_text_and_apartment_snapshot(monkeypatch):
    import server
    import budgetsms_service
    from settings_service import decrypt

    insert = AsyncMock()
    tenant = SimpleNamespace(find_one=AsyncMock(return_value={"name": "Test Huurder", "apartment_id": "apt-1"}))
    apartment = SimpleNamespace(find_one=AsyncMock(return_value={"number": "A1"}))
    history = SimpleNamespace(insert_one=insert, update_one=AsyncMock())
    monkeypatch.setattr(server, "db", SimpleNamespace(sms_history=history, tenants=tenant, apartments=apartment))
    send = AsyncMock(return_value={"message_id": "123"})
    monkeypatch.setattr(budgetsms_service, "send_sms", send)
    body = "Betaalbewijs voor A1: https://example.test/huur/geheim"
    asyncio.run(server._send_company_sms("company-1", {}, "+5971234567", body, "Betaalbewijs", tenant_id="tenant-1"))
    record = insert.await_args.args[0]
    assert record["apartment_number"] == "A1"
    assert body not in repr(record)
    expected = f"Beste Test Huurder, {body}"
    assert decrypt(record["message_encrypted"]) == expected
    assert send.await_args.args[2] == expected
    assert tenant.find_one.await_args.args[0] == {"id": "tenant-1", "company_id": "company-1"}
    assert apartment.find_one.await_args.args[0] == {"id": "apt-1", "company_id": "company-1"}


@pytest.mark.parametrize("body,expected", [
    ("Beste Test Huurder, uw stroom wordt afgesloten.", "Beste Test Huurder, uw stroom wordt afgesloten."),
    ("Uw stroom is weer aangesloten.", "Beste Test Huurder, Uw stroom is weer aangesloten."),
])
def test_tenant_greeting_is_added_once(monkeypatch, body, expected):
    import server
    import budgetsms_service

    history = SimpleNamespace(insert_one=AsyncMock(), update_one=AsyncMock())
    tenants = SimpleNamespace(find_one=AsyncMock(return_value={"name": "Test Huurder"}))
    send = AsyncMock(return_value={"message_id": "123"})
    monkeypatch.setattr(server, "db", SimpleNamespace(sms_history=history, tenants=tenants))
    monkeypatch.setattr(budgetsms_service, "send_sms", send)
    asyncio.run(server._send_company_sms("company-1", {}, "+5971234567", body, "Stroommelding", tenant_id="tenant-1"))
    assert send.await_args.args[2] == expected


def test_tenant_greeting_is_included_in_length_validation(monkeypatch):
    import server
    import budgetsms_service
    from messente_service import MessenteError

    history = SimpleNamespace(insert_one=AsyncMock(), update_one=AsyncMock())
    tenants = SimpleNamespace(find_one=AsyncMock(return_value={"name": "Test Huurder"}))
    send = AsyncMock()
    monkeypatch.setattr(server, "db", SimpleNamespace(sms_history=history, tenants=tenants))
    monkeypatch.setattr(budgetsms_service, "send_sms", send)
    with pytest.raises(MessenteError, match="te lang"):
        asyncio.run(server._send_company_sms(
            "company-1", {}, "+5971234567", "a" * 150, "Factuur", tenant_id="tenant-1",
        ))
    send.assert_not_awaited()
    history.insert_one.assert_not_awaited()


@pytest.mark.parametrize("body,purpose", [
    ("Uw PIN: 1234", "PIN-herstel"),
    ("Uw code is 123456", "Wachtwoordherstel"),
    ("Hallo, 123456 voor u. https://example.test/bericht/geheim", "Vrij bericht"),
])
def test_sms_history_encrypts_full_security_message(monkeypatch, body, purpose):
    import server
    import budgetsms_service
    from settings_service import decrypt

    insert = AsyncMock()
    monkeypatch.setattr(server, "db", SimpleNamespace(sms_history=SimpleNamespace(insert_one=insert, update_one=AsyncMock())))
    monkeypatch.setattr(budgetsms_service, "send_sms", AsyncMock(return_value={"message_id": "123"}))
    asyncio.run(server._send_company_sms("company-1", {}, "+5971234567", body, purpose))
    record = insert.await_args.args[0]
    assert body not in repr(record)
    assert decrypt(record["message_encrypted"]) == body


def test_sms_history_returns_decrypted_full_text_without_ciphertext(monkeypatch):
    import server
    from settings_service import encrypt

    body = "Factuur: https://example.test/bericht/geheim\nUw code: 1234"
    record = {"_id": "record", "message_encrypted": encrypt(body), "apartment_number": "A1"}
    cursor = SimpleNamespace(sort=lambda *args: SimpleNamespace(to_list=AsyncMock(return_value=[record])))
    monkeypatch.setattr(server, "db", SimpleNamespace(sms_history=SimpleNamespace(find=lambda *args: cursor)))
    result = asyncio.run(server.sms_history({"role": "admin", "active_company_id": "company-1"}))
    assert result[0]["id"] == "record"
    assert result[0]["message"] == body
    assert result[0]["apartment_number"] == "A1"
    assert "message_encrypted" not in result[0]


def test_delete_sms_history_is_scoped_and_allows_any_status(monkeypatch):
    import server

    delete = AsyncMock(return_value=SimpleNamespace(deleted_count=1))
    monkeypatch.setattr(server, "db", SimpleNamespace(sms_history=SimpleNamespace(delete_one=delete)))
    assert asyncio.run(server.delete_sms_history("record", {"role": "admin", "active_company_id": "company-1"})) == {"ok": True}
    assert delete.await_args.args[0] == {"_id": "record", "company_id": "company-1"}
    delete.return_value = SimpleNamespace(deleted_count=0)
    with pytest.raises(server.HTTPException) as error:
        asyncio.run(server.delete_sms_history("record", {"role": "admin", "active_company_id": "company-2"}))
    assert error.value.status_code == 404


@pytest.mark.parametrize("role,expected", [("admin", 200), ("boekhouder", 403)])
def test_delete_sms_history_requires_admin(monkeypatch, role, expected):
    import server

    delete = AsyncMock(return_value=SimpleNamespace(deleted_count=1))
    monkeypatch.setattr(server, "db", SimpleNamespace(sms_history=SimpleNamespace(delete_one=delete)))
    monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user,
                        lambda: {"role": role, "active_company_id": "company-1"})

    async def request():
        async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as client:
            return await client.delete("/api/sms/history/record")

    assert asyncio.run(request()).status_code == expected
    if expected == 403:
        delete.assert_not_awaited()


def test_sms_without_public_https_does_not_claim_delivery(monkeypatch):
    import server
    import budgetsms_service

    insert, update = AsyncMock(), AsyncMock()
    send = AsyncMock(return_value={"message_id": "123"})
    monkeypatch.setattr(server, "db", SimpleNamespace(sms_history=SimpleNamespace(insert_one=insert, update_one=update)))
    monkeypatch.setattr(budgetsms_service, "send_sms", send)
    monkeypatch.setenv("APP_PUBLIC_URL", "http://localhost:3000")
    asyncio.run(server._send_company_sms("company-1", {}, "+5971234567", "Test", "Testbericht"))
    assert "dlr_url" not in send.await_args.kwargs
    assert update.await_args_list[-1].args[1]["$set"]["status"] == "status_unavailable"


def test_sms_records_provider_cost_without_message_content(monkeypatch):
    import server
    import budgetsms_service

    update = AsyncMock()
    monkeypatch.setattr(server, "db", SimpleNamespace(sms_history=SimpleNamespace(insert_one=AsyncMock(), update_one=update)))
    monkeypatch.setattr(budgetsms_service, "send_sms", AsyncMock(
        return_value={"message_id": "123", "cost_eur": "0.055", "segments": 2},
    ))
    asyncio.run(server._send_company_sms("company-1", {}, "+5971234567", "Test", "Testbericht"))
    assert update.await_args.args[1]["$set"] == {
        "message_id": "123", "status": "status_unavailable", "cost_eur": "0.055", "segments": 2,
    }


@pytest.mark.parametrize("code,status", [("0", "ACK"), ("1", "DELIVRD"), ("3", "FAILED"),
                                         ("5", "EXPIRED"), ("13", "UNKNOWN")])
def test_refresh_budget_status_is_scoped_and_maps_provider_status(monkeypatch, code, status):
    import server
    import budgetsms_service

    collection = SimpleNamespace(find_one=AsyncMock(return_value={"message_id": "123"}), update_one=AsyncMock())
    monkeypatch.setattr(server, "db", SimpleNamespace(sms_history=collection))
    monkeypatch.setattr(budgetsms_service, "check_status", AsyncMock(return_value=code))
    assert asyncio.run(server._refresh_budgetsms_status("record", "company-1", {})) == {"ok": True}
    assert collection.find_one.await_args.args[0] == {
        "_id": "record", "company_id": "company-1", "provider": "budgetsms",
    }
    query, changes = collection.update_one.await_args.args
    assert query["company_id"] == "company-1"
    assert changes["$set"]["status"] == status


def test_refresh_status_rejects_another_company_message(monkeypatch):
    import server
    import budgetsms_service

    collection = SimpleNamespace(find_one=AsyncMock(return_value=None), update_one=AsyncMock())
    send = AsyncMock()
    monkeypatch.setattr(server, "db", SimpleNamespace(sms_history=collection))
    monkeypatch.setattr(budgetsms_service, "check_status", send)
    with pytest.raises(server.HTTPException) as exc:
        asyncio.run(server._refresh_budgetsms_status("record", "company-2", {}))
    assert exc.value.status_code == 404
    send.assert_not_awaited()


def test_refresh_status_surfaces_provider_errors_without_overwriting(monkeypatch):
    import server
    import budgetsms_service
    from messente_service import MessenteError

    collection = SimpleNamespace(find_one=AsyncMock(return_value={"message_id": "123"}), update_one=AsyncMock())
    monkeypatch.setattr(server, "db", SimpleNamespace(sms_history=collection))
    monkeypatch.setattr(budgetsms_service, "check_status", AsyncMock(side_effect=MessenteError("Fout")))
    with pytest.raises(server.HTTPException) as exc:
        asyncio.run(server._refresh_budgetsms_status("record", "company-1", {}))
    assert exc.value.status_code == 502
    collection.update_one.assert_not_awaited()


def test_budget_dlr_verifies_provider_status_before_updating(monkeypatch):
    import server
    import budgetsms_service

    doc = {"_id": "record", "company_id": "company-1", "to": "+5971234567", "message_id": "123"}
    collection = SimpleNamespace(find_one=AsyncMock(side_effect=[doc, {"message_id": "123"}]), update_one=AsyncMock())
    monkeypatch.setattr(server, "db", SimpleNamespace(sms_history=collection))
    monkeypatch.setattr(server, "get_company_section", AsyncMock(return_value={"account": "company"}))
    provider = AsyncMock(return_value="1")
    monkeypatch.setattr(budgetsms_service, "check_status", provider)

    async def request():
        async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as client:
            return await client.get("/api/public/budgetsms/dlr", params={
                "customid": "a" * 32, "id": "123", "to": "5971234567", "status": "3", "date": "1760000000",
            })

    assert asyncio.run(request()).status_code == 200
    provider.assert_awaited_once_with({"account": "company"}, "123")
    assert collection.update_one.await_args.args[1]["$set"]["status"] == "DELIVRD"


@pytest.mark.parametrize("doc,expected", [
    ({"_id": "record", "company_id": "company-1", "to": "+5971234567"}, 503),
    ({"_id": "record", "company_id": "company-1", "to": "+5971234567", "message_id": "999"}, 200),
    ({"_id": "record", "company_id": "company-1", "to": "+5979999999", "message_id": "123"}, 200),
    (None, 200),
])
def test_budget_dlr_retries_race_and_does_not_update_mismatched_messages(monkeypatch, doc, expected):
    import server
    import budgetsms_service

    collection = SimpleNamespace(find_one=AsyncMock(return_value=doc), update_one=AsyncMock())
    monkeypatch.setattr(server, "db", SimpleNamespace(sms_history=collection))
    provider = AsyncMock()
    monkeypatch.setattr(budgetsms_service, "check_status", provider)
    async def request():
        async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as client:
            return await client.get("/api/public/budgetsms/dlr", params={
                "customid": "a" * 32, "id": "123", "to": "5971234567", "status": "1", "date": "1760000000",
            })

    assert asyncio.run(request()).status_code == expected
    provider.assert_not_awaited()
    collection.update_one.assert_not_awaited()


@pytest.mark.parametrize("origin,valid", [
    ("https://app.example.com", True), ("http://127.0.0.1:3000", False),
    ("https://127.0.0.1", False), ("https://app.example.com/path", False),
    ("https://user@app.example.com", False),
])
def test_callback_url_requires_public_https_origin(monkeypatch, origin, valid):
    import server
    monkeypatch.setenv("APP_PUBLIC_URL", origin)
    if valid:
        assert server._budgetsms_callback_url() == {"url": origin + "/api/public/budgetsms/dlr"}
    else:
        with pytest.raises(server.HTTPException):
            server._budgetsms_callback_url()


def test_unconfirmed_sms_is_not_reported_as_delivered(monkeypatch):
    import server
    import messente_service
    import budgetsms_service

    update = AsyncMock()
    monkeypatch.setattr(server, "db", SimpleNamespace(sms_history=SimpleNamespace(insert_one=AsyncMock(), update_one=update)))
    monkeypatch.setattr(budgetsms_service, "send_sms", AsyncMock(
        side_effect=messente_service.MessenteError("Network error", delivery_uncertain=True),
    ))
    with pytest.raises(messente_service.MessenteError):
        asyncio.run(server._send_company_sms("company-1", {}, "+5971234567", "Test", "Testbericht"))
    assert update.await_args.args[1]["$set"]["status"] == "unconfirmed"


def test_delivery_callback_authenticates_and_records_status(monkeypatch):
    import server
    from settings_service import encrypt

    update = AsyncMock()
    monkeypatch.setattr(server, "db", SimpleNamespace(sms_history=SimpleNamespace(
        find_one=AsyncMock(return_value={"to": "+5971234567", "callback_secret": encrypt("secret"), "message_id": "sms-1"}),
        update_one=update,
    )))
    body = json.dumps({
        "channel": "sms", "to": "+5971234567", "message_id": "sms-1",
        "omnimessage_id": "omni-1", "status": "DELIVRD", "timestamp": "2026-01-01T10:00:00",
    }).encode()
    signature = hmac.new(b"secret", body, hashlib.sha256).hexdigest()

    async def requests():
        async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as client:
            bad = await client.post("/api/public/messente/sms-status/id", content=body, headers={"X-Messente-Signature": "bad"})
            good = await client.post("/api/public/messente/sms-status/id", content=body, headers={"X-Messente-Signature": signature})
            return bad, good

    bad, good = asyncio.run(requests())
    assert bad.status_code == 401
    assert good.status_code == 200
    update.assert_awaited_once()
    assert update.await_args.args[1]["$set"]["status"] == "DELIVRD"
    assert "$lt" in update.await_args.args[0]["$or"][1]["status_at"]


def test_sms_history_is_scoped_to_company(monkeypatch):
    import server

    to_list = AsyncMock(return_value=[])
    find = lambda *args: SimpleNamespace(sort=lambda *args: SimpleNamespace(to_list=to_list))
    calls = []

    def scoped_find(*args):
        calls.append(args)
        return find(*args)
    collection = SimpleNamespace(find=scoped_find)
    monkeypatch.setattr(server, "db", SimpleNamespace(sms_history=collection))
    assert asyncio.run(server.sms_history({"role": "admin", "active_company_id": "company-1"})) == []
    assert calls[0][0] == {"company_id": "company-1"}


def test_sms_history_paginates_with_stable_tiebreaker_and_company_scope(monkeypatch):
    import server

    calls = []
    def find(*args):
        calls.append(args)
        return SimpleNamespace(sort=lambda *sort_args: (
            calls.append(sort_args) or SimpleNamespace(to_list=AsyncMock(return_value=[]))
        ))
    monkeypatch.setattr(server, "db", SimpleNamespace(sms_history=SimpleNamespace(find=find)))
    result = asyncio.run(server.sms_history(
        {"role": "admin", "active_company_id": "company-1"},
        before="2026-01-01T10:00:00+00:00", before_id="record-2",
    ))
    assert result == []
    assert calls[0][0] == {"company_id": "company-1", "$or": [
        {"created_at": {"$lt": "2026-01-01T10:00:00+00:00"}},
        {"created_at": "2026-01-01T10:00:00+00:00", "_id": {"$lt": "record-2"}},
    ]}
    assert calls[1] == ([("created_at", -1), ("_id", -1)],)


@pytest.mark.parametrize("before,before_id", [("date", None), (None, "id"), ("x" * 65, "id")])
def test_sms_history_rejects_incomplete_or_oversized_cursor(before, before_id):
    import server

    with pytest.raises(server.HTTPException) as error:
        asyncio.run(server.sms_history(
            {"role": "admin", "active_company_id": "company-1"}, before=before, before_id=before_id,
        ))
    assert error.value.status_code == 400


@pytest.mark.parametrize("role,expected", [("admin", 200), ("boekhouder", 403)])
def test_sms_history_requires_admin(monkeypatch, role, expected):
    import server
    from settings_service import encrypt

    body = "Uw code is 1234. https://example.test/geheim"
    cursor = SimpleNamespace(sort=lambda *args: SimpleNamespace(to_list=AsyncMock(return_value=[
        {"_id": "record", "message_encrypted": encrypt(body)},
    ])))
    find = lambda *args: cursor
    monkeypatch.setattr(server, "db", SimpleNamespace(sms_history=SimpleNamespace(find=find)))
    monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user,
                        lambda: {"role": role, "active_company_id": "company-1"})

    async def request():
        async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as client:
            return await client.get("/api/sms/history")

    response = asyncio.run(request())
    assert response.status_code == expected
    if expected == 200:
        assert response.json()[0]["message"] == body
    else:
        assert body not in response.text


@pytest.mark.parametrize("role,expected", [("superadmin", 200), ("admin", 403)])
def test_platform_sms_history_requires_superadmin(monkeypatch, role, expected):
    import server

    cursor = SimpleNamespace(sort=lambda *args: SimpleNamespace(to_list=AsyncMock(return_value=[])))
    monkeypatch.setattr(server, "db", SimpleNamespace(platform_sms_events=SimpleNamespace(find=lambda *args: cursor)))
    monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user,
                        lambda: {"role": role, "active_company_id": "company-1"})

    async def request():
        async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as client:
            return await client.get("/api/superadmin/platform-sms-history")

    assert asyncio.run(request()).status_code == expected


@pytest.mark.parametrize("path,role,expected", [
    ("/api/settings/messente/credit", "boekhouder", 403),
    ("/api/superadmin/settings/messente/credit", "admin", 403),
    ("/api/sms/history/record/status", "boekhouder", 403),
    ("/api/superadmin/platform-sms-history/record/status", "admin", 403),
])
def test_credit_and_refresh_endpoints_reject_unauthorized_roles(monkeypatch, path, role, expected):
    import server
    monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user,
                        lambda: {"role": role, "active_company_id": "company-1"})

    async def request():
        async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as client:
            if path.endswith("/credit"):
                return await client.get(path)
            return await client.post(path)

    assert asyncio.run(request()).status_code == expected


def test_platform_sms_history_reports_delivery_receipts(monkeypatch):
    import server

    events = [{"email": "owner@example.test", "status": "accepted", "sms_record_id": "event-1"}]
    reports = [{"_id": "event-1", "status": "DELIVRD", "status_at": "2026-12-12T12:00:00Z"}]
    event_cursor = SimpleNamespace(sort=lambda *args: SimpleNamespace(to_list=AsyncMock(return_value=events)))
    report_cursor = SimpleNamespace(to_list=AsyncMock(return_value=reports))
    monkeypatch.setattr(server, "db", SimpleNamespace(
        platform_sms_events=SimpleNamespace(find=lambda *args: event_cursor),
        sms_history=SimpleNamespace(find=lambda *args: report_cursor),
    ))
    result = asyncio.run(server.platform_sms_history({"role": "superadmin"}))
    assert result[0]["status"] == "DELIVRD"
    assert "sms_record_id" not in result[0]
