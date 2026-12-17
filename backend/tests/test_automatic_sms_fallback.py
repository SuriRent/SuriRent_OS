import asyncio
import hashlib
import hmac
import json
import logging
import os
import secrets
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Optional
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException, Request

import messente_service
from settings_service import decrypt
from test_apk_storage_unit import Cursor, load_server_functions


def matches(record, query):
    for key, value in query.items():
        if key == "$or":
            if not any(matches(record, alternative) for alternative in value):
                return False
            continue
        actual = record.get(key)
        if isinstance(value, dict):
            if "$in" in value and actual not in value["$in"]:
                return False
            if "$gt" in value and (actual is None or actual <= value["$gt"]):
                return False
            if "$lt" in value and (actual is None or actual >= value["$lt"]):
                return False
            if "$exists" in value and (key in record) != value["$exists"]:
                return False
        elif actual != value:
            return False
    return True


class History:
    def __init__(self):
        self.rows = []

    async def insert_one(self, row):
        self.rows.append(dict(row))

    async def find_one(self, query):
        return next((dict(row) for row in self.rows if matches(row, query)), None)

    async def update_one(self, query, update):
        row = next((row for row in self.rows if matches(row, query)), None)
        if row is not None:
            row.update(update["$set"])
        return SimpleNamespace(matched_count=int(row is not None))

    async def find_one_and_update(self, query, update):
        previous = await self.find_one(query)
        if previous is not None:
            await self.update_one(query, update)
        return previous

    async def update_many(self, query, update):
        for row in self.rows:
            if matches(row, query):
                row.update(update["$set"])

    def find(self, query, projection):
        return HistoryCursor([
            {key: value for key, value in row.items() if projection.get(key) == 1}
            for row in self.rows if matches(row, query)
        ])


class HistoryCursor:
    def __init__(self, rows):
        self.rows = rows

    def limit(self, count):
        self.rows = self.rows[:count]
        return self

    def sort(self, *args):
        return self

    async def to_list(self, count):
        return self.rows[:count]

    def __aiter__(self):
        async def iterate():
            for row in self.rows:
                yield row
        return iterate()


CFG = {
    "enabled": True, "sms_from": "SuriRent", "whatsapp_from": "+14155550100",
    "api_password": "test-secret", "reminder_template": "reminder",
}
PAYLOAD = {"body": "WhatsApp herinnering", "template_kind": "reminder",
           "variables": messente_service.whatsapp_variables("A", "B", "SRD 75", "F-1", "https://example.com")}


@pytest.fixture
def env(monkeypatch):
    from routes import _deps

    monkeypatch.setattr(_deps, "require_role", lambda role: lambda: None)
    monkeypatch.setattr(_deps, "get_current_user", lambda: None)
    monkeypatch.setattr(_deps, "get_kiosk_session", lambda: None)
    monkeypatch.setattr(_deps, "get_tenant_session", lambda: None)
    history = History()
    sms = AsyncMock(return_value={
        "omnimessage_id": "omni-1", "messages": [{"channel": "sms", "message_id": "sms-1"}],
    })
    whatsapp = AsyncMock(return_value={"omnimessage_id": "wa-1"})
    monkeypatch.setattr(messente_service, "send_sms", sms)
    monkeypatch.setattr(messente_service, "send_whatsapp", whatsapp)
    monkeypatch.setenv("APP_PUBLIC_URL", "https://example.com")
    context = {
        "Optional": Optional, "HTTPException": HTTPException, "Request": Request,
        "Depends": lambda dependency: None, "require_role": lambda *roles: None,
        "_logging": logging, "__name__": "automatic_sms_test",
        "db": SimpleNamespace(sms_history=history),
        "now_utc": lambda: datetime.now(timezone.utc), "iso": lambda dt: dt.isoformat(),
        "get_company_section": AsyncMock(return_value=CFG),
        "_SMS_FAILED_STATUSES": ("rejected", "UNDELIV", "FAILED", "REJECTD", "EXPIRED", "NACK"),
        "secrets": secrets, "json": json, "timedelta": timedelta, "datetime": datetime,
        "timezone": timezone, "hmac": hmac, "hashlib": hashlib, "asyncio": asyncio, "os": os,
        "company_id_of": lambda user: "company",
    }
    load_server_functions(
        "_send_company_sms", "_send_sms_whatsapp_fallback", "_messente_send",
        "messente_sms_status", "_send_upcoming_invoice_reminders",
        "_sms_whatsapp_fallback_loop", "sms_history", "_utility_order_process", namespace=context,
    )
    return context, history, sms, whatsapp


def send(context, fallback=PAYLOAD):
    return asyncio.run(context["_send_company_sms"](
        "company", CFG, "+5971234567", "Herinnering F-1 SRD 75", "Betalingsherinnering",
        whatsapp_fallback=fallback,
    ))


def test_sms_is_first_and_acceptance_does_not_trigger_whatsapp(env):
    context, history, sms, whatsapp = env
    assert send(context)["channel"] == "sms"
    sms.assert_awaited_once()
    whatsapp.assert_not_awaited()
    record = history.rows[0]
    assert record["status"] == "accepted"
    assert "WhatsApp herinnering" not in repr(record)
    assert json.loads(decrypt(record["whatsapp_fallback"])) == PAYLOAD


def test_gatewayapi_selection_records_acceptance_without_fabricating_delivery_status(env, monkeypatch):
    import gatewayapi_service

    context, history, sms, whatsapp = env
    gateway = AsyncMock(return_value={"msg_id": "gateway-1"})
    monkeypatch.setattr(gatewayapi_service, "send_sms", gateway)
    cfg = {**CFG, "sms_provider": "gatewayapi", "gatewayapi_sender": "SuriRent"}
    result = asyncio.run(context["_send_company_sms"](
        "company", cfg, "+5971234567", "Test", "Testbericht", whatsapp_fallback=PAYLOAD,
    ))
    assert result["channel"] == "sms"
    assert history.rows[0]["provider"] == "gatewayapi"
    assert history.rows[0]["message_id"] == "gateway-1"
    assert history.rows[0]["status"] == "status_unavailable"
    assert history.rows[0]["callback_secret"] is None
    sms.assert_not_awaited()
    whatsapp.assert_not_awaited()


def test_budgetsms_selection_records_id_without_claiming_delivery(env, monkeypatch):
    import budgetsms_service

    context, history, sms, whatsapp = env
    send_budget = AsyncMock(return_value={"message_id": "12345678"})
    monkeypatch.setattr(budgetsms_service, "send_sms", send_budget)
    cfg = {**CFG, "sms_provider": "budgetsms", "budgetsms_sender": "SuriRent"}
    result = asyncio.run(context["_send_company_sms"](
        "company", cfg, "+5971234567", "Test", "Testbericht", whatsapp_fallback=PAYLOAD,
    ))
    assert result["channel"] == "sms"
    assert history.rows[0]["provider"] == "budgetsms"
    assert history.rows[0]["message_id"] == "12345678"
    assert history.rows[0]["status"] == "status_unavailable"
    assert history.rows[0]["callback_secret"] is None
    sms.assert_not_awaited()
    whatsapp.assert_not_awaited()


@pytest.mark.parametrize("uncertain", [False, True])
def test_budgetsms_fallback_only_for_confirmed_rejection(env, monkeypatch, uncertain):
    import budgetsms_service

    context, history, sms, whatsapp = env
    monkeypatch.setattr(budgetsms_service, "send_sms", AsyncMock(
        side_effect=messente_service.MessenteError("failed", delivery_uncertain=uncertain),
    ))
    cfg = {**CFG, "sms_provider": "budgetsms"}
    attempt = context["_send_company_sms"](
        "company", cfg, "+5971234567", "Test", "Testbericht", whatsapp_fallback=PAYLOAD,
    )
    if uncertain:
        with pytest.raises(messente_service.MessenteError):
            asyncio.run(attempt)
        assert history.rows[0]["status"] == "unconfirmed"
        whatsapp.assert_not_awaited()
    else:
        assert asyncio.run(attempt)["channel"] == "whatsapp"
        whatsapp.assert_awaited_once()
    sms.assert_not_awaited()


@pytest.mark.parametrize("uncertain", [False, True])
def test_gatewayapi_fallback_only_for_confirmed_rejection(env, monkeypatch, uncertain):
    import gatewayapi_service

    context, history, sms, whatsapp = env
    monkeypatch.setattr(gatewayapi_service, "send_sms", AsyncMock(
        side_effect=messente_service.MessenteError("failed", delivery_uncertain=uncertain),
    ))
    cfg = {**CFG, "sms_provider": "gatewayapi"}

    async def attempt():
        return await context["_send_company_sms"](
            "company", cfg, "+5971234567", "Test", "Testbericht", whatsapp_fallback=PAYLOAD,
        )

    if uncertain:
        with pytest.raises(messente_service.MessenteError):
            asyncio.run(attempt())
        assert history.rows[0]["status"] == "unconfirmed"
        whatsapp.assert_not_awaited()
    else:
        assert asyncio.run(attempt())["channel"] == "whatsapp"
        whatsapp.assert_awaited_once()
    sms.assert_not_awaited()


def test_immediate_rejection_uses_whatsapp_once(env):
    context, history, sms, whatsapp = env
    sms.side_effect = messente_service.MessenteError("SMS refused")
    assert send(context)["channel"] == "whatsapp"
    record = history.rows[0]
    assert record["status"] == "rejected"
    assert record["fallback_status"] == "accepted"
    asyncio.run(context["_send_sms_whatsapp_fallback"](record["_id"]))
    whatsapp.assert_awaited_once()


def test_uncertain_sms_or_manual_send_does_not_trigger_fallback(env):
    context, history, sms, whatsapp = env
    sms.side_effect = messente_service.MessenteError("Timeout", delivery_uncertain=True)
    with pytest.raises(messente_service.MessenteError):
        send(context)
    assert history.rows[0]["status"] == "unconfirmed"
    whatsapp.assert_not_awaited()
    sms.side_effect = messente_service.MessenteError("Refused")
    with pytest.raises(messente_service.MessenteError):
        send(context, fallback=None)
    whatsapp.assert_not_awaited()


def test_failed_whatsapp_does_not_report_success_or_repeat(env):
    context, history, sms, whatsapp = env
    sms.side_effect = messente_service.MessenteError("Refused")
    whatsapp.side_effect = messente_service.MessenteError("WA refused")
    with pytest.raises(messente_service.MessenteError):
        send(context)
    assert history.rows[0]["fallback_status"] == "failed"
    asyncio.run(context["_send_sms_whatsapp_fallback"](history.rows[0]["_id"]))
    whatsapp.assert_awaited_once()


def test_uncertain_whatsapp_is_visible_and_never_retried(env):
    context, history, sms, whatsapp = env
    sms.side_effect = messente_service.MessenteError("Refused")
    whatsapp.side_effect = messente_service.MessenteError("Timeout", delivery_uncertain=True)
    with pytest.raises(messente_service.MessenteError):
        send(context)
    assert history.rows[0]["fallback_status"] == "unconfirmed"
    asyncio.run(context["_send_sms_whatsapp_fallback"](history.rows[0]["_id"]))
    whatsapp.assert_awaited_once()


def test_sms_length_rejection_can_use_whatsapp_without_sending_sms(env):
    context, history, sms, whatsapp = env
    result = asyncio.run(context["_send_company_sms"](
        "company", CFG, "+5971234567", "A" * 161, "Herinnering", whatsapp_fallback=PAYLOAD,
    ))
    assert result["channel"] == "whatsapp"
    assert history.rows[0]["status"] == "rejected"
    sms.assert_not_awaited()
    whatsapp.assert_awaited_once()


def test_history_never_exposes_encrypted_payload_or_callback_secret(env):
    context, _, _, _ = env
    send(context)
    result = asyncio.run(context["sms_history"](user={}))
    assert len(result) == 1
    assert result[0]["fallback_status"] == "pending"
    assert "whatsapp_fallback" not in result[0]
    assert "callback_secret" not in result[0]


def test_worker_recovers_saved_failure_expires_old_payloads_and_does_not_retry_uncertain(env):
    context, history, _, whatsapp = env
    for _ in range(3):
        send(context)
    pending, expired, interrupted = history.rows
    pending["status"] = "FAILED"
    expired.update(status="FAILED", fallback_expires_at="2000-01-01")
    interrupted.update(status="FAILED", fallback_status="sending", fallback_started_at="2000-01-01")

    async def stop_loop(delay):
        raise asyncio.CancelledError

    context["asyncio"] = SimpleNamespace(sleep=stop_loop)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(context["_sms_whatsapp_fallback_loop"]())
    assert pending["fallback_status"] == "accepted"
    assert expired["fallback_status"] == "expired"
    assert interrupted["fallback_status"] == "unconfirmed"
    whatsapp.assert_awaited_once()


async def callback(context, record, status, timestamp="2026-12-09T12:00:00Z", valid=True, **changes):
    body = json.dumps({
        "channel": "sms", "to": record["to"], "status": status, "timestamp": timestamp,
        "message_id": "sms-1", "omnimessage_id": "omni-1", **changes,
    }).encode()
    signature = hmac.new(b"test-secret", body, hashlib.sha256).hexdigest() if valid else "bad"

    async def receive():
        return {"type": "http.request", "body": body}

    request = Request({"type": "http", "headers": [(b"x-messente-signature", signature.encode())]}, receive)
    return await context["messente_sms_status"](record["_id"], request)


@pytest.mark.parametrize("status", ["UNDELIV", "FAILED", "REJECTD", "EXPIRED", "NACK"])
def test_later_failed_delivery_triggers_exactly_one_whatsapp(env, status):
    context, history, _, whatsapp = env
    send(context)
    record = history.rows[0]
    asyncio.run(callback(context, record, status))
    asyncio.run(callback(context, record, status))
    assert record["fallback_status"] == "accepted"
    whatsapp.assert_awaited_once()


@pytest.mark.parametrize("status", ["ACK", "DELIVRD", "SEEN", "UNKNOWN"])
def test_delivered_pending_or_unknown_sms_never_triggers_whatsapp(env, status):
    context, history, _, whatsapp = env
    send(context)
    asyncio.run(callback(context, history.rows[0], status))
    whatsapp.assert_not_awaited()


def test_invalid_or_older_callback_cannot_trigger_whatsapp(env):
    context, history, _, whatsapp = env
    send(context)
    record = history.rows[0]
    with pytest.raises(HTTPException) as error:
        asyncio.run(callback(context, record, "FAILED", valid=False))
    assert error.value.status_code == 401
    asyncio.run(callback(context, record, "DELIVRD", timestamp="2026-12-09T12:01:00Z"))
    asyncio.run(callback(context, record, "FAILED"))
    asyncio.run(callback(context, record, "FAILED", timestamp="2026-12-09T12:02:00Z"))
    whatsapp.assert_not_awaited()


@pytest.mark.parametrize("field", ["to", "message_id", "omnimessage_id"])
def test_authenticated_report_for_wrong_message_cannot_trigger_fallback(env, field):
    context, history, _, whatsapp = env
    send(context)
    with pytest.raises(HTTPException) as error:
        asyncio.run(callback(context, history.rows[0], "FAILED", **{field: "other"}))
    assert error.value.status_code == 400
    assert history.rows[0]["status"] == "accepted"
    whatsapp.assert_not_awaited()


def test_expired_code_and_concurrent_workers_do_not_duplicate_fallback(env):
    context, history, _, whatsapp = env
    send(context)
    record = history.rows[0]
    record.update(status="FAILED", fallback_expires_at="2000-01-01")
    asyncio.run(context["_send_sms_whatsapp_fallback"](record["_id"]))
    whatsapp.assert_not_awaited()
    record["fallback_expires_at"] = "2099-01-01"

    async def concurrent():
        await asyncio.gather(context["_send_sms_whatsapp_fallback"](record["_id"]),
                             context["_send_sms_whatsapp_fallback"](record["_id"]))
    asyncio.run(concurrent())
    whatsapp.assert_awaited_once()


def test_automatic_invoice_reminders_send_sms_first_and_keep_dedup(env, monkeypatch):
    from routes import rent_checkout
    monkeypatch.setattr(rent_checkout, "send_automatic_invoice_checkout", AsyncMock(return_value=None))
    context, history, sms, whatsapp = env
    markers = []
    invoice = {"id": "invoice", "company_id": "company", "tenant_id": "tenant", "amount": 100,
               "paid_amount": 25, "invoice_number": "F-1",
               "due_date": (date.today() + timedelta(days=1)).isoformat()}

    async def section(_cid, name):
        return CFG if name == "messente" else {"enabled": False}

    async def insert(marker):
        markers.append(marker)

    context.update({
        "db": SimpleNamespace(
            sms_history=history,
            company_settings=SimpleNamespace(find=lambda *args: Cursor([
                {"company_id": "company", "invoicing": {"reminder_days_before": 3}},
            ])),
            invoices=SimpleNamespace(find=lambda *args: Cursor([invoice])),
            tenants=SimpleNamespace(find_one=AsyncMock(return_value={
                "id": "tenant", "name": "Huurder", "phone": "+5971234567",
            })),
            companies=SimpleNamespace(find_one=AsyncMock(return_value={"name": "Bedrijf"})),
            sent_upcoming_invoice_reminders=SimpleNamespace(
                find_one=AsyncMock(side_effect=lambda *args: markers[0] if markers else None),
                insert_one=AsyncMock(side_effect=insert),
            ),
        ),
        "get_company_section": section, "whatsapp_variables": messente_service.whatsapp_variables,
        "_public_url": lambda path: f"https://example.com{path}",
        "_notify_tenant": AsyncMock(), "_notify_company_admins": AsyncMock(),
    })
    asyncio.run(context["_send_upcoming_invoice_reminders"]())
    asyncio.run(context["_send_upcoming_invoice_reminders"]())
    sms.assert_awaited_once()
    whatsapp.assert_not_awaited()
    assert markers[0]["sms_ok"] is True
    assert markers[0]["wa_ok"] is False
    assert "SRD 75.00" in sms.await_args.args[2]


def test_admin_reminder_run_only_sends_for_active_company(env, monkeypatch):
    from routes import rent_checkout

    monkeypatch.setattr(rent_checkout, "send_automatic_invoice_checkout", AsyncMock(return_value=None))
    context, history, sms, _ = env
    settings = [{"company_id": cid, "invoicing": {"reminder_days_before": 3}}
                for cid in ("company-a", "company-b")]
    invoices = [{
        "id": f"invoice-{cid}", "company_id": cid, "tenant_id": f"tenant-{cid}",
        "status": "open", "amount": 100, "paid_amount": 0, "invoice_number": "F-1",
        "due_date": (date.today() + timedelta(days=1)).isoformat(),
    } for cid in ("company-a", "company-b")]
    tenants = {f"tenant-{cid}": {"id": f"tenant-{cid}", "name": "Test",
                                "phone": f"+597812345{index}"}
               for index, cid in enumerate(("company-a", "company-b"))}

    async def section(_cid, name):
        return CFG if name == "messente" else {"enabled": False}

    context.update({
        "db": SimpleNamespace(
            sms_history=history,
            company_settings=SimpleNamespace(find=lambda query, *args: Cursor([
                row for row in settings if matches(row, query)
            ])),
            invoices=SimpleNamespace(find=lambda query, *args: Cursor([
                row for row in invoices if row["company_id"] == query["company_id"]
            ])),
            tenants=SimpleNamespace(find_one=AsyncMock(side_effect=lambda query, *args: tenants[query["id"]])),
            companies=SimpleNamespace(find_one=AsyncMock(return_value={"name": "Bedrijf"})),
            sent_upcoming_invoice_reminders=SimpleNamespace(
                find_one=AsyncMock(return_value=None), insert_one=AsyncMock(),
            ),
        ),
        "get_company_section": section, "whatsapp_variables": messente_service.whatsapp_variables,
        "_public_url": lambda path: f"https://example.com{path}",
        "_notify_tenant": AsyncMock(), "_notify_company_admins": AsyncMock(),
        "company_id_of": lambda user: user.get("company_id"), "get_current_user": lambda: None,
    })
    load_server_functions("admin_run_upcoming_invoice_reminders", namespace=context)
    asyncio.run(context["admin_run_upcoming_invoice_reminders"](
        user={"role": "admin", "company_id": "company-a"},
    ))
    sms.assert_awaited_once()
    assert sms.await_args.args[1] == tenants["tenant-company-a"]["phone"]

    with pytest.raises(HTTPException) as error:
        asyncio.run(context["admin_run_upcoming_invoice_reminders"](user={"role": "admin"}))
    assert error.value.status_code == 400
    sms.assert_awaited_once()


@pytest.mark.parametrize("channel,expected", [("sms", "accepted"), ("whatsapp", "whatsapp_accepted")])
def test_utility_order_uses_sms_fallback_and_reports_actual_channel(env, channel, expected):
    context, _, _, whatsapp = env
    order = {"id": "order", "company_id": "company", "recipients": [{
        "employee_id": "employee", "name": "Medewerker", "sms": {"status": "pending"},
    }]}
    send_sms = AsyncMock(return_value={"channel": channel})
    updates = AsyncMock(side_effect=[
        SimpleNamespace(modified_count=1), SimpleNamespace(modified_count=1),
        SimpleNamespace(modified_count=0),
    ])
    context.update({
        "_send_company_sms": send_sms,
        "_sms_document_message": AsyncMock(return_value="Betaalopdracht https://example.com/order"),
        "db": SimpleNamespace(
            utility_orders=SimpleNamespace(update_one=updates, find_one=AsyncMock(return_value=order)),
            employees=SimpleNamespace(find_one=AsyncMock(return_value={"phone": "+5971234567"})),
        ),
    })
    asyncio.run(context["_utility_order_process"](order))
    send_sms.assert_awaited_once()
    whatsapp.assert_not_awaited()
    assert send_sms.await_args.kwargs["whatsapp_fallback"]["body"].endswith("https://example.com/order")
    assert updates.await_args_list[1].args[1]["$set"]["recipients.$.sms.status"] == expected
