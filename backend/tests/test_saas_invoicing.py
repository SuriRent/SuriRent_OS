import asyncio
import ast
import copy
import sys
import unittest
from pathlib import Path
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException
from pymongo.errors import DuplicateKeyError

from saas_invoicing import (
    activate_company_after_saas_payment,
    apply_scheduled_plan_change,
    company_plan_for_period,
    append_company_invoice_charge,
    apply_saas_plan_payment,
    find_company_invoice_for_period,
    find_open_company_invoice,
    register_invoice_financial_activity,
    remove_unpaid_invoice_charge,
    update_invoice_paid_amount,
)
from saas_billing_calendar import (
    monthly_billing_period, fixed_monthly_billing_period, fixed_monthly_invoice_date,
    saas_invoice_cycle_fields, saas_invoice_due_date,
    plan_period_start, plan_period_end, saas_invoice_amount,
)


def _matches(document, query):
    for key, expected in query.items():
        if key == "$or":
            if not any(_matches(document, clause) for clause in expected):
                return False
            continue
        value = document.get(key)
        if isinstance(expected, dict):
            for operator, operand in expected.items():
                if operator == "$exists" and (key in document) != operand:
                    return False
                if operator == "$ne" and value == operand:
                    return False
                if operator == "$nin" and value in operand:
                    return False
                if operator == "$in":
                    if isinstance(value, list):
                        if not any(item in operand for item in value):
                            return False
                    elif value not in operand:
                        return False
        elif isinstance(value, list) and not isinstance(expected, list):
            if expected not in value:
                return False
        elif value != expected:
            return False
    return True


class _Cursor:
    def __init__(self, documents):
        self.documents = documents

    def sort(self, key, direction=1):
        if isinstance(key, list):
            key, direction = key[0]
        self.documents.sort(key=lambda doc: doc.get(key) or "", reverse=direction < 0)
        return self

    async def to_list(self, length):
        return copy.deepcopy(self.documents[:length] if length is not None else self.documents)

    def __aiter__(self):
        self._iterator = iter(copy.deepcopy(self.documents))
        return self

    async def __anext__(self):
        try:
            return next(self._iterator)
        except StopIteration:
            raise StopAsyncIteration


class _Collection:
    def __init__(self):
        self.documents = []

    def find(self, query=None, projection=None):
        return _Cursor([doc for doc in self.documents if _matches(doc, query or {})])

    async def count_documents(self, query):
        return sum(1 for doc in self.documents if _matches(doc, query))

    async def find_one(self, query, projection=None, sort=None):
        matches = [doc for doc in self.documents if _matches(doc, query)]
        if sort and matches:
            key, direction = sort[0]
            matches.sort(key=lambda doc: doc.get(key) or "", reverse=direction < 0)
        return copy.deepcopy(matches[0]) if matches else None

    async def insert_one(self, document):
        if "_id" in document and any(doc.get("_id") == document["_id"] for doc in self.documents):
            raise DuplicateKeyError("duplicate _id")
        if document.get("charge_key") and any(
            doc.get("invoice_schema") == "period"
            and doc.get("company_id") == document["company_id"]
            and doc.get("charge_key") == document["charge_key"]
            for doc in self.documents
        ):
            raise DuplicateKeyError("duplicate invoice charge")
        self.documents.append(copy.deepcopy(document))

    async def update_one(self, query, update):
        for document in self.documents:
            if not _matches(document, query):
                continue
            for operator, values in update.items():
                for key, value in values.items():
                    if operator == "$set":
                        document[key] = copy.deepcopy(value)
                    elif operator == "$unset":
                        document.pop(key, None)
                    elif operator == "$inc":
                        document[key] = document.get(key, 0) + value
                    elif operator == "$push":
                        document.setdefault(key, []).append(copy.deepcopy(value))
                    elif operator == "$addToSet":
                        values_list = document.setdefault(key, [])
                        if value not in values_list:
                            values_list.append(copy.deepcopy(value))
                    elif operator == "$pull":
                        document[key] = [item for item in document.get(key, []) if item != value]
            return type("UpdateResult", (), {"modified_count": 1, "matched_count": 1})()
        return type("UpdateResult", (), {"modified_count": 0, "matched_count": 0})()

    async def update_many(self, query, update):
        count = 0
        for document in self.documents:
            if _matches(document, query):
                for key, value in update.get("$set", {}).items():
                    document[key] = copy.deepcopy(value)
                for key in update.get("$unset", {}):
                    document.pop(key, None)
                count += 1
        return type("UpdateResult", (), {"modified_count": count})()

    async def find_one_and_delete(self, query):
        for index, document in enumerate(self.documents):
            if _matches(document, query):
                return self.documents.pop(index)
        return None

    async def delete_many(self, query):
        removed = [document for document in self.documents if _matches(document, query)]
        self.documents = [document for document in self.documents if not _matches(document, query)]
        return SimpleNamespace(deleted_count=len(removed))

    async def delete_one(self, query):
        deleted = await self.find_one_and_delete(query)
        return SimpleNamespace(deleted_count=1 if deleted is not None else 0)

    async def find_one_and_update(self, query, pipeline, projection=None, return_document=None):
        for document in self.documents:
            if not _matches(document, query):
                continue
            added = pipeline[0]["$set"]["paid_amount"]["$round"][0]["$add"][1]
            document["paid_amount"] = round(document.get("paid_amount", 0) + added, 2)
            document["balance_due"] = max(document["amount"] - document["paid_amount"], 0)
            if document["paid_amount"] >= document["amount"]:
                document["status"] = "paid"
            elif document.get("status") != "overdue":
                document["status"] = "open"
            return copy.deepcopy(document)
        return None


class _Database:
    def __init__(self):
        self.collections = {}

    def __getattr__(self, name):
        return self.collections.setdefault(name, _Collection())

    def __getitem__(self, name):
        return getattr(self, name)


@pytest.mark.parametrize("mode", ["trial", "paid"])
def test_self_service_registration_trial_or_paid(monkeypatch, mode):
    import email_service
    import server
    from routes import saas_stripe
    from models import RegisterIn

    monkeypatch.setenv("APP_PUBLIC_URL", "https://app.surirent.sr")

    @asynccontextmanager
    async def invoice_operation(invoices):
        yield

    async def scenario():
        db = _Database()
        now = datetime(2026, 12, 12, 12, tzinfo=timezone.utc)
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "now_utc", lambda: now)
        monkeypatch.setattr(server, "_seed_plan_catalog", AsyncMock())
        monkeypatch.setattr(server, "_fetch_plan_by_id", AsyncMock(return_value={
            "id": "starter", "name": "Starter", "amount": 100, "currency": "SRD",
        }))
        payment = AsyncMock()
        monkeypatch.setattr(server, "_require_registration_payment_method", payment)
        create_invoice = AsyncMock(return_value={"id": "invoice-a"})
        monkeypatch.setattr(server, "_ensure_open_invoice_for_company", create_invoice)
        monkeypatch.setattr(server, "register_invoice_financial_activity", AsyncMock())
        monkeypatch.setattr(saas_stripe, "_invoice_operation", invoice_operation)
        monkeypatch.setattr(server, "_resolve_company_limits", AsyncMock(return_value={}))
        monkeypatch.setattr(server, "_notify_superadmins", AsyncMock())
        superadmin_sms = AsyncMock()
        monkeypatch.setattr(server, "_notify_superadmin_sms", superadmin_sms)
        monkeypatch.setattr(server, "_invalidate_prior_sessions", AsyncMock())
        monkeypatch.setattr(server, "_set_access_cookie", lambda *args: None)
        monkeypatch.setattr(server, "_send_platform_sms", AsyncMock())
        monkeypatch.setattr(server, "_make_qr_png", lambda *args, **kwargs: b"qr")
        pdf = unittest.mock.Mock(return_value=b"pdf")
        monkeypatch.setattr(server, "onboarding_pdf", pdf)
        email = AsyncMock()
        monkeypatch.setattr(email_service, "send_platform_email", email)
        body = RegisterIn(
            name="Tester", email="test@example.com", password="password",
            company_name="Testbedrijf", slug="testbedrijf", country="SR", registration_mode=mode,
            telefoon=" +597 880 1001 ", address=" Teststraat 1 ",
        )
        result = await server.register(body, None, None)

        assert superadmin_sms.await_count == 1
        assert superadmin_sms.await_args.args[0] == f"customer-registration:{result['company']['id']}"
        assert "Testbedrijf" in superadmin_sms.await_args.args[2]
        email.assert_awaited_once()
        welcome = email.await_args.kwargs
        assert 'href="https://app.surirent.sr/api/public/exe/download"' in welcome["body_html"]
        assert 'href="https://app.surirent.sr/api/public/apk/download"' in welcome["body_html"]
        assert "https://app.surirent.sr/login?c=testbedrijf" in welcome["body_html"]
        assert "cid:loginqr" in welcome["body_html"]
        assert "https://app.surirent.sr/api/public/exe/download" in welcome["body_text"]
        assert any(item[2] == "application/pdf" for item in welcome["attachments"])
        assert any("cid=loginqr" in item[2] for item in welcome["attachments"])
        company = db.companies.documents[0]
        assert company["telefoon"] == company["billing_sms_phone"] == "+597 880 1001"
        assert company["address"] == "Teststraat 1"
        assert pdf.call_args.kwargs["trial"] is (mode == "trial")
        assert pdf.call_args.kwargs["password"] == body.password
        assert pdf.call_args.kwargs["company_slug"] == "testbedrijf"
        assert pdf.call_args.kwargs["app_url"] == "https://app.surirent.sr"
        if mode == "trial":
            assert result["company"]["billing_status"] == "trial"
            assert company["trial_requires_consent"] is True
            assert datetime.fromisoformat(company["trial_ends_at"]) - datetime.fromisoformat(company["trial_started_at"]) == timedelta(days=14)
            assert db.subscription_invoices.documents == []
            assert "pending_invoice_id" not in company
            payment.assert_not_awaited()
            create_invoice.assert_not_awaited()
            assert "zonder uw bevestiging volgt geen abonnementsfactuur" in email.await_args.kwargs["body_html"]
            assert "Voltooi de eerste betaling" not in welcome["body_html"]
            assert "proefperiode" in server._send_platform_sms.await_args.args[3]
        else:
            assert result["company"]["billing_status"] == "pending_payment"
            assert result["company"]["pending_invoice_id"] == "invoice-a"
            payment.assert_awaited_once()
            create_invoice.assert_awaited_once()
            assert "Voltooi de eerste betaling" in email.await_args.kwargs["body_html"]
            assert "Uw proefperiode van 14 dagen is gestart" not in welcome["body_html"]
            assert "eerste betaling" in server._send_platform_sms.await_args.args[3]
            assert server._send_platform_sms.await_args.kwargs["invoice"]["id"] == "invoice-a"
        with pytest.raises(HTTPException) as error:
            await server.register(body, None, None)
        assert error.value.status_code == 400
        if mode == "paid":
            old_company_id = company["id"]
            old_user_id = result["user"]["id"]
            await server.delete_company(old_company_id, {"role": "superadmin"})
            assert db.users.documents == []
            assert db.companies.documents == []
            replacement = await server.register(body, None, None)
            assert replacement["company"]["slug"] == "testbedrijf"
            assert replacement["user"]["id"] != old_user_id
            assert db.companies.documents[0]["id"] != old_company_id

    asyncio.run(scenario())


@pytest.mark.parametrize("has_qr,has_pdf", [(True, True), (False, False)])
def test_registration_welcome_email_handles_optional_attachments(has_qr, has_pdf):
    from email_service import registration_welcome_email

    html, text = registration_welcome_email(
        company_name="Test, <bedrijf>", email="test@example.com",
        plan_name="Starter", plan_price="SRD 5.000 / maand",
        app_url="https://example.com/", login_url="https://example.com/login?c=demo&next=home",
        activation_text="Uw proefperiode is gestart.", has_qr=has_qr, has_pdf=has_pdf,
    )
    assert "Test, &lt;bedrijf&gt;" in html
    assert "Test, <bedrijf>" in text
    assert "https://example.com/login?c=demo&amp;next=home" in html
    assert "SRD 5.000 / maand" in html
    assert ("cid:loginqr" in html) is has_qr
    assert ("vindt u in de bijlage" in html) is has_pdf
    assert ("vindt u in de bijlage" in text) is has_pdf


def test_deleted_google_user_session_is_identified_without_overriding_valid_sessions(monkeypatch):
    import server

    async def scenario():
        db = _Database()
        db.user_sessions.documents.append({"session_token": "old-session", "user_id": "deleted-user"})
        monkeypatch.setattr(server, "db", db)
        request = SimpleNamespace(
            cookies={"session_token": "old-session"}, headers={}, query_params={},
            url=SimpleNamespace(path="/api/auth/me"), method="GET",
        )
        with pytest.raises(HTTPException) as error:
            await server.get_current_user(request)
        assert error.value.status_code == 401
        assert error.value.detail == "Gebruiker niet gevonden"
        request.headers = {"Authorization": "Bearer " + server.create_token({"sub": "other-user", "type": "access"}, 60)}
        db.users.documents.append({"id": "other-user", "name": "Other", "role": "admin"})
        assert (await server.get_current_user(request))["id"] == "other-user"
        request.headers = {}
        request.cookies = {}
        with pytest.raises(HTTPException) as error:
            await server.get_current_user(request)
        assert error.value.detail == "Niet ingelogd"

    asyncio.run(scenario())


def test_google_trial_skips_payment_and_invoice(monkeypatch):
    import server

    async def scenario():
        db = _Database()
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "_seed_plan_catalog", AsyncMock())
        monkeypatch.setattr(server, "_fetch_plan_by_id", AsyncMock(return_value={
            "id": "starter", "amount": 100, "currency": "SRD",
        }))
        payment = AsyncMock()
        monkeypatch.setattr(server, "_require_registration_payment_method", payment)
        company = await server._create_google_pending_company(
            "Tester", "test@example.com", "tester", "starter", "trial",
            telefoon="+597 880 1001", address="Teststraat 1",
        )
        assert company["billing_status"] == "trial"
        assert company["trial_requires_consent"] is True
        assert datetime.fromisoformat(company["trial_ends_at"]) - datetime.fromisoformat(company["trial_started_at"]) == timedelta(days=14)
        assert db.subscription_invoices.documents == []
        payment.assert_not_awaited()

    asyncio.run(scenario())


@pytest.mark.parametrize("existing", ["new", "existing", "orphan", "insert_failure", "missing_contact", "missing_address"])
def test_google_trial_callback_preserves_existing_accounts(monkeypatch, existing):
    import httpx
    import server
    from fastapi import Response

    class OAuthClient:
        def __init__(self, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            pass

        async def get(self, *args, **kwargs):
            return SimpleNamespace(status_code=200, json=lambda: {
                "email": "test@example.com", "name": "Tester", "session_token": "session",
            })

    async def scenario():
        db = _Database()
        # A missing Google ID must not match an unrelated user without user_id.
        db.users.documents.append({"id": "other", "email": "other@example.com"})
        if existing in ("existing", "orphan"):
            db.users.documents.append({"id": "user-a", "email": "test@example.com", "company_id": "company-a"})
        if existing == "existing":
            db.companies.documents.append({"id": "company-a", "slug": "existing", "billing_status": "active"})
        if existing == "insert_failure":
            db.users.insert_one = AsyncMock(side_effect=RuntimeError("user insert failed"))
        db.users.update_one = AsyncMock()
        db.user_sessions.update_one = AsyncMock()
        monkeypatch.setattr(httpx, "AsyncClient", OAuthClient)
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "_seed_plan_catalog", AsyncMock())
        monkeypatch.setattr(server, "_fetch_plan_by_id", AsyncMock(return_value={
            "id": "starter", "amount": 100, "currency": "SRD",
        }))
        payment = AsyncMock()
        monkeypatch.setattr(server, "_require_registration_payment_method", payment)
        monkeypatch.setattr(server, "_notify_superadmins", AsyncMock())
        superadmin_sms = AsyncMock()
        monkeypatch.setattr(server, "_notify_superadmin_sms", superadmin_sms)
        monkeypatch.setattr(server, "_invalidate_prior_sessions", AsyncMock())
        contact = {} if existing in ("existing", "orphan", "missing_contact") else {
            "telefoon": " +597 880 1001 ", "address": " Teststraat 1 ", "company_name": "Testbedrijf",
        }
        if existing == "missing_address":
            contact["address"] = "   "
        body = server.GoogleCallbackIn(session_id="test", plan="starter", registration_mode="trial", **contact)
        request = SimpleNamespace(cookies={})
        if existing in ("missing_contact", "missing_address"):
            with pytest.raises(HTTPException) as error:
                await server.google_auth_callback(body, request, Response())
            assert error.value.status_code == 400
            assert db.companies.documents == []
            assert len(db.users.documents) == 1
        elif existing == "orphan":
            with pytest.raises(HTTPException) as error:
                await server.google_auth_callback(body, request, Response())
            assert error.value.status_code == 409
            assert db.companies.documents == []
        elif existing == "insert_failure":
            with pytest.raises(RuntimeError, match="user insert failed"):
                await server.google_auth_callback(body, request, Response())
            assert db.companies.documents == []
        else:
            result = await server.google_auth_callback(body, request, Response())
            assert result["company"]["billing_status"] == ("active" if existing == "existing" else "trial")
            assert len(db.companies.documents) == 1
            if existing == "new":
                assert result["email"] == "test@example.com"
                assert db.companies.documents[0]["trial_requires_consent"] is True
                assert db.companies.documents[0]["name"] == "Testbedrijf"
                assert db.companies.documents[0]["telefoon"] == "+597 880 1001"
                assert db.companies.documents[0]["billing_sms_phone"] == "+597 880 1001"
                assert db.companies.documents[0]["address"] == "Teststraat 1"
        assert db.subscription_invoices.documents == []
        payment.assert_not_awaited()
        assert superadmin_sms.await_count == (1 if existing == "new" else 0)

    asyncio.run(scenario())


@pytest.mark.parametrize("phone,address", [
    ("", "Teststraat 1"), ("   ", "Teststraat 1"), ("abc", "Teststraat 1"),
    ("12345", "Teststraat 1"), ("+597 880 1001", ""), ("+597 880 1001", "   "),
])
def test_registration_rejects_missing_or_invalid_contact_before_writing(monkeypatch, phone, address):
    import server
    from models import RegisterIn

    async def scenario():
        db = _Database()
        monkeypatch.setattr(server, "db", db)
        body = RegisterIn(
            name="Tester", email="test@example.com", password="password",
            company_name="Testbedrijf", telefoon=phone, address=address,
        )
        with pytest.raises(HTTPException) as error:
            await server.register(body, None, None)
        assert error.value.status_code == 400
        assert db.users.documents == []
        assert db.companies.documents == []
        assert db.subscription_invoices.documents == []

    asyncio.run(scenario())


def test_trial_reminder_is_only_marked_sent_after_smtp_accepts_it(monkeypatch):
    monkeypatch.setenv("MONGO_URL", "mongodb://127.0.0.1:27017")
    monkeypatch.setenv("DB_NAME", "test_no_connection")
    monkeypatch.setenv("JWT_SECRET", "test-only")
    import email_service
    import server

    async def scenario():
        db = _Database()
        now = datetime(2026, 12, 12, 12, tzinfo=timezone.utc)
        db.companies.documents.append({
            "id": "company-a", "name": "Testbedrijf", "plan": "starter",
            "billing_status": "trial", "trial_requires_consent": True,
            "owner_email": "test@example.invalid", "trial_ends_at": (now + timedelta(days=3)).isoformat(),
        })
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "now_utc", lambda: now)
        monkeypatch.setattr(server, "_plan_for_company", AsyncMock(return_value={
            "name": "Starter", "amount": 310, "currency": "SRD", "interval": "month",
        }))
        monkeypatch.setattr(email_service, "get_platform_smtp_config", lambda: None)
        await server._send_trial_reminders()
        assert "reminders_sent" not in db.companies.documents[0]

        config = {"enabled": True, "host": "test", "from_email": "test@example.invalid"}
        monkeypatch.setattr(email_service, "get_platform_smtp_config", lambda: config)
        def fail_send(*args):
            raise email_service.EmailError("SMTP failure")
        monkeypatch.setattr(email_service, "_send_sync", fail_send)
        await server._send_trial_reminders()
        assert "reminders_sent" not in db.companies.documents[0]

        sent = []
        monkeypatch.setattr(email_service, "_send_sync", lambda cfg, message: sent.append(message))
        await server._send_trial_reminders()
        assert db.companies.documents[0]["reminders_sent"] == ["3d"]
        assert len(sent) == 1
        html = sent[0].get_body(preferencelist=("html",)).get_content()
        assert "Zonder uw bevestiging wordt geen abonnement gefactureerd." in html
        assert "SURIRENT &middot; UW ACCOUNT" in html
        await server._send_trial_reminders()
        assert len(sent) == 1

    asyncio.run(scenario())


def test_invoice_reminder_retries_failed_email_and_uses_outstanding_balance(monkeypatch):
    from html.parser import HTMLParser
    from routes import _deps, superadmin
    from saas_invoice_access import decode_invoice_token

    monkeypatch.setenv("JWT_SECRET", "invoice-reminder-test-only")
    monkeypatch.setenv("APP_PUBLIC_URL", "https://app.example.test")

    class LinkParser(HTMLParser):
        def __init__(self):
            super().__init__()
            self.links = []

        def handle_starttag(self, tag, attrs):
            if tag == "a":
                self.links.append(dict(attrs).get("href"))

    async def scenario():
        db = _Database()
        db.subscription_invoices.documents.append({
            "id": "invoice-a", "company_id": "company-a", "status": "open",
            "amount": 100, "paid_amount": 40, "currency": "SRD", "due_date": "2026-12-01",
        })
        db.companies.documents.append({"id": "company-a", "owner_email": "owner@example.test"})
        send = AsyncMock(side_effect=[False, True])
        send_sms = AsyncMock()
        with patch.multiple(
            _deps, create=True, db=db, saas_email=send,
            send_platform_sms=send_sms,
            now_utc=lambda: datetime(2026, 12, 12, tzinfo=timezone.utc),
            iso=lambda value: value.isoformat(),
        ):
            await superadmin.check_invoice_reminders()
            await superadmin.check_invoice_reminders()
            await superadmin.check_invoice_reminders()
        assert send.await_count == 2
        assert send_sms.await_count == 2
        assert "SRD 60.00" in send_sms.await_args.args[3]
        assert send_sms.await_args.kwargs["invoice"]["id"] == "invoice-a"
        assert "SRD 60.00" in send.await_args.kwargs["body_html"]
        html = send.await_args.kwargs["body_html"]
        assert "Betaal uw factuur" in html
        parser = LinkParser()
        parser.feed(html)
        assert len(parser.links) == 1
        prefix, token = parser.links[0].split("#", 1)
        assert prefix == "https://app.example.test/saas/factuur-betalen/invoice-a"
        claims = decode_invoice_token(token)
        assert claims["invoice_id"] == "invoice-a"
        assert claims["company_id"] == "company-a"
        assert send.await_args.kwargs["customer"] is True
        assert send.await_args.kwargs["attachments"][0][2] == "application/pdf"
        assert len(db.sent_invoice_reminders.documents) == 1
        assert db.sent_invoice_reminders.documents[0]["sent_ok"] is True

    asyncio.run(scenario())


def test_invoice_reminder_does_not_send_without_a_valid_payment_link(monkeypatch, caplog):
    from routes import _deps, superadmin

    monkeypatch.setenv("JWT_SECRET", "invoice-reminder-test-only")
    monkeypatch.setenv("APP_PUBLIC_URL", "https://app.example.test@evil.example")

    async def scenario():
        db = _Database()
        db.subscription_invoices.documents.append({
            "id": "invoice-a", "company_id": "company-a", "status": "open",
            "amount": 100, "due_date": "2026-12-01",
        })
        db.companies.documents.append({"id": "company-a", "owner_email": "owner@example.test"})
        send = AsyncMock(return_value=True)
        with patch.multiple(
            _deps, create=True, db=db, saas_email=send, send_platform_sms=None,
            now_utc=lambda: datetime(2026, 12, 12, tzinfo=timezone.utc),
            iso=lambda value: value.isoformat(),
        ):
            await superadmin.check_invoice_reminders()
        send.assert_not_awaited()
        assert not db.sent_invoice_reminders.documents
        assert "Betaallink voor factuur invoice-a kon niet worden aangemaakt" in caplog.text

    asyncio.run(scenario())


@pytest.mark.parametrize(("invoice_fields", "custom", "has_button"), [
    ({"status": "open", "amount": 100, "paid_amount": 40}, False, True),
    ({"status": "overdue", "amount": 100}, True, True),
    ({"status": "paid", "amount": 100, "paid_amount": 100}, False, False),
    ({"status": "cancelled", "amount": 100}, False, False),
    ({"status": "open", "amount": 100, "balance_due": 0}, False, False),
    ({"status": "open", "amount": 100, "merged_into_invoice_id": "other"}, False, False),
])
def test_invoice_email_payment_button(monkeypatch, invoice_fields, custom, has_button):
    import pdf_gen
    from routes import _deps, superadmin
    from saas_invoice_access import decode_invoice_token

    monkeypatch.setenv("JWT_SECRET", "invoice-email-test-only")
    monkeypatch.setenv("APP_PUBLIC_URL", "https://app.example.test")

    async def scenario():
        db = _Database()
        db.subscription_invoices.documents.append({
            "id": "invoice-a", "company_id": "company-a", **invoice_fields,
        })
        db.companies.documents.append({"id": "company-a", "owner_email": "owner@example.test"})
        send = AsyncMock(return_value=True)
        with patch.multiple(
            _deps, db=db, saas_email=send, now_utc=lambda: datetime(2026, 12, 12, tzinfo=timezone.utc),
            iso=lambda value: value.isoformat(),
        ), patch.object(pdf_gen, "saas_invoice_pdf", return_value=b"pdf"):
            await superadmin.email_invoice(
                "invoice-a", superadmin.EmailInvoiceIn(body_html="<p>Eigen tekst</p>" if custom else None),
                {"email": "operator@example.test"},
            )
        message = send.await_args.kwargs
        html = message["body_html"]
        assert ("Betaal uw factuur" in html) is has_button
        assert message["attachments"][0][1] == b"pdf"
        assert message["customer"] is True
        if custom:
            assert "<p>Eigen tekst</p>" in html
        if has_button:
            link = html.split('href="', 1)[1].split('"', 1)[0]
            prefix, token = link.split("#", 1)
            assert prefix == "https://app.example.test/saas/factuur-betalen/invoice-a"
            claims = decode_invoice_token(token)
            assert (claims["invoice_id"], claims["company_id"]) == ("invoice-a", "company-a")
        else:
            assert "Gelieve dit bedrag" not in html

    asyncio.run(scenario())


@pytest.mark.parametrize(("phone", "enabled", "expected"), [
    ("", True, "missing_number"),
    ("123", True, "invalid_number"),
    ("+5971234567", False, "disabled"),
    ("+5971234567", True, "accepted"),
])
def test_platform_sms_records_status_and_deduplicates(monkeypatch, phone, enabled, expected):
    monkeypatch.setenv("MONGO_URL", "mongodb://127.0.0.1:27017")
    monkeypatch.setenv("DB_NAME", "test_no_connection")
    monkeypatch.setenv("JWT_SECRET", "test-only")
    import server

    async def scenario():
        db = _Database()
        db.saas_settings.documents.append({
            "id": server.SAAS_SETTINGS_ID, "messente": {"enabled": enabled},
        })
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "_reveal_section", lambda section, config: config)
        send = AsyncMock()
        monkeypatch.setattr(server, "_send_company_sms", send)
        company = {"id": "company-a", "owner_email": "owner@example.test", "billing_sms_phone": phone}
        for _ in range(2):
            await server._send_platform_sms(
                "invoice:one", "owner@example.test", "Factuurherinnering", "Uw factuur staat open.",
                company=company,
            )
        assert len(db.platform_sms_events.documents) == 1
        assert db.platform_sms_events.documents[0]["status"] == expected
        assert send.await_count == (1 if expected == "accepted" else 0)
        if expected == "accepted":
            assert send.await_args.args[2] == phone
            assert send.await_args.kwargs["record_id"] == db.platform_sms_events.documents[0]["_id"]

    asyncio.run(scenario())


@pytest.mark.parametrize(("uncertain", "expected"), [(False, "failed"), (True, "unconfirmed")])
def test_platform_sms_does_not_retry_failed_or_uncertain_delivery(monkeypatch, uncertain, expected):
    monkeypatch.setenv("MONGO_URL", "mongodb://127.0.0.1:27017")
    monkeypatch.setenv("DB_NAME", "test_no_connection")
    monkeypatch.setenv("JWT_SECRET", "test-only")
    from messente_service import MessenteError
    import server

    async def scenario():
        db = _Database()
        db.users.documents.append({"email": "admin@example.test", "phone": "+5971234567"})
        db.saas_settings.documents.append({"id": server.SAAS_SETTINGS_ID, "messente": {"enabled": True}})
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "_reveal_section", lambda section, config: config)
        send = AsyncMock(side_effect=MessenteError("Verzending mislukt", delivery_uncertain=uncertain))
        monkeypatch.setattr(server, "_send_company_sms", send)
        for _ in range(2):
            await server._send_platform_sms("contact:one", "admin@example.test", "Websitecontact", "Nieuw bericht.")
        assert send.await_count == 1
        assert db.platform_sms_events.documents[0]["status"] == expected

    asyncio.run(scenario())


def test_platform_sms_does_not_use_other_company_owner_number(monkeypatch):
    monkeypatch.setenv("MONGO_URL", "mongodb://127.0.0.1:27017")
    monkeypatch.setenv("DB_NAME", "test_no_connection")
    monkeypatch.setenv("JWT_SECRET", "test-only")
    import server

    async def scenario():
        db = _Database()
        monkeypatch.setattr(server, "db", db)
        send = AsyncMock()
        monkeypatch.setattr(server, "_send_company_sms", send)
        await server._send_platform_sms(
            "cancel:one", "other@example.test", "Opzegging", "Bevestiging.",
            company={"id": "company-a", "owner_email": "owner@example.test", "billing_sms_phone": "+5971234567"},
        )
        assert db.platform_sms_events.documents[0]["status"] == "missing_number"
        send.assert_not_awaited()

    asyncio.run(scenario())


def test_superadmin_sms_reaches_each_admin_once_per_event(monkeypatch):
    import server

    async def scenario():
        db = _Database()
        db.users.documents.extend([
            {"role": "superadmin", "email": "one@example.test", "phone": "+5971234567"},
            {"role": "superadmin", "email": "two@example.test", "phone": "+5977654321"},
            {"role": "admin", "email": "other@example.test", "phone": "+5977654322"},
        ])
        db.saas_settings.documents.append({"id": server.SAAS_SETTINGS_ID, "messente": {"enabled": True}})
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "_reveal_section", lambda section, config: config)
        send = AsyncMock()
        monkeypatch.setattr(server, "_send_company_sms", send)
        for event in ("customer-registration:one", "customer-registration:one", "customer-registration:two"):
            await server._notify_superadmin_sms(event, "Nieuwe klant", "SuriRent: een nieuwe klant is geregistreerd.")
        assert send.await_count == 4
        assert {call.args[2] for call in send.await_args_list} == {"+5971234567", "+5977654321"}
        assert len(db.platform_sms_events.documents) == 4

    asyncio.run(scenario())


def test_superadmin_sms_only_after_confirmed_manual_payment(monkeypatch):
    import server

    async def scenario():
        db = _Database()
        invoice = {"id": "invoice-a", "company_id": "company-a", "amount": 100, "status": "open"}
        company = {"id": "company-a", "name": "Bedrijf"}
        db.subscription_invoices.documents.append(copy.deepcopy(invoice))
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "_notify_superadmins", AsyncMock())
        monkeypatch.setattr(server, "_activate_company_after_saas_payment", AsyncMock())
        monkeypatch.setattr(server, "_send_saas_payment_email", AsyncMock())
        sms = AsyncMock()
        monkeypatch.setattr(server, "_notify_superadmin_sms", sms)
        args = dict(invoice=invoice, company=company, amount=40, currency="SRD", method="bank",
                    reference="", statement_id=None, ocr_meta={}, approved_by="admin")
        await server._create_saas_payment_records(**args, auto_approved=False)
        sms.assert_not_awaited()
        await server._create_saas_payment_records(**args, auto_approved=True)
        assert sms.await_count == 1
        assert sms.await_args.args[0].startswith("subscription-payment:manual:")
        assert "SRD 40.00 ontvangen van Bedrijf" in sms.await_args.args[2]

    asyncio.run(scenario())


def test_platform_sms_prefers_explicit_owner_number_over_account_number(monkeypatch):
    monkeypatch.setenv("MONGO_URL", "mongodb://127.0.0.1:27017")
    monkeypatch.setenv("DB_NAME", "test_no_connection")
    monkeypatch.setenv("JWT_SECRET", "test-only")
    import server

    async def scenario():
        db = _Database()
        db.users.documents.append({"email": "owner@example.test", "phone": "+5977654321"})
        db.saas_settings.documents.append({"id": server.SAAS_SETTINGS_ID, "messente": {"enabled": True}})
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "_reveal_section", lambda section, config: config)
        send = AsyncMock()
        monkeypatch.setattr(server, "_send_company_sms", send)
        await server._send_platform_sms(
            "trial:one", "owner@example.test", "Proef", "Uw proef eindigt binnenkort.",
            company={"id": "company-a", "owner_email": "owner@example.test", "billing_sms_phone": "+5971234567"},
        )
        assert send.await_args.args[2] == "+5971234567"

    asyncio.run(scenario())


def test_platform_sms_through_budgetsms_records_provider_and_history_status(monkeypatch):
    monkeypatch.setenv("MONGO_URL", "mongodb://127.0.0.1:27017")
    monkeypatch.setenv("DB_NAME", "test_no_connection")
    monkeypatch.setenv("JWT_SECRET", "test-only")
    monkeypatch.setenv("APP_PUBLIC_URL", "http://localhost:3000")
    import budgetsms_service
    import server

    async def scenario():
        db = _Database()
        db.saas_settings.documents.append({"id": server.SAAS_SETTINGS_ID, "messente": {"enabled": True}})
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "_reveal_section", lambda section, config: config)
        provider = AsyncMock(return_value={"message_id": "123"})
        monkeypatch.setattr(budgetsms_service, "send_sms", provider)
        await server._send_platform_sms(
            "payment:invoice-a", "owner@example.test", "Abonnementsbetaling", "Betaling ontvangen.",
            company={"id": "company-a", "owner_email": "owner@example.test", "billing_sms_phone": "+5971234567"},
        )
        provider.assert_awaited_once()
        assert provider.await_args.args[1] == "+5971234567"
        assert db.sms_history.documents[0]["status"] == "status_unavailable"
        assert db.sms_history.documents[0]["provider"] == "budgetsms"
        history = await server.platform_sms_history({"role": "superadmin"})
        assert history[0]["status"] == "status_unavailable"
        assert history[0]["email"] == "owner@example.test"

    asyncio.run(scenario())


@pytest.mark.parametrize("status", ["open", "paid"])
def test_platform_invoice_sms_uses_short_capability_and_skips_paid(monkeypatch, status):
    from messente_service import validate_sms_body
    import server
    from saas_invoice_access import verify_invoice_sms_token

    monkeypatch.setenv("JWT_SECRET", "invoice-sms-test-only")
    monkeypatch.setenv("APP_PUBLIC_URL", "https://app.surirent.sr")

    async def scenario():
        db = _Database()
        company = {"id": "company-a", "owner_email": "owner@example.test", "billing_sms_phone": "+5971234567"}
        invoice = {
            "id": "550e8400-e29b-41d4-a716-446655440000", "company_id": "company-a",
            "status": status, "amount": 100, "balance_due": 100,
        }
        db.subscription_invoices.documents.append(invoice)
        db.saas_settings.documents.append({"id": server.SAAS_SETTINGS_ID, "messente": {
            "enabled": True, "sms_templates": {"invoice_reminder": "Openstaand: {bedrag}."},
        }})
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "_reveal_section", lambda section, config: config)
        send = AsyncMock()
        monkeypatch.setattr(server, "_send_company_sms", send)
        await server._send_platform_sms(
            "invoice:test", company["owner_email"], "Factuurherinnering",
            "SuriRent: uw abonnementsfactuur is vervallen. Openstaand: SRD 100.00.",
            company=company, invoice=invoice, template_key="invoice_reminder",
            template_values={"bedrag": "SRD 100.00"},
        )
        if status == "paid":
            send.assert_not_awaited()
            assert db.platform_sms_events.documents[0]["status"] == "not_payable"
            return
        message = send.await_args.args[3]
        assert message.startswith("Openstaand: SRD 100.00.")
        validate_sms_body(message, max_segments=2)
        token = message.split("#", 1)[1]
        verify_invoice_sms_token(token, invoice["id"], company["id"])
        assert db.platform_sms_events.documents[0]["status"] == "accepted"
        assert token not in str(db.platform_sms_events.documents)

    asyncio.run(scenario())


@pytest.mark.parametrize("message", [
    "SuriRent: uw omgeving is aangemaakt. Voltooi de eerste betaling om uw abonnement te activeren.",
    "SuriRent: uw proefperiode eindigt op 31-12-2026. Voltooi de eerste betaling om uw abonnement te activeren.",
    "SuriRent: uw proefperiode is verlopen. Voltooi de betaling om uw abonnement te activeren.",
    "SuriRent: uw nieuwe abonnementsfactuur is beschikbaar. Bedrag: SRD 1234567.89.",
    "SuriRent: uw abonnementsfactuur is vervallen. Openstaand: SRD 1234567.89.",
])
def test_invoice_payment_sms_fits_two_segments(monkeypatch, message):
    from messente_service import validate_sms_body
    from saas_invoice_access import invoice_sms_payment_url

    monkeypatch.setenv("JWT_SECRET", "invoice-sms-test-only")
    monkeypatch.setenv("APP_PUBLIC_URL", "https://app.surirent.sr")
    url = invoice_sms_payment_url("550e8400-e29b-41d4-a716-446655440000", "company-a")
    validate_sms_body(f"{message} Betaal: {url}", max_segments=2)


def test_short_invoice_sms_token_is_scoped_and_expires(monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from saas_invoice_access import _sms_signature, invoice_sms_payment_url

    _initialize_saas_payment_routes()
    from routes import _deps, saas_invoice_checkout, saas_stripe

    monkeypatch.setenv("JWT_SECRET", "invoice-sms-test-only")
    monkeypatch.setenv("APP_PUBLIC_URL", "https://app.surirent.sr")
    db = _Database()
    db.subscription_invoices.documents.extend([
        {"id": "invoice-a", "company_id": "company-a", "amount": 100, "status": "open"},
        {"id": "invoice-b", "company_id": "company-b", "amount": 100, "status": "open"},
    ])
    monkeypatch.setattr(_deps, "db", db)
    creator = AsyncMock(return_value={})
    monkeypatch.setattr(saas_stripe, "_create_invoice_intent", creator)
    app = FastAPI()
    app.include_router(saas_invoice_checkout.router)
    client = TestClient(app)
    token = invoice_sms_payment_url("invoice-a", "company-a").split("#", 1)[1]
    headers = {"X-Invoice-Token": token}
    path = "/public/saas-invoice-checkout/invoice-a"
    assert client.get(path, headers=headers).status_code == 200
    assert client.post(f"{path}/payment", headers=headers, json={"provider": "stripe", "method": "card"}).status_code == 200
    assert client.get("/public/saas-invoice-checkout/invoice-b", headers=headers).status_code == 404
    wrong_company = invoice_sms_payment_url("invoice-a", "company-b").split("#", 1)[1]
    assert client.get(path, headers={"X-Invoice-Token": wrong_company}).status_code == 404
    assert client.get(path, headers={"X-Invoice-Token": token + "x"}).status_code == 404
    expired = f"s1.1.{_sms_signature('invoice-a', 'company-a', '1')}"
    assert client.get(path, headers={"X-Invoice-Token": expired}).status_code == 404
    db.subscription_invoices.documents[0]["status"] = "paid"
    assert client.post(f"{path}/payment", headers=headers, json={"provider": "stripe", "method": "card"}).status_code == 409


def test_superadmin_phone_can_be_saved_and_invalid_numbers_are_rejected(monkeypatch):
    monkeypatch.setenv("MONGO_URL", "mongodb://127.0.0.1:27017")
    monkeypatch.setenv("DB_NAME", "test_no_connection")
    monkeypatch.setenv("JWT_SECRET", "test-only")
    import server

    async def scenario():
        db = _Database()
        db.users.documents.append({"id": "admin-a", "name": "Admin", "email": "admin@example.test"})
        monkeypatch.setattr(server, "db", db)
        result = await server.update_superadmin_account(
            server.SuperadminAccountIn(phone="+597 123 4567"), {"id": "admin-a"},
        )
        assert result["phone"] == "+5971234567"
        with pytest.raises(HTTPException) as error:
            await server.update_superadmin_account(
                server.SuperadminAccountIn(phone="123"), {"id": "admin-a"},
            )
        assert error.value.status_code == 400
        assert db.users.documents[0]["phone"] == "+5971234567"

    asyncio.run(scenario())


def test_company_restore_does_not_replace_subscription_sms_number(monkeypatch):
    monkeypatch.setenv("MONGO_URL", "mongodb://127.0.0.1:27017")
    monkeypatch.setenv("DB_NAME", "test_no_connection")
    monkeypatch.setenv("JWT_SECRET", "test-only")
    import server

    async def scenario():
        db = _Database()
        db.companies.documents.append({
            "id": "target", "name": "Target", "billing_sms_phone": "+5971234567",
        })
        monkeypatch.setattr(server, "db", db)
        body = server.BackupRestoreRequest(
            backup={"format_version": 2, "company_id": "source", "collections": {},
                    "company": {"name": "Restored", "billing_sms_phone": "+5977654321"}},
            target_company_id="target",
        )
        await server._restore_company_backup_impl(body, {"role": "superadmin"})
        assert db.companies.documents[0]["name"] == "Restored"
        assert db.companies.documents[0]["billing_sms_phone"] == "+5971234567"

    asyncio.run(scenario())


def test_repeated_cancellation_does_not_resend_platform_notifications(monkeypatch):
    monkeypatch.setenv("MONGO_URL", "mongodb://127.0.0.1:27017")
    monkeypatch.setenv("DB_NAME", "test_no_connection")
    monkeypatch.setenv("JWT_SECRET", "test-only")
    import server

    async def scenario():
        db = _Database()
        db.companies.documents.append({"id": "company-a", "billing_status": "active"})
        db.users.documents.append({"role": "superadmin", "email": "super@example.test"})
        monkeypatch.setattr(server, "db", db)
        sms, email = AsyncMock(), AsyncMock(return_value=True)
        monkeypatch.setattr(server, "_send_platform_sms", sms)
        monkeypatch.setattr(server, "_saas_email", email)
        user = {"id": "owner-a", "email": "owner@example.test"}
        await server._do_self_cancel("company-a", user)
        await server._do_self_cancel("company-a", user)
        assert sms.await_count == 2
        assert email.await_count == 2
        assert {call.args[1] for call in sms.await_args_list} == {"super@example.test", "owner@example.test"}

    asyncio.run(scenario())


def test_trial_sms_is_not_repeated_when_email_fails(monkeypatch):
    monkeypatch.setenv("MONGO_URL", "mongodb://127.0.0.1:27017")
    monkeypatch.setenv("DB_NAME", "test_no_connection")
    monkeypatch.setenv("JWT_SECRET", "test-only")
    import email_service
    import server

    async def scenario():
        db = _Database()
        now = datetime(2026, 12, 12, 12, tzinfo=timezone.utc)
        db.companies.documents.append({
            "id": "company-a", "name": "Bedrijf", "plan": "starter",
            "billing_status": "trial", "trial_requires_consent": True,
            "owner_email": "owner@example.test", "billing_sms_phone": "+5971234567",
            "trial_ends_at": (now + timedelta(days=3)).isoformat(),
        })
        db.saas_settings.documents.append({"id": server.SAAS_SETTINGS_ID, "messente": {"enabled": True}})
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "now_utc", lambda: now)
        monkeypatch.setattr(server, "_plan_for_company", AsyncMock(return_value={
            "name": "Starter", "amount": 310, "currency": "SRD", "interval": "month",
        }))
        monkeypatch.setattr(server, "_reveal_section", lambda section, config: config)
        send = AsyncMock()
        monkeypatch.setattr(server, "_send_company_sms", send)
        monkeypatch.setattr(email_service, "get_platform_smtp_config", lambda: None)
        await server._send_trial_reminders()
        await server._send_trial_reminders()
        assert send.await_count == 1
        assert "zonder bevestiging" in send.await_args.args[3]
        assert "reminders_sent" not in db.companies.documents[0]

    asyncio.run(scenario())


def test_password_reset_uses_saas_mail_and_missing_smtp_fails(monkeypatch):
    monkeypatch.setenv("MONGO_URL", "mongodb://127.0.0.1:27017")
    monkeypatch.setenv("DB_NAME", "test_no_connection")
    monkeypatch.setenv("JWT_SECRET", "test-only")
    import email_service
    import server

    async def scenario():
        monkeypatch.setattr(server, "db", _Database())
        monkeypatch.setattr(email_service, "get_platform_smtp_config", lambda: None)
        assert not await server._saas_email("owner@example.test", "Test", "<p>Test</p>")
        smtp = {"enabled": True, "host": "smtp.example.test"}
        server.db.saas_settings.documents.append({"id": server.SAAS_SETTINGS_ID, "smtp": smtp})
        send = AsyncMock()
        monkeypatch.setattr(email_service, "send_email", send)
        await server._send_password_reset_email("owner@example.test", "Beheerder", "123456")
        assert "123456" in send.await_args.kwargs["body_text"]
        assert send.await_args.kwargs["to"] == "owner@example.test"
        assert "SURIRENT &middot; UW ACCOUNT" in send.await_args.kwargs["body_html"]

    asyncio.run(scenario())


def test_saas_payment_email_uses_customer_style(monkeypatch):
    import email_service
    import server

    async def scenario():
        monkeypatch.setattr(server, "_send_platform_sms", AsyncMock())
        monkeypatch.setattr(server, "_saas_settings_doc", AsyncMock(return_value={}))
        monkeypatch.setattr(server, "_fetch_plan_by_id", AsyncMock(return_value={"name": "Starter"}))
        send = AsyncMock()
        monkeypatch.setattr(email_service, "send_platform_email", send)
        await server._send_saas_payment_email(
            {"owner_email": "owner@example.test", "plan": "starter"}, 100, "SRD", "online", "invoice123",
        )
        html = send.await_args.kwargs["body_html"]
        assert "SURIRENT &middot; UW ACCOUNT" in html
        assert "SRD 100.00" in html
        assert "INVOICE1" in html

    asyncio.run(scenario())


@pytest.mark.parametrize("kind", ["contact", "enterprise"])
def test_website_requests_notify_superadmin_through_saas_mail(monkeypatch, kind):
    monkeypatch.setenv("MONGO_URL", "mongodb://127.0.0.1:27017")
    monkeypatch.setenv("DB_NAME", "test_no_connection")
    monkeypatch.setenv("JWT_SECRET", "test-only")
    import server

    async def scenario():
        db = _Database()
        db.users.documents.append({"role": "superadmin", "email": "admin@example.test"})
        monkeypatch.setattr(server, "db", db)
        send = AsyncMock(return_value=True)
        monkeypatch.setattr(server, "_saas_email", send)
        if kind == "contact":
            await server.submit_contact_message(server.ContactMessageIn(
                name="Test", email="visitor@example.com", message="Vraag",
            ))
        else:
            await server.submit_enterprise_lead(server.EnterpriseLeadIn(
                name="Test", company="Bedrijf", email="visitor@example.test",
            ))
        assert send.await_args.kwargs["to_email"] == "admin@example.test"
        assert db.platform_sms_events.documents[0]["email"] == "admin@example.test"
        assert db.platform_sms_events.documents[0]["status"] == "missing_number"

    asyncio.run(scenario())


@pytest.mark.parametrize(("choice", "expected"), [
    ({"trial_declined_at": "2026-12-01T00:00:00+00:00"}, "gekozen om niet door te gaan"),
    ({"trial_consent": {"plan": "starter"}}, "Voltooi de betaling"),
    ({}, "Kies in Mijn Abonnement"),
])
def test_trial_expiry_email_reflects_customer_choice(monkeypatch, choice, expected):
    monkeypatch.setenv("MONGO_URL", "mongodb://127.0.0.1:27017")
    monkeypatch.setenv("DB_NAME", "test_no_connection")
    monkeypatch.setenv("JWT_SECRET", "test-only")
    import server

    async def scenario():
        db = _Database()
        db.companies.documents.append({
            "id": "company-a", "name": "Bedrijf", "billing_status": "trial",
            "trial_requires_consent": True, "trial_ends_at": "2020-01-01T00:00:00+00:00",
            "owner_email": "owner@example.test", **choice,
        })
        monkeypatch.setattr(server, "db", db)
        send = AsyncMock(return_value=True)
        monkeypatch.setattr(server, "_saas_email", send)
        sms = AsyncMock()
        monkeypatch.setattr(server, "_send_platform_sms", sms)
        monkeypatch.setattr(server, "_notify_superadmins", AsyncMock())
        await server._enforce_billing_expirations()
        assert expected in send.await_args.kwargs["body_html"]
        assert sms.await_args.args[1] == "owner@example.test"
        assert sms.await_args.kwargs["invoice"] is None
        assert db.subscription_invoices.documents == []

    asyncio.run(scenario())


@pytest.mark.parametrize("with_invoice", [False, True])
def test_trial_payment_reminder_only_uses_existing_invoice(monkeypatch, with_invoice):
    import email_service
    import server

    async def scenario():
        db = _Database()
        now = datetime(2026, 12, 12, tzinfo=timezone.utc)
        db.companies.documents.append({
            "id": "company-a", "name": "Bedrijf", "plan": "starter",
            "billing_status": "trial", "owner_email": "owner@example.test",
            "trial_ends_at": (now + timedelta(days=3)).isoformat(),
        })
        if with_invoice:
            db.subscription_invoices.documents.append({
                "id": "invoice-a", "company_id": "company-a", "amount": 100, "status": "open",
            })
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "now_utc", lambda: now)
        monkeypatch.setattr(server, "_plan_for_company", AsyncMock(return_value={
            "name": "Starter", "amount": 100, "currency": "SRD", "interval": "month",
        }))
        monkeypatch.setattr(email_service, "send_platform_email", AsyncMock())
        sms = AsyncMock()
        monkeypatch.setattr(server, "_send_platform_sms", sms)
        await server._send_trial_reminders()
        selected = sms.await_args.kwargs["invoice"]
        assert (selected["id"] if selected else None) == ("invoice-a" if with_invoice else None)
        assert len(db.subscription_invoices.documents) == int(with_invoice)

    asyncio.run(scenario())


def test_consented_trial_expiry_sms_selects_existing_invoice(monkeypatch):
    import server

    async def scenario():
        db = _Database()
        db.companies.documents.append({
            "id": "company-a", "billing_status": "trial", "trial_requires_consent": True,
            "trial_consent": {"plan": "starter"}, "trial_ends_at": "2020-01-01T00:00:00+00:00",
            "owner_email": "owner@example.test",
        })
        db.subscription_invoices.documents.append({
            "id": "invoice-a", "company_id": "company-a", "amount": 100, "status": "open",
        })
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "_notify_superadmins", AsyncMock())
        monkeypatch.setattr(server, "_saas_email", AsyncMock(return_value=True))
        sms = AsyncMock()
        monkeypatch.setattr(server, "_send_platform_sms", sms)
        await server._enforce_billing_expirations()
        assert sms.await_args.kwargs["invoice"]["id"] == "invoice-a"
        assert len(db.subscription_invoices.documents) == 1

    asyncio.run(scenario())


def test_new_trial_requires_explicit_consent_before_prorated_invoice(monkeypatch):
    monkeypatch.setenv("MONGO_URL", "mongodb://127.0.0.1:27017")
    monkeypatch.setenv("DB_NAME", "test_no_connection")
    monkeypatch.setenv("JWT_SECRET", "test-only")
    import server

    async def scenario():
        db = _Database()
        db.companies.documents.append({
            "id": "company-a", "name": "Bedrijf", "plan": "starter",
            "billing_status": "expired", "trial_requires_consent": True,
            "trial_ends_at": "2026-12-14T12:00:00+00:00",
            "owner_email": "owner@example.test",
        })
        user = {"id": "admin-a", "role": "admin", "active_company_id": "company-a"}
        now = datetime(2026, 12, 15, 12, tzinfo=timezone.utc)
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "now_utc", lambda: now)
        monkeypatch.setattr(server, "new_id", lambda: "invoice-a")
        sms = AsyncMock()
        monkeypatch.setattr(server, "_send_platform_sms", sms)
        monkeypatch.setattr(server, "_plan_for_company", AsyncMock(return_value={
            "name": "Starter", "amount": 310, "currency": "SRD", "interval": "month",
        }))

        with pytest.raises(HTTPException) as error:
            await server._ensure_open_invoice_for_company(db.companies.documents[0], "")
        assert error.value.status_code == 409
        monkeypatch.setattr(server, "now_utc", lambda: datetime(2026, 12, 1, 12, tzinfo=timezone.utc))
        early_offer = await server.billing_trial_offer(user)
        assert early_offer["period_start"].startswith("2026-12-15")
        assert early_offer["amount"] == 170
        monkeypatch.setattr(server, "now_utc", lambda: datetime(2027, 1, 1, 1, tzinfo=timezone.utc))
        local_offer = await server.billing_trial_offer(user)
        assert local_offer["period_start"].startswith("2026-12-31")
        assert local_offer["amount"] == 10
        monkeypatch.setattr(server, "now_utc", lambda: now)
        offer = await server.billing_trial_offer(user)
        assert offer["amount"] == 170
        assert offer["period_start"].startswith("2026-12-15")
        assert offer["period_end"].startswith("2026-12-31")
        assert offer["due_date"] == "2027-01-10"
        await server.billing_trial_decline(user)
        assert db.subscription_invoices.documents == []
        with pytest.raises(HTTPException):
            await server.billing_trial_continue(server.TrialConsentIn(offer={**offer, "amount": 1}), user)
        assert db.subscription_invoices.documents == []
        append_charge = server.append_company_invoice_charge
        monkeypatch.setattr(server, "append_company_invoice_charge", AsyncMock(side_effect=RuntimeError("database unavailable")))
        with pytest.raises(RuntimeError, match="database unavailable"):
            await server.billing_trial_continue(server.TrialConsentIn(offer=offer), user)
        assert db.companies.documents[0]["trial_consent"] == offer
        assert db.subscription_invoices.documents == []
        monkeypatch.setattr(server, "append_company_invoice_charge", append_charge)
        invoice = await server.billing_trial_continue(server.TrialConsentIn(offer=offer), user)
        assert invoice["amount"] == 170
        assert invoice["period_start"].startswith("2026-12-15")
        assert sms.await_args.args[0] == "invoice-created:invoice-a"
        assert sms.await_args.kwargs["invoice"]["id"] == "invoice-a"
        assert len(db.subscription_invoices.documents) == 1
        again = await server.billing_trial_continue(server.TrialConsentIn(offer=offer), user)
        assert again["id"] == invoice["id"]
        assert len(db.subscription_invoices.documents) == 1
        with pytest.raises(HTTPException):
            await server.billing_trial_decline(user)
        db.subscription_invoices.documents[0].update({"status": "paid", "paid_amount": 170, "balance_due": 0})
        await activate_company_after_saas_payment(
            db, "company-a", now, AsyncMock(return_value={"interval": "month"}), invoice=invoice,
        )
        from billing_access import company_billing_access
        access = await company_billing_access(db, db.companies.documents[0], now)
        assert access["status"] == "active"
        assert not access["access_restricted"]

    asyncio.run(scenario())


def test_auto_billing_skips_unconfirmed_new_trials():
    from routes import _deps, superadmin

    async def scenario():
        db = _Database()
        db.companies.documents.append({
            "id": "company-a", "plan": "starter", "billing_status": "expired",
            "trial_requires_consent": True, "trial_ends_at": "2026-12-01",
        })
        get_plan = AsyncMock()
        with patch.multiple(_deps, db=db, now_utc=lambda: datetime(2026, 12, 15, tzinfo=timezone.utc),
                            get_plan=get_plan):
            assert await superadmin.saas_auto_invoice_tick() == []
            with pytest.raises(HTTPException) as error:
                await superadmin.create_subscription_invoice(
                    superadmin.NewInvoiceIn(company_id="company-a", amount=100), {"role": "superadmin"},
                )
            assert error.value.status_code == 409
            with pytest.raises(HTTPException) as error:
                await superadmin.create_saas_payment_plan(
                    superadmin.SaasPlanIn(company_id="company-a", total_amount=100, installments=2),
                    {"role": "superadmin"},
                )
            assert error.value.status_code == 409
        assert db.subscription_invoices.documents == []
        get_plan.assert_not_awaited()

    asyncio.run(scenario())


def test_new_trial_restricts_management_but_permits_kiosk_payments(monkeypatch):
    from starlette.requests import Request
    monkeypatch.setenv("MONGO_URL", "mongodb://127.0.0.1:27017")
    monkeypatch.setenv("DB_NAME", "test_no_connection")
    monkeypatch.setenv("JWT_SECRET", "test-only")
    import server

    async def scenario():
        db = _Database()
        db.companies.documents.append({
            "id": "company-a", "plan": "starter", "billing_status": "trial",
            "trial_requires_consent": True, "trial_ends_at": "2026-12-14T12:00:00+00:00",
        })
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "now_utc", lambda: datetime(2026, 12, 15, tzinfo=timezone.utc))
        monkeypatch.setattr(server, "_plan_for_company", AsyncMock(return_value={"amount": 100}))
        user = {"role": "admin", "active_company_id": "company-a"}
        request = lambda method, path: Request({"type": "http", "method": method, "path": path, "headers": []})
        with pytest.raises(HTTPException) as error:
            await server._enforce_user_billing_access(user.copy(), request("GET", "/api/apartments"))
        assert error.value.status_code == 402
        allowed = await server._enforce_user_billing_access(user.copy(), request("POST", "/api/billing/me/trial-continue"))
        assert allowed["_billing_trial_choice"] is True
        kiosk = await server._enforce_user_billing_access(
            {**user, "staff": True}, request("POST", "/api/kiosk/payments"),
        )
        assert kiosk["_billing_access_restricted"] is True

    asyncio.run(scenario())


def _plan_change_handler(db, now):
    from fastapi import HTTPException
    from uuid import uuid4

    source = ast.parse((Path(__file__).parents[1] / "server.py").read_text(encoding="utf-8-sig"))
    nodes = [node for node in source.body if isinstance(node, ast.AsyncFunctionDef)
             and node.name in {"change_plan", "_remove_pending_plan_charge"}]
    for node in nodes:
        node.decorator_list = []
        node.args.defaults = []
    plans = {
        "starter": {"name": "Starter", "amount": 100, "currency": "SRD", "interval": "month"},
        "professional": {"name": "Professional", "amount": 150, "currency": "SRD", "interval": "month"},
        "free": {"name": "Free", "amount": 0, "currency": "SRD", "interval": "month"},
    }

    async def plan(plan_id, company=None):
        return plans.get(plan_id)

    namespace = {
        "db": db, "ChangePlanIn": SimpleNamespace, "HTTPException": HTTPException,
        "company_id_of": lambda user: user["company_id"],
        "now_utc": lambda: now, "iso": lambda date: date.isoformat(),
        "new_id": lambda: str(uuid4()), "timedelta": timedelta,
        "_fetch_plan_by_id": plan, "_plan_for_company": plan,
        "apply_scheduled_plan_change": apply_scheduled_plan_change,
        "append_company_invoice_charge": append_company_invoice_charge,
        "register_invoice_financial_activity": register_invoice_financial_activity,
        "remove_unpaid_invoice_charge": remove_unpaid_invoice_charge,
        "_plan_period_start": plan_period_start, "_plan_period_end": plan_period_end,
        "_saas_invoice_amount": saas_invoice_amount,
        "_saas_invoice_due_date": saas_invoice_due_date,
        "_saas_invoice_cycle_fields": saas_invoice_cycle_fields,
    }
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "<plan change>", "exec"), namespace)
    return namespace["change_plan"]


def _initialize_saas_payment_routes():
    from routes import _deps

    with patch.multiple(
        _deps, require_role=lambda role: lambda: None,
        get_current_user=AsyncMock(return_value=None),
        get_kiosk_session=AsyncMock(return_value=None), get_tenant_session=AsyncMock(return_value=None),
    ):
        from routes import saas_mope, saas_stripe, saas_uni5pay


def test_invoice_checkout_scopes_token_and_checks_current_balance(monkeypatch):
    import jwt
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from saas_invoice_access import _key, make_invoice_token

    _initialize_saas_payment_routes()
    from routes import _deps, saas_invoice_checkout, saas_stripe

    monkeypatch.setenv("JWT_SECRET", "invoice-checkout-test-only")
    db = _Database()
    db.subscription_invoices.documents.extend([
        {"id": "invoice-a", "company_id": "company-a", "amount": 100, "paid_amount": 40, "status": "open"},
        {"id": "invoice-b", "company_id": "company-b", "amount": 100, "status": "open"},
    ])
    db.saas_stripe_transactions.documents.append({
        "payment_intent_id": "pi-other", "company_id": "company-a", "invoice_ids": ["another-invoice"],
    })
    monkeypatch.setattr(_deps, "db", db)
    creator = AsyncMock(return_value={"can_save_card": True})
    monkeypatch.setattr(saas_stripe, "_create_invoice_intent", creator)
    app = FastAPI()
    app.include_router(saas_invoice_checkout.router)
    client = TestClient(app)
    token = make_invoice_token("invoice-a", "company-a")
    headers = {"X-Invoice-Token": token}
    path = "/public/saas-invoice-checkout/invoice-a"

    response = client.get(path, headers=headers)
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    assert response.json()["invoice"]["paid_amount"] == 40
    assert client.get(path).status_code == 404
    assert client.get(path, headers={"X-Invoice-Token": token + "x"}).status_code == 404
    assert client.get("/public/saas-invoice-checkout/invoice-b", headers=headers).status_code == 404
    wrong_company = make_invoice_token("invoice-a", "company-b")
    assert client.get(path, headers={"X-Invoice-Token": wrong_company}).status_code == 404
    expired = jwt.encode({"type": "saas_invoice_checkout", "invoice_id": "invoice-a",
                          "company_id": "company-a", "iat": 1, "exp": 2}, _key(), algorithm="HS256")
    assert client.get(path, headers={"X-Invoice-Token": expired}).status_code == 404
    assert client.get(f"{path}/stripe/status/pi-other", headers=headers).status_code == 404

    response = client.post(f"{path}/payment", headers=headers, json={"provider": "stripe", "method": "card"})
    assert response.status_code == 200
    assert response.json()["can_save_card"] is False
    assert creator.await_args.args[2][0]["paid_amount"] == 40
    db.subscription_invoices.documents[0]["status"] = "paid"
    response = client.post(f"{path}/payment", headers=headers, json={"provider": "stripe", "method": "card"})
    assert response.status_code == 409
    assert creator.await_count == 1


def test_invoice_checkout_provider_returns_to_public_page(monkeypatch):
    _initialize_saas_payment_routes()
    from routes import saas_uni5pay

    monkeypatch.setenv("APP_PUBLIC_URL", "https://app.example.test")
    monkeypatch.setenv("REACT_APP_BACKEND_URL", "https://app.example.test")
    success, failure, _ = saas_uni5pay._callback_urls("transaction", "/saas/factuur-betalen/invoice-a")
    assert success.startswith("https://app.example.test/saas/factuur-betalen/invoice-a?")
    assert failure.startswith("https://app.example.test/saas/factuur-betalen/invoice-a?")
    assert "token" not in success


@pytest.mark.parametrize("provider", ["uni5pay", "mope"])
def test_invoice_checkout_starts_scoped_hosted_payment(monkeypatch, provider):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from saas_invoice_access import make_invoice_token

    _initialize_saas_payment_routes()
    from routes import _deps, saas_invoice_checkout, saas_mope, saas_uni5pay

    monkeypatch.setenv("JWT_SECRET", "invoice-checkout-test-only")
    db = _Database()
    db.subscription_invoices.documents.append({
        "id": "invoice-a", "company_id": "company-a", "amount": 100, "paid_amount": 40, "status": "open",
    })
    monkeypatch.setattr(_deps, "db", db)
    creator = AsyncMock(return_value={"transaction_id": "tx"})
    target = saas_uni5pay if provider == "uni5pay" else saas_mope
    monkeypatch.setattr(target, "_create_invoice_payment", creator)
    app = FastAPI()
    app.include_router(saas_invoice_checkout.router)
    response = TestClient(app).post(
        "/public/saas-invoice-checkout/invoice-a/payment",
        headers={"X-Invoice-Token": make_invoice_token("invoice-a", "company-a")},
        json={"provider": provider, "method": "link"},
    )
    assert response.status_code == 200
    if provider == "uni5pay":
        assert creator.await_args.args[0].return_to == "/saas/factuur-betalen/invoice-a"
        assert creator.await_args.args[2][0]["company_id"] == "company-a"
    else:
        assert creator.await_args.kwargs["guest_checkout"] is True
        assert creator.await_args.args[2]["company_id"] == "company-a"


def test_billing_returns_registration_customer_only_for_pending_registration():
    from billing_access import billing_access_state, company_billing_access

    source = ast.parse((Path(__file__).parents[1] / "server.py").read_text(encoding="utf-8-sig"))
    handler = next(node for node in source.body if isinstance(node, ast.AsyncFunctionDef) and node.name == "billing_me")
    handler.decorator_list = []
    handler.args.defaults = []
    db = _Database()
    db.companies.documents.append({
        "id": "company-1", "name": "Voorbeeld", "plan": "starter",
        "billing_status": "pending_payment", "owner_email": "owner@example.test",
        "telefoon": "123", "address": "Straat 1", "pending_invoice_id": "invoice-1",
    })
    db.users.documents.append({"company_id": "company-1", "email": "owner@example.test", "name": "Eigenaar"})
    db.subscription_invoices.documents.append({"id": "invoice-1", "status": "open"})
    namespace = {
        "db": db,
        "company_id_of": lambda user: user["company_id"],
        "apply_scheduled_plan_change": AsyncMock(side_effect=lambda database, company, now: company),
        "_plan_for_company": AsyncMock(return_value={"amount": 100, "currency": "SRD"}),
        "billing_access_state": billing_access_state,
        "company_billing_access": company_billing_access,
        "now_utc": lambda: datetime.now(timezone.utc),
        "datetime": datetime,
    }
    exec(compile(ast.Module(body=[handler], type_ignores=[]), "<billing me>", "exec"), namespace)
    user = {"company_id": "company-1", "email": "other@example.test"}
    result = asyncio.run(namespace["billing_me"](user))
    assert result["registration_customer"] == {
        "company_name": "Voorbeeld", "name": "Eigenaar", "email": "owner@example.test",
        "phone": "123", "address": "Straat 1",
    }
    db.companies.documents[0]["billing_status"] = "active"
    result = asyncio.run(namespace["billing_me"](user))
    assert result["registration_customer"] is None


def test_overdue_access_tracks_oldest_unpaid_invoice_and_payment():
    from billing_access import company_billing_access

    async def scenario():
        db = _Database()
        db.subscription_invoices.documents.extend([
            {"id": "old", "company_id": "company-a", "status": "open", "amount": 100, "due_date": "2026-12-10"},
            {"id": "new", "company_id": "company-a", "status": "open", "amount": 100, "paid_amount": 40, "due_date": "2026-12-20"},
            {"id": "settled", "company_id": "company-a", "status": "open", "amount": 100, "paid_amount": 100, "due_date": "2026-01-10"},
            {"id": "merged", "company_id": "company-a", "status": "open", "amount": 100, "due_date": "2026-01-10", "merged_into_invoice_id": "old"},
            {"id": "other", "company_id": "company-b", "status": "open", "amount": 100, "due_date": "2026-01-10"},
        ])
        now = datetime(2026, 12, 22, tzinfo=timezone.utc)
        db.companies.documents.append({"id": "company-a", "billing_status": "active", "subscription_started_at": "2026-01-01"})
        company = db.companies.documents[0]
        access = await company_billing_access(db, company, now)
        assert access["overdue_at"] == "2026-12-11T03:00:00+00:00"
        assert access["access_restricted"]
        db.subscription_invoices.documents[0]["status"] = "paid"
        access = await company_billing_access(db, company, now)
        assert access["overdue_at"] == "2026-12-21T03:00:00+00:00"
        assert access["access_restricted"]
        db.subscription_invoices.documents[1]["status"] = "paid"
        access = await company_billing_access(db, company, now)
        assert access["status"] == "active"
        assert not access["access_restricted"]
        assert "billing_overdue_restricted_at" not in company

    asyncio.run(scenario())


def test_restricted_access_keeps_billing_export_and_kiosk_payments():
    import re
    from starlette.requests import Request

    source = ast.parse((Path(__file__).parents[1] / "server.py").read_text(encoding="utf-8-sig"))
    nodes = [node for node in source.body if isinstance(node, ast.FunctionDef)
             and node.name in {"_billing_request_is_allowed", "_kiosk_billing_request_is_allowed"}]
    namespace = {"Optional": __import__("typing").Optional, "Request": Request, "re": re}
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "<billing access>", "exec"), namespace)

    def request(method, path):
        return Request({"type": "http", "method": method, "path": path, "headers": [], "query_string": b""})

    allowed = namespace["_billing_request_is_allowed"]
    for method, path in [
        ("GET", "/api/billing/me/invoices"), ("GET", "/api/companies/me/backup"),
        ("POST", "/api/saas-uni5pay/create-payment"), ("GET", "/api/saas-uni5pay/payment-status/123"),
        ("POST", "/api/saas-stripe/create-intent"), ("POST", "/api/billing/me/bank-confirm"),
        ("POST", "/api/auth/logout"), ("POST", "/api/auth/admin-to-kiosk"),
    ]:
        assert allowed(request(method, path), "past_due"), path
    assert not allowed(request("GET", "/api/tenants"), "past_due")
    kiosk = namespace["_kiosk_billing_request_is_allowed"]
    for method, path in [
        ("GET", "/api/kiosk/tenants/123"), ("POST", "/api/kiosk/payments"),
        ("POST", "/api/kiosk/uni5pay/request"), ("POST", "/api/kiosk/mope/request"),
        ("POST", "/api/kiosk/customer-displays/claim"), ("PUT", "/api/kiosk/customer-displays/123"),
    ]:
        assert kiosk(request(method, path)), path
    assert not kiosk(request("POST", "/api/kiosk/tenants/123/notes"))


class SaaSPlanChangeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        _initialize_saas_payment_routes()

    def test_upgrade_bills_only_remaining_price_difference_and_keeps_base_invoice(self):
        from routes import _deps

        async def scenario():
            db = _Database()
            db.companies.documents.append({
                "id": "company-a", "plan": "starter", "billing_status": "active",
                "subscription_renews_at": "2026-12-28T00:00:00+00:00",
            })
            base, _ = await append_company_invoice_charge(db, {
                "id": "base", "company_id": "company-a", "plan": "starter", "kind": "subscription",
                "amount": 90.32, "status": "open", "period_start": "2026-12-04", "period_end": "2026-12-31",
            }, "subscription:2026-12-04")
            before = copy.deepcopy(base)
            handler = _plan_change_handler(db, datetime(2026, 12, 4, 10, tzinfo=timezone.utc))
            with patch.object(_deps, "db", db):
                result = await handler(SimpleNamespace(plan="professional"), {"company_id": "company-a"})
                repeat = await handler(SimpleNamespace(plan="professional"), {"company_id": "company-a"})
            self.assertEqual(result["effective"], "after_payment")
            self.assertEqual(result["invoice"]["amount"], 45.16)
            self.assertEqual(result["invoice"]["due_date"], "2027-01-10")
            self.assertEqual(repeat["invoice"]["id"], result["invoice"]["id"])
            self.assertEqual(await db.subscription_invoices.find_one({"id": "base"}), before)
            self.assertEqual(len(db.subscription_invoices.documents), 2)
            self.assertEqual(db.companies.documents[0]["plan"], "starter")
            paid = await update_invoice_paid_amount(db, result["invoice"]["id"], 45.16)
            await activate_company_after_saas_payment(
                db, "company-a", datetime(2026, 12, 4, 12, tzinfo=timezone.utc),
                AsyncMock(return_value={"interval": "month"}), invoice=paid, plan_in_payment="professional",
            )
            active = db.companies.documents[0]
            self.assertEqual(active["plan"], "professional")
            self.assertEqual(active["subscription_renews_at"], "2026-12-28T00:00:00+00:00")
            self.assertEqual(company_plan_for_period(active, datetime(2026, 12, 1, tzinfo=timezone.utc)), "starter")
            self.assertEqual(company_plan_for_period(active, datetime(2027, 1, 1, tzinfo=timezone.utc)), "professional")

        asyncio.run(scenario())

    def test_downgrade_waits_until_next_month_without_an_extra_invoice(self):
        async def scenario():
            for target in ("starter", "free"):
                db = _Database()
                company = {"id": "company-a", "plan": "professional", "billing_status": "active",
                           "subscription_renews_at": "2026-12-28T00:00:00+00:00"}
                db.companies.documents.append(company)
                handler = _plan_change_handler(db, datetime(2026, 12, 4, tzinfo=timezone.utc))
                result = await handler(SimpleNamespace(plan=target), {"company_id": "company-a"})
                repeat = await handler(SimpleNamespace(plan=target), {"company_id": "company-a"})
                self.assertEqual(result["effective"], "next_renewal")
                self.assertEqual(result["effective_at"], "2027-01-01T00:00:00+00:00")
                self.assertEqual(repeat["effective_at"], result["effective_at"])
                self.assertEqual(db.subscription_invoices.documents, [])
                pending = await db.companies.find_one({"id": "company-a"})
                not_yet = await apply_scheduled_plan_change(db, pending, datetime(2026, 12, 31, 23, 59, tzinfo=timezone.utc))
                self.assertEqual(not_yet["plan"], "professional")
                active = await apply_scheduled_plan_change(db, pending, datetime(2027, 1, 1, tzinfo=timezone.utc))
                self.assertEqual(active["plan"], target)
                self.assertNotIn("pending_plan", active)
                self.assertEqual(active["subscription_renews_at"], company["subscription_renews_at"])
                self.assertEqual(company_plan_for_period(active, datetime(2026, 12, 1, tzinfo=timezone.utc)), "professional")
                self.assertEqual(company_plan_for_period(active, datetime(2027, 1, 1, tzinfo=timezone.utc)), target)
                await apply_scheduled_plan_change(db, active, datetime(2027, 1, 2, tzinfo=timezone.utc))
                self.assertEqual(len([row for row in db.audit_log.documents if row["type"] == "scheduled_plan_change"]), 1)
        asyncio.run(scenario())

    def test_trial_change_and_cancelling_a_scheduled_change_create_no_invoice(self):
        async def scenario():
            db = _Database()
            db.companies.documents.append({"id": "company-a", "plan": "starter", "billing_status": "trial"})
            handler = _plan_change_handler(db, datetime(2026, 12, 4, tzinfo=timezone.utc))
            result = await handler(SimpleNamespace(plan="professional"), {"company_id": "company-a"})
            self.assertEqual(result["effective"], "immediate")
            self.assertEqual(db.companies.documents[0]["billing_status"], "trial")
            db.companies.documents[0].update({"billing_status": "active"})
            await handler(SimpleNamespace(plan="starter"), {"company_id": "company-a"})
            cancelled = await handler(SimpleNamespace(plan="professional"), {"company_id": "company-a"})
            self.assertEqual(cancelled["effective"], "already_active")
            self.assertNotIn("pending_plan_effective_at", db.companies.documents[0])
            self.assertNotIn("pending_plan", db.companies.documents[0])
            self.assertEqual(db.subscription_invoices.documents, [])
        asyncio.run(scenario())

    def test_payment_does_not_activate_a_future_scheduled_downgrade(self):
        async def scenario():
            db = _Database()
            db.companies.documents.append({
                "id": "company-a", "plan": "professional", "billing_status": "active",
                "pending_plan": "starter", "pending_plan_effective_at": "2027-01-01T00:00:00+00:00",
            })
            await activate_company_after_saas_payment(
                db, "company-a", datetime(2026, 12, 10, tzinfo=timezone.utc),
                AsyncMock(return_value={"interval": "month"}), plan_in_payment="starter",
            )
            self.assertEqual(db.companies.documents[0]["plan"], "professional")
            self.assertEqual(db.companies.documents[0]["pending_plan"], "starter")
        asyncio.run(scenario())

    def test_auto_invoices_use_old_price_for_december_and_downgraded_price_for_january(self):
        from routes import _deps, superadmin

        async def scenario():
            db = _Database()
            db.companies.documents.append({
                "id": "company-a", "plan": "professional", "billing_status": "active",
                "subscription_renews_at": "2026-12-28",
                "pending_plan": "starter", "pending_plan_effective_at": "2027-01-01T00:00:00+00:00",
            })
            november, _ = await append_company_invoice_charge(db, {
                "id": "november", "company_id": "company-a", "kind": "subscription",
                "plan": "professional", "amount": 150, "currency": "SRD", "status": "open",
                "period_start": "2026-11-01", "period_end": "2026-11-30", "due_date": "2026-12-10",
            }, "manual:2026-11-01")
            clock = [datetime(2027, 1, 1, 9, tzinfo=timezone.utc)]
            prices = {"professional": 150, "starter": 100}

            async def summary(company):
                return {"monthly_amount": prices[company["plan"]], "currency": "SRD"}

            ids = iter(["december", "january"])
            with patch.multiple(
                _deps, create=True, db=db, now_utc=lambda: clock[0],
                get_plan=AsyncMock(return_value={"interval": "month"}),
                billing_summary=summary,
                fixed_monthly_billing_period=fixed_monthly_billing_period,
                fixed_monthly_invoice_date=fixed_monthly_invoice_date,
                saas_invoice_cycle_fields=saas_invoice_cycle_fields,
                saas_due_date=saas_invoice_due_date, iso=lambda date: date.isoformat(),
                new_id=lambda: next(ids),
            ), patch.dict(sys.modules, {"routes.saas_stripe": SimpleNamespace(on_new_saas_invoice=AsyncMock())}):
                await superadmin.saas_auto_invoice_tick()
                clock[0] = datetime(2027, 1, 28, 9, tzinfo=timezone.utc)
                await superadmin.saas_auto_invoice_tick()
            december = await db.subscription_invoices.find_one({"id": "december"})
            january = await db.subscription_invoices.find_one({"id": "january"})
            self.assertEqual((december["plan"], december["amount"]), ("professional", 150))
            self.assertEqual((january["plan"], january["amount"]), ("starter", 100))
            self.assertEqual(december["due_date"], "2027-01-10")
            self.assertEqual(january["due_date"], "2027-02-10")
            self.assertEqual(await db.subscription_invoices.find_one({"id": "november"}), november)
            self.assertEqual(db.companies.documents[0]["plan"], "starter")
        asyncio.run(scenario())


class SaaSManualInvoiceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        _initialize_saas_payment_routes()

    def test_manual_default_uses_latest_billing_month_and_its_next_tenth(self):
        from routes import _deps, superadmin

        async def scenario(now, expected_start, expected_due, requested_start=None, interval="month"):
            db = _Database()
            db.companies.documents.append({"id": "company-a", "plan": "professional"})
            with patch.multiple(
                _deps, create=True, db=db, now_utc=lambda: now,
                get_plan=AsyncMock(return_value={"interval": interval}),
                monthly_billing_period=monthly_billing_period,
                fixed_monthly_billing_period=fixed_monthly_billing_period,
                plan_period_start=plan_period_start, plan_period_end=plan_period_end,
                saas_invoice_amount=saas_invoice_amount, saas_due_date=saas_invoice_due_date,
                saas_invoice_cycle_fields=saas_invoice_cycle_fields,
                iso=lambda value: value.isoformat(), new_id=lambda: "manual",
            ), patch.dict(sys.modules, {"routes.saas_stripe": SimpleNamespace(on_new_saas_invoice=AsyncMock())}):
                result = await superadmin.create_subscription_invoice(
                    superadmin.NewInvoiceIn(company_id="company-a", amount=150, period_start=requested_start),
                    {"email": "operator@example.test"},
                )
            self.assertEqual(result["period_start"][:10], expected_start)
            self.assertEqual(result["due_date"], expected_due)
            self.assertEqual(result["amount"], 150)

        for day, start, due in [(4, "2026-11-01", "2026-12-10"), (28, "2026-12-01", "2027-01-10")]:
            with self.subTest(day=day):
                asyncio.run(scenario(datetime(2026, 12, day, tzinfo=timezone.utc), start, due))
        asyncio.run(scenario(datetime(2027, 1, 20, tzinfo=timezone.utc), "2026-11-01", "2026-12-10", "2026-11-01"))
        asyncio.run(scenario(datetime(2026, 12, 4, tzinfo=timezone.utc), "2026-12-04", "2026-12-10", interval="quarter"))

    def test_unpaid_demo_correction_preserves_provider_attempts_and_company_plan(self):
        from routes import _deps, superadmin

        async def scenario():
            db = _Database()
            db.companies.documents.append({
                "id": "company-a", "plan": "professional", "pending_plan": "starter",
                "pending_plan_effective_at": "2027-01-01", "subscription_renews_at": "2026-12-28",
            })
            await append_company_invoice_charge(db, {
                "id": "demo", "company_id": "company-a", "manual": True, "kind": "subscription",
                "plan": "professional", "amount": 135.48, "status": "open",
                "period_start": "2026-12-04", "period_end": "2026-12-31", "due_date": "2026-12-10",
            }, "manual:2026-12-04")
            attempt = {"id": "tx", "invoice_id": "demo", "original_amount": "135.48",
                       "invoice_amounts": {"demo": "135.48"}, "status": "pending"}
            db.saas_uni5pay_transactions.documents.append(copy.deepcopy(attempt))
            company = copy.deepcopy(db.companies.documents[0])
            with patch.multiple(
                _deps, create=True, db=db, now_utc=lambda: datetime(2026, 12, 4, tzinfo=timezone.utc),
                get_plan=AsyncMock(return_value={"interval": "month"}),
                plan_period_start=plan_period_start, plan_period_end=plan_period_end,
                saas_due_date=saas_invoice_due_date, iso=lambda value: value.isoformat(), new_id=lambda: "audit",
            ):
                result = await superadmin.correct_subscription_invoice("demo", superadmin.CorrectInvoiceIn(
                    expected_amount=135.48, amount=150, period_start="2026-11-01",
                    reason="Correctie demo: november in plaats van december",
                ), {"email": "operator@example.test"})
            self.assertEqual((result["amount"], result["balance_due"]), (150, 150))
            self.assertEqual(result["period_start"][:10], "2026-11-01")
            self.assertEqual(result["period_end"][:10], "2026-11-30")
            self.assertEqual(result["due_date"], "2026-12-10")
            self.assertEqual(result["charge_key"], "subscription:2026-11")
            self.assertEqual(result["charge_history"][0]["amount"], 150)
            self.assertEqual(result["correction_history"][0]["before"]["amount"], 135.48)
            self.assertEqual(db.saas_uni5pay_transactions.documents[0], attempt)
            self.assertEqual(db.companies.documents[0], company)
            partial = await update_invoice_paid_amount(db, "demo", 135.48)
            self.assertEqual(round(partial["balance_due"], 2), 14.52)
            self.assertEqual(partial["status"], "open")
        asyncio.run(scenario())

    def test_correction_rejects_paid_or_duplicate_month_invoices(self):
        from fastapi import HTTPException
        from routes import _deps, superadmin

        async def scenario(blocker):
            db = _Database()
            invoice, _ = await append_company_invoice_charge(db, {
                "id": "demo", "company_id": "company-a", "manual": True, "kind": "subscription",
                "plan": "professional", "amount": 135.48, "status": "open",
                "period_start": "2026-12-04", "period_end": "2026-12-31",
            }, "manual:2026-12-04")
            if blocker == "paid":
                db.subscription_invoices.documents[0]["paid_amount"] = 10
            elif blocker == "payment":
                db.subscription_payments.documents.append({"id": "pay", "invoice_id": "demo", "amount": 10})
            elif blocker == "duplicate":
                await append_company_invoice_charge(db, {
                    **invoice, "id": "november", "period_start": "2026-11-01", "period_end": "2026-11-30",
                }, "manual:2026-11-01")
            before = copy.deepcopy(db.subscription_invoices.documents)
            with patch.multiple(
                _deps, create=True, db=db, now_utc=lambda: datetime(2026, 12, 4, tzinfo=timezone.utc),
                get_plan=AsyncMock(return_value={"interval": "month"}),
                plan_period_start=plan_period_start, plan_period_end=plan_period_end,
                saas_due_date=saas_invoice_due_date, iso=lambda value: value.isoformat(), new_id=lambda: "audit",
            ):
                with self.assertRaises(HTTPException) as raised:
                    await superadmin.correct_subscription_invoice("demo", superadmin.CorrectInvoiceIn(
                        expected_amount=135.48 if blocker != "stale" else 100,
                        amount=150, period_start="2026-11-01", reason="Correctie november",
                    ), {"email": "operator@example.test"})
                self.assertEqual(raised.exception.status_code, 409)
            self.assertEqual(db.subscription_invoices.documents, before)
        for blocker in ["paid", "payment", "duplicate", "stale"]:
            with self.subTest(blocker=blocker):
                asyncio.run(scenario(blocker))

    def test_saas_pdf_and_email_use_the_invoice_deadline_not_fourteen_days(self):
        import pdf_gen
        from routes import _deps, superadmin

        invoice = {"id": "demo", "company_id": "company-a", "plan": "professional", "amount": 150,
                   "currency": "SRD", "due_date": "2026-12-10", "status": "open"}
        with patch.multiple(pdf_gen, _build=lambda elements, **kwargs: elements,
                            _brand_header=lambda *args: None, _verification_footer=lambda *args: None):
            elements = pdf_gen.saas_invoice_pdf(invoice, {"name": "Testbedrijf"})
        text = " ".join(element.getPlainText() for element in elements if hasattr(element, "getPlainText"))
        self.assertIn("uiterlijk op 10 december 2026", text)
        self.assertNotIn("binnen 14 dagen", text)

        async def scenario():
            db = _Database()
            db.subscription_invoices.documents.append(invoice)
            db.companies.documents.append({"id": "company-a", "owner_email": "owner@example.test"})
            email = AsyncMock(return_value=True)
            with patch.multiple(_deps, create=True, db=db, saas_email=email,
                                now_utc=lambda: datetime(2026, 12, 4, tzinfo=timezone.utc),
                                iso=lambda value: value.isoformat()), patch.object(pdf_gen, "saas_invoice_pdf", return_value=b"pdf"):
                await superadmin.email_invoice("demo", superadmin.EmailInvoiceIn(), {"email": "operator@example.test"})
            self.assertIn("uiterlijk op 2026-12-10", email.await_args.kwargs["body_html"])
            self.assertNotIn("binnen 14 dagen", email.await_args.kwargs["body_html"])
            self.assertTrue(email.await_args.kwargs["customer"])
            self.assertEqual(email.await_args.kwargs["attachments"][0][1], b"pdf")
        asyncio.run(scenario())

    def test_only_superadmin_can_correct_subscription_invoices(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from routes import _deps, superadmin

        for user in [None, {"role": "admin"}]:
            with self.subTest(user=user):
                db = _Database()
                app = FastAPI()
                app.include_router(superadmin.router, prefix="/api")
                with patch.multiple(_deps, db=db, get_current_user=AsyncMock(return_value=user)), TestClient(app) as client:
                    result = client.patch("/api/superadmin/subscription-invoices/demo", json={
                        "expected_amount": 135.48, "amount": 150, "period_start": "2026-11-01",
                        "reason": "Correctie november",
                    })
                self.assertEqual(result.status_code, 403)
                self.assertEqual(db.subscription_invoices.documents, [])
                self.assertEqual(db.audit_log.documents, [])


class SaaSInvoicingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        _initialize_saas_payment_routes()

    def test_explicit_cascade_removes_linked_records_but_preserves_other_invoices_and_subscription(self):
        from routes import _deps, saas_stripe, superadmin

        for status in ("open", "paid"):
            with self.subTest(status=status):
                async def scenario():
                    db = _Database()
                    invoice = {"id": "target", "company_id": "company-a", "status": status, "amount": 100,
                               "paid_amount": 100 if status == "paid" else 0, "financial_activity": True}
                    other = {"id": "other", "company_id": "company-a", "status": "open", "amount": 200}
                    db.subscription_invoices.documents.extend([
                        invoice, copy.deepcopy(other),
                        {"id": "alias", "company_id": "company-a", "merged_into_invoice_id": "target", "status": "merged"},
                    ])
                    company = {"id": "company-a", "plan": "starter", "billing_status": "active",
                               "subscription_renews_at": "2027-02-01", "pending_invoice_id": "target", "pending_plan": "pro"}
                    db.companies.documents.append(copy.deepcopy(company))
                    linked = {
                        "subscription_payments": {"id": "pay", "invoice_id": "alias", "bank_statement_id": "bank"},
                        "saas_payment_requests": {"id": "request", "invoice_id": "target", "bank_statement_id": "bank"},
                        "saas_payment_plans": {"id": "plan", "source_invoice_id": "alias", "invoice_id": "target"},
                        "saas_stripe_transactions": {"id": "stripe", "payment_intent_id": "stripe-target", "invoice_ids": ["target", "alias"], "status": "pending"},
                        "saas_uni5pay_transactions": {"id": "uni", "mcht_order_no": "uni-target", "invoice_id": "target", "status": "paid"},
                        "saas_mope_transactions": {"id": "mope", "payment_request_id": "mope-target", "invoice_id": "target", "status": "failed"},
                        "bank_statements": {"id": "bank", "data_b64": "test"},
                    }
                    for collection, record in linked.items():
                        getattr(db, collection).documents.extend([
                            record, {"id": f"keep-{collection}", "invoice_id": "other"},
                        ])
                    activation = AsyncMock()
                    with patch.multiple(
                        _deps, db=db, new_id=lambda: "audit-cascade", now_utc=lambda: datetime(2026, 12, 4, tzinfo=timezone.utc),
                        iso=lambda value: value.isoformat(), activate_company_after_payment=activation,
                    ):
                        result = await superadmin.delete_subscription_invoice("target", {"email": "operator@example.test"}, delete_payments=True)
                        for provider, reference in (("stripe", "stripe-target"), ("uni5pay", "uni-target"), ("mope", "mope-target")):
                            await saas_stripe._mark_paid(reference, provider)
                    self.assertTrue(result["ok"])
                    self.assertEqual(result["deleted_counts"]["subscription_invoices"], 2)
                    self.assertEqual(db.subscription_invoices.documents, [other])
                    for collection in linked:
                        self.assertEqual(result["deleted_counts"][collection], 1)
                        self.assertEqual(getattr(db, collection).documents, [{"id": f"keep-{collection}", "invoice_id": "other"}])
                    self.assertEqual(db.companies.documents, [{key: value for key, value in company.items() if key not in {"pending_plan", "pending_invoice_id"}}])
                    self.assertEqual(db.audit_log.documents[0]["type"], "subscription_invoice_deleted")
                    self.assertEqual(db.audit_log.documents[0]["deleted_counts"], result["deleted_counts"])
                    activation.assert_not_awaited()
                asyncio.run(scenario())

    def test_cascade_requires_explicit_permission_for_shared_financial_data(self):
        from fastapi import HTTPException
        from routes import _deps, superadmin

        for collection, shared in [
            ("saas_stripe_transactions", {"id": "shared", "invoice_ids": ["target", "other"]}),
            ("saas_payment_plans", {"id": "shared", "source_invoice_id": "target", "invoice_id": "other"}),
            ("payments", {"id": "rental", "invoice_id": "rental-invoice", "bank_statement_id": "bank"}),
        ]:
            with self.subTest(collection=collection):
                async def scenario():
                    db = _Database()
                    invoice = {"id": "target", "status": "paid", "amount": 100}
                    db.subscription_invoices.documents.append(copy.deepcopy(invoice))
                    db.bank_statements.documents.append({"id": "bank", "invoice_id": "target"})
                    getattr(db, collection).documents.append(copy.deepcopy(shared))
                    with patch.object(_deps, "db", db), self.assertRaises(HTTPException) as raised:
                        await superadmin.delete_subscription_invoice("target", {}, delete_payments=True)
                    self.assertEqual(raised.exception.status_code, 409)
                    self.assertIn("niets verwijderd", raised.exception.detail)
                    self.assertEqual(db.subscription_invoices.documents, [invoice])
                    self.assertEqual(getattr(db, collection).documents, [shared])
                    self.assertEqual(db.bank_statements.documents, [{"id": "bank", "invoice_id": "target"}])
                    self.assertEqual(db.audit_log.documents, [])
                asyncio.run(scenario())

    def test_shared_cascade_removes_connected_saas_records_without_deleting_other_invoices(self):
        from routes import _deps, superadmin

        async def scenario():
            db = _Database()
            others = [
                {"id": "other", "company_id": "company-a", "status": "paid", "amount": 200, "paid_amount": 200, "saas_plan_id": "shared-plan"},
                {"id": "third", "company_id": "company-a", "status": "open", "amount": 300, "saas_plan_id": "shared-plan"},
            ]
            db.subscription_invoices.documents.extend([
                {"id": "target", "company_id": "company-a", "status": "paid", "amount": 100, "financial_activity": True},
                *copy.deepcopy(others),
            ])
            db.saas_payment_plans.documents.extend([
                {"id": "shared-plan", "source_invoice_id": "target", "invoice_id": "other"},
                {"id": "independent-plan", "invoice_id": "other"},
            ])
            db.bank_statements.documents.append({"id": "shared-bank", "invoice_id": "target"})
            db.saas_stripe_transactions.documents.extend([
                {"id": "shared", "payment_intent_id": "pi-shared", "invoice_ids": ["target", "other"]},
                {"id": "independent", "payment_intent_id": "pi-independent", "invoice_id": "other"},
            ])
            db.saas_uni5pay_transactions.documents.append({"id": "connected", "invoice_id": "other", "mcht_order_no": "uni-connected"})
            db.subscription_payments.documents.extend([
                {"id": "target-pay", "invoice_id": "target", "stripe_payment_intent_id": "pi-shared", "reference": "stripe:"},
                {"id": "other-pay", "invoice_id": "other", "reference": "stripe:pi-shared", "bank_statement_id": "shared-bank"},
                {"id": "connected-pay", "invoice_id": "other", "bank_statement_id": "shared-bank", "uni5pay_order_no": "uni-connected"},
                {"id": "third-pay", "invoice_id": "third", "uni5pay_order_no": "uni-connected"},
                {"id": "independent-pay", "invoice_id": "other", "stripe_payment_intent_id": "pi-independent"},
                {"id": "unrelated-empty-reference", "invoice_id": "other", "reference": "stripe:"},
            ])
            db.saas_payment_requests.documents.append({"id": "shared-request", "invoice_id": "other", "plan_id": "shared-plan"})
            with patch.multiple(
                _deps, db=db, new_id=lambda: "audit-shared", now_utc=lambda: datetime(2026, 12, 4, tzinfo=timezone.utc),
                iso=lambda value: value.isoformat(),
            ):
                result = await superadmin.delete_subscription_invoice(
                    "target", {}, delete_payments=True, delete_shared_payments=True,
                )
            self.assertTrue(result["ok"])
            self.assertEqual(result["deleted_counts"]["subscription_invoices"], 1)
            self.assertEqual(result["deleted_counts"]["subscription_payments"], 4)
            self.assertEqual(db.subscription_invoices.documents, [
                {key: value for key, value in other.items() if key != "saas_plan_id"} for other in others
            ])
            self.assertEqual(db.subscription_payments.documents, [
                {"id": "independent-pay", "invoice_id": "other", "stripe_payment_intent_id": "pi-independent"},
                {"id": "unrelated-empty-reference", "invoice_id": "other", "reference": "stripe:"},
            ])
            self.assertEqual(db.saas_stripe_transactions.documents, [{"id": "independent", "payment_intent_id": "pi-independent", "invoice_id": "other"}])
            self.assertEqual(db.saas_payment_plans.documents, [{"id": "independent-plan", "invoice_id": "other"}])
            self.assertEqual(db.saas_uni5pay_transactions.documents, [])
            self.assertEqual(db.bank_statements.documents, [])
            self.assertEqual(db.saas_payment_requests.documents, [])
        asyncio.run(scenario())

    def test_shared_saas_cleanup_preserves_rental_payment_and_its_bank_document(self):
        from routes import _deps, superadmin

        async def scenario():
            db = _Database()
            db.subscription_invoices.documents.append({"id": "target", "status": "paid", "amount": 100})
            bank = {"id": "bank", "invoice_id": "target", "tenant_id": "tenant", "data_b64": "test"}
            rental = {"id": "rental-payment", "invoice_id": "rental-invoice", "bank_statement_id": "bank", "amount": 50}
            db.bank_statements.documents.append(copy.deepcopy(bank))
            db.payments.documents.append(copy.deepcopy(rental))
            db.subscription_payments.documents.append({"id": "saas-payment", "invoice_id": "target", "bank_statement_id": "bank"})
            with patch.multiple(
                _deps, db=db, new_id=lambda: "audit-rental", now_utc=lambda: datetime(2026, 12, 4, tzinfo=timezone.utc),
                iso=lambda value: value.isoformat(),
            ):
                result = await superadmin.delete_subscription_invoice("target", {}, delete_payments=True, delete_shared_payments=True)
            self.assertTrue(result["ok"])
            self.assertEqual(db.subscription_invoices.documents, [])
            self.assertEqual(db.subscription_payments.documents, [])
            self.assertEqual(db.payments.documents, [rental])
            self.assertEqual(db.bank_statements.documents, [{key: value for key, value in bank.items() if key != "invoice_id"}])
        asyncio.run(scenario())

    def test_partial_shared_cleanup_retains_identifiers_and_blocks_other_payment_writes_until_retry(self):
        from fastapi import HTTPException
        from pymongo.errors import PyMongoError
        from routes import _deps, saas_stripe, superadmin

        async def scenario():
            db = _Database()
            db.subscription_invoices.documents.extend([
                {"id": "target", "status": "open", "amount": 100},
                {"id": "other", "status": "open", "amount": 200},
            ])
            db.bank_statements.documents.append({"id": "bank", "invoice_id": "target"})
            db.subscription_payments.documents.extend([
                {"id": "target-pay", "invoice_id": "target", "bank_statement_id": "bank"},
                {"id": "other-pay", "invoice_id": "other", "bank_statement_id": "bank", "uni5pay_order_no": "shared-uni"},
            ])
            db.saas_uni5pay_transactions.documents.append({"id": "uni", "invoice_id": "other", "mcht_order_no": "shared-uni"})
            audit_ids = iter(["audit-first", "audit-retry"])
            with patch.multiple(
                _deps, db=db, new_id=lambda: next(audit_ids), now_utc=lambda: datetime(2026, 12, 4, tzinfo=timezone.utc),
                iso=lambda value: value.isoformat(),
            ):
                with patch.object(
                    db.saas_uni5pay_transactions, "delete_many", AsyncMock(side_effect=PyMongoError("simulated shared cleanup failure")),
                ), self.assertLogs(superadmin.logger, level="ERROR"), self.assertRaises(HTTPException) as raised:
                    await superadmin.delete_subscription_invoice("target", {}, delete_payments=True, delete_shared_payments=True)
                self.assertEqual(raised.exception.status_code, 503)
                other = await db.subscription_invoices.find_one({"id": "other"})
                self.assertEqual(other["financial_cleanup_pending"], "target")
                with self.assertRaises(HTTPException):
                    async with saas_stripe._invoice_operation([other]):
                        self.fail("Payments must remain paused until cleanup succeeds")
                result = await superadmin.delete_subscription_invoice("target", {}, delete_payments=True, delete_shared_payments=True)
                self.assertTrue(result["ok"])
            self.assertEqual(db.subscription_invoices.documents, [{"id": "other", "status": "open", "amount": 200}])
            self.assertEqual(db.saas_uni5pay_transactions.documents, [])
            self.assertEqual(db.subscription_payments.documents, [])
            self.assertEqual(db.bank_statements.documents, [])
        asyncio.run(scenario())

    def test_active_financial_operation_blocks_cascade_until_it_finishes(self):
        from fastapi import HTTPException
        from routes import _deps, saas_stripe, superadmin

        async def scenario():
            db = _Database()
            invoice = {"id": "target", "status": "open", "amount": 100}
            other = {"id": "other", "status": "open", "amount": 200}
            db.subscription_invoices.documents.append(copy.deepcopy(invoice))
            db.subscription_invoices.documents.append(copy.deepcopy(other))
            db.saas_stripe_transactions.documents.append({"id": "shared", "invoice_ids": ["target", "other"]})
            with patch.multiple(
                _deps, db=db, new_id=lambda: "audit-lock", now_utc=lambda: datetime(2026, 12, 4, tzinfo=timezone.utc),
                iso=lambda value: value.isoformat(),
            ):
                async with saas_stripe._invoice_operation([invoice]):
                    with self.assertRaises(HTTPException) as raised:
                        await superadmin.delete_subscription_invoice("target", {}, delete_payments=True, delete_shared_payments=True)
                    self.assertEqual(raised.exception.status_code, 409)
                    self.assertIsNotNone(await db.subscription_invoices.find_one({"id": "target"}))
                self.assertNotIn("financial_operation_id", db.subscription_invoices.documents[0])
                async with saas_stripe._invoice_operation([other]):
                    with self.assertRaises(HTTPException) as shared_busy:
                        await superadmin.delete_subscription_invoice("target", {}, delete_payments=True, delete_shared_payments=True)
                    self.assertEqual(shared_busy.exception.status_code, 409)
                    self.assertIsNotNone(await db.subscription_invoices.find_one({"id": "target"}))
                result = await superadmin.delete_subscription_invoice("target", {}, delete_payments=True, delete_shared_payments=True)
                self.assertTrue(result["ok"])
            self.assertEqual(db.subscription_invoices.documents, [other])
        asyncio.run(scenario())

    def test_partial_cascade_is_reported_and_can_be_retried_without_new_payment_writes(self):
        from fastapi import HTTPException
        from pymongo.errors import PyMongoError
        from routes import _deps, superadmin

        async def scenario():
            db = _Database()
            db.subscription_invoices.documents.append({"id": "target", "status": "open", "amount": 100})
            db.saas_payment_plans.documents.append({"id": "plan", "invoice_id": "target"})
            db.subscription_payments.documents.append({"id": "pay", "plan_id": "plan", "bank_statement_id": "bank"})
            db.bank_statements.documents.append({"id": "bank"})
            audit_ids = iter(["audit-first", "audit-retry"])
            with patch.multiple(
                _deps, db=db, new_id=lambda: next(audit_ids), now_utc=lambda: datetime(2026, 12, 4, tzinfo=timezone.utc),
                iso=lambda value: value.isoformat(),
            ):
                with patch.object(
                    db.saas_uni5pay_transactions, "delete_many", AsyncMock(side_effect=PyMongoError("simulated cleanup failure")),
                ), self.assertLogs(superadmin.logger, level="ERROR"), self.assertRaises(HTTPException) as raised:
                    await superadmin.delete_subscription_invoice("target", {}, delete_payments=True)
                self.assertEqual(raised.exception.status_code, 503)
                self.assertTrue(db.subscription_invoices.documents[0]["deletion_pending"])
                self.assertNotIn("financial_operation_id", db.subscription_invoices.documents[0])
                with self.assertRaises(ValueError):
                    await register_invoice_financial_activity(db, ["target"])
                result = await superadmin.delete_subscription_invoice("target", {}, delete_payments=True)
                self.assertTrue(result["ok"])
            self.assertEqual(db.subscription_invoices.documents, [])
            self.assertEqual(db.saas_payment_plans.documents, [])
            self.assertEqual(db.subscription_payments.documents, [])
            self.assertEqual(db.bank_statements.documents, [])
        asyncio.run(scenario())

    def test_financial_registration_and_deletion_cannot_both_succeed(self):
        from fastapi import HTTPException
        from routes import _deps, superadmin

        async def scenario():
            db = _Database()
            db.subscription_invoices.documents.append({
                "id": "race", "status": "open", "amount": 100, "paid_amount": 0,
            })
            delete = db.subscription_invoices.find_one_and_delete

            async def register_before_delete(query):
                await register_invoice_financial_activity(db, ["race"])
                return await delete(query)

            with patch.object(_deps, "db", db), patch.object(
                db.subscription_invoices, "find_one_and_delete", side_effect=register_before_delete,
            ), self.assertRaises(HTTPException) as raised:
                await superadmin.delete_subscription_invoice("race", {"email": "operator@example.test"})
            self.assertEqual(raised.exception.status_code, 409)
            self.assertTrue(db.subscription_invoices.documents[0]["financial_activity"])
            self.assertEqual(db.audit_log.documents, [])

            with patch.object(_deps, "db", db), self.assertRaises(HTTPException) as registered:
                await superadmin.delete_subscription_invoice("race", {})
            self.assertIn("betaalpoging", registered.exception.detail)

            await delete({"id": "race"})
            with self.assertRaisesRegex(ValueError, "verwijderd"):
                await register_invoice_financial_activity(db, ["race"])
            self.assertEqual(db.subscription_invoices.documents, [])

        asyncio.run(scenario())

    def test_deleted_invoices_never_reach_payment_providers(self):
        from fastapi import HTTPException
        from routes import _deps, saas_mope, saas_stripe, saas_uni5pay

        invoice = {"id": "deleted", "company_id": "company-a", "status": "open", "amount": 100, "currency": "SRD"}
        cases = [
            (saas_mope, "_resolve_invoice", invoice, "_active_config", "_request_api",
             saas_mope.MopeCreateIn(invoice_id="deleted")),
            (saas_uni5pay, "_resolve_invoices", [invoice], "_active_config", "_provider_post",
             saas_uni5pay.Uni5PayCreateIn(invoice_id="deleted", method="link")),
            (saas_stripe, "_resolve_invoices", [invoice], "_active_cfg", None,
             saas_stripe.CreateIntentIn(invoice_id="deleted", method="ideal")),
        ]
        for module, resolver, resolved, config, provider, body in cases:
            with self.subTest(provider=module.__name__):
                async def scenario():
                    external = AsyncMock()
                    target = module if provider else saas_stripe.stripe.PaymentIntent
                    with patch.object(_deps, "db", _Database()), patch.object(_deps, "new_id", return_value="tx-1"), patch.object(
                        module, resolver, AsyncMock(return_value=resolved),
                    ), patch.object(
                        module, config, AsyncMock(return_value={"enabled": True}),
                    ), patch.object(
                        target, provider or "create", external,
                    ), patch.object(
                        saas_stripe, "_cents_for", AsyncMock(return_value=(10000, 1)),
                    ), patch.dict("os.environ", {"APP_PUBLIC_URL": "https://app.example.test"}):
                        with self.assertRaises(HTTPException) as raised:
                            handler = module.create_intent if module is saas_stripe else module.create_payment
                            await handler(body, {"email": "operator@example.test"})
                        self.assertEqual(raised.exception.status_code, 409)
                        external.assert_not_called()
                asyncio.run(scenario())

    def test_only_superadmin_can_permanently_delete_unlinked_open_and_paid_invoices(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from routes import _deps, superadmin

        for role, status, cascade, shared in [
            (role, status, cascade, shared)
            for role, status in (("admin", "open"), (None, "paid"), ("superadmin", "open"), ("superadmin", "paid"))
            for cascade, shared in ((False, False), (True, False), (True, True))
        ]:
            with self.subTest(role=role, status=status, cascade=cascade, shared=shared):
                db = _Database()
                invoice = {
                    "id": "delete-me", "invoice_number": "INV-DELETE", "company_id": "company-a",
                    "status": status, "amount": 100, "paid_amount": 100 if status == "paid" else 0,
                    "currency": "SRD",
                }
                db.subscription_invoices.documents.append(copy.deepcopy(invoice))
                app = FastAPI()
                app.include_router(superadmin.router, prefix="/api")
                with patch.multiple(
                    _deps, db=db, get_current_user=AsyncMock(return_value={"role": role, "email": "operator@example.test"} if role else None),
                    new_id=lambda: "audit-delete", iso=lambda date: date.isoformat(),
                    now_utc=lambda: datetime(2026, 12, 4, tzinfo=timezone.utc),
                ), TestClient(app) as client:
                    response = client.delete("/api/superadmin/subscription-invoices/delete-me", params={
                        "delete_payments": cascade, "delete_shared_payments": shared,
                    })
                if role != "superadmin":
                    self.assertEqual(response.status_code, 403)
                    self.assertEqual(db.subscription_invoices.documents, [invoice])
                    self.assertEqual(db.audit_log.documents, [])
                else:
                    self.assertEqual(response.status_code, 200, response.text)
                    self.assertTrue(response.json()["ok"])
                    self.assertEqual(response.json()["invoice_id"], "delete-me")
                    self.assertEqual(db.subscription_invoices.documents, [])
                    self.assertEqual(db.audit_log.documents[0]["type"], "subscription_invoice_deleted")
                    self.assertEqual(db.audit_log.documents[0]["invoice_id"], "delete-me")

    def test_deletion_blocks_all_linked_payment_records_plans_and_pending_references(self):
        from fastapi import HTTPException
        from routes import _deps, superadmin

        cases = [
            ("subscription_payments", {"invoice_id": "linked", "amount": 100}),
            ("saas_payment_requests", {"invoice_id": "linked", "status": "pending_approval"}),
            ("saas_payment_plans", {"source_invoice_id": "linked", "status": "completed"}),
            ("saas_stripe_transactions", {"invoice_ids": ["other", "linked"], "status": "paid"}),
            ("saas_uni5pay_transactions", {"invoice_ids": ["linked"], "status": "pending"}),
            ("saas_mope_transactions", {"invoice_id": "linked", "status": "failed"}),
            ("bank_statements", {"invoice_id": "linked"}),
            ("companies", {"pending_invoice_id": "linked"}),
            ("subscription_invoices", {"id": "merged-child", "merged_into_invoice_id": "linked"}),
        ]
        for collection, reference in cases:
            with self.subTest(collection=collection):
                async def scenario():
                    db = _Database()
                    invoice = {"id": "linked", "company_id": "company-a", "status": "paid", "amount": 100, "paid_amount": 100}
                    db.subscription_invoices.documents.append(copy.deepcopy(invoice))
                    getattr(db, collection).documents.append(copy.deepcopy(reference))
                    before = copy.deepcopy(db.collections)
                    with patch.object(_deps, "db", db), self.assertRaises(HTTPException) as raised:
                        await superadmin.delete_subscription_invoice("linked", {"email": "operator@example.test"})
                    self.assertEqual(raised.exception.status_code, 409)
                    self.assertIn("geblokkeerd", raised.exception.detail)
                    self.assertEqual(await db.subscription_invoices.find_one({"id": "linked"}), invoice)
                    self.assertEqual(getattr(db, collection).documents, before[collection].documents)
                    self.assertEqual(db.audit_log.documents, [])
                asyncio.run(scenario())

    def test_missing_or_concurrently_changed_invoice_is_not_reported_as_deleted(self):
        from fastapi import HTTPException
        from routes import _deps, superadmin

        async def scenario():
            db = _Database()
            with patch.object(_deps, "db", db):
                with self.assertRaises(HTTPException) as missing:
                    await superadmin.delete_subscription_invoice("missing", {})
                self.assertEqual(missing.exception.status_code, 404)
                db.subscription_invoices.documents.append({"id": "changed", "status": "open", "amount": 100})
                with patch.object(db.subscription_invoices, "find_one_and_delete", AsyncMock(return_value=None)):
                    with self.assertRaises(HTTPException) as changed:
                        await superadmin.delete_subscription_invoice("changed", {})
                    self.assertEqual(changed.exception.status_code, 409)
                self.assertIsNotNone(await db.subscription_invoices.find_one({"id": "changed"}))
                self.assertEqual(db.audit_log.documents, [])
        asyncio.run(scenario())

    def test_new_month_has_its_own_invoice_and_does_not_reopen_paid_month(self):
        async def scenario():
            db = _Database()
            first = {
                "id": "invoice-stable",
                "company_id": "company-a",
                "company_name": "Company A",
                "amount": 100,
                "currency": "SRD",
                "status": "open",
                "kind": "subscription",
                "period_start": "2026-01-01",
                "period_end": "2026-01-31",
                "due_date": "2026-01-15",
                "created_at": "2026-01-01",
            }
            invoice, created = await append_company_invoice_charge(db, first, "subscription:2026-01-01")
            self.assertTrue(created)
            original_id = invoice["id"]

            paid = await update_invoice_paid_amount(db, original_id, 100)
            self.assertEqual(paid["status"], "paid")
            self.assertEqual(paid["balance_due"], 0)

            second = {
                **first,
                "id": "invoice-duplicate",
                "amount": 75,
                "period_start": "2026-02-01",
                "period_end": "2026-02-28",
                "due_date": "2026-02-15",
                "created_at": "2026-02-01",
            }
            invoice, created = await append_company_invoice_charge(db, second, "subscription:2026-02-01")
            self.assertTrue(created)
            self.assertNotEqual(invoice["id"], original_id)
            self.assertEqual(invoice["amount"], 75)
            self.assertEqual(invoice["paid_amount"], 0)
            self.assertEqual(invoice["balance_due"], 75)
            self.assertEqual(invoice["status"], "open")

            duplicate, created = await append_company_invoice_charge(
                db, {**second, "id": "manual-retry", "period_start": "2026-02-02"}, "manual:2026-02-02",
            )
            self.assertFalse(created)
            self.assertEqual(duplicate["id"], invoice["id"])
            self.assertEqual(duplicate["amount"], 75)
            self.assertEqual(len(db.subscription_invoices.documents), 2)

            paid = await update_invoice_paid_amount(db, invoice["id"], 25)
            self.assertEqual(paid["balance_due"], 50)
            paid = await update_invoice_paid_amount(db, invoice["id"], 50)
            self.assertEqual(paid["status"], "paid")
            self.assertEqual(paid["paid_amount"], 75)
            self.assertEqual(paid["balance_due"], 0)
            january = await db.subscription_invoices.find_one({"id": original_id})
            self.assertEqual(january["status"], "paid")
            self.assertEqual(january["amount"], 100)
            self.assertEqual(january["paid_amount"], 100)
            self.assertEqual(january["period_end"], "2026-01-31")

        asyncio.run(scenario())

    def test_legacy_cumulative_invoice_and_payment_links_are_preserved(self):
        async def scenario():
            db = _Database()
            legacy = {
                "id": "historical", "company_id": "company-b", "master_invoice": True,
                "amount": 7720.97, "paid_amount": 2903.23, "balance_due": 4817.74,
                "currency": "SRD", "status": "open", "created_at": "2026-12-02",
                "charge_keys": ["legacy:old", "plan-change:pro:2026-12-02"],
                "charge_history": [
                    {"kind": "subscription", "amount": 2903.23, "period_start": "2026-12-02", "period_end": "2026-12-31"},
                    {"kind": "plan_change", "amount": 4817.74, "period_start": "2026-12-02", "period_end": "2026-12-31"},
                ],
            }
            db.subscription_invoices.documents.append(copy.deepcopy(legacy))
            db.subscription_payments.documents.append({"invoice_id": "historical", "amount": 2903.23})
            payments_before = copy.deepcopy(db.subscription_payments.documents)
            january = {
                "id": "january", "company_id": "company-b", "amount": 3000,
                "kind": "subscription", "currency": "SRD", "status": "open",
                "period_start": "2027-01-01", "period_end": "2027-01-31", "created_at": "2027-01-28",
            }
            new, created = await append_company_invoice_charge(db, january, "subscription:2027-01-01")
            self.assertTrue(created)
            self.assertEqual(new["id"], "january")
            self.assertEqual(new["amount"], 3000)
            self.assertEqual(await db.subscription_invoices.find_one({"id": "historical"}), legacy)
            self.assertEqual(db.subscription_payments.documents, payments_before)
            oldest = await find_open_company_invoice(db, "company-b")
            self.assertEqual(oldest["id"], "historical")

            repeated, created = await append_company_invoice_charge(
                db, {**january, "id": "december-again", "period_start": "2026-12-01", "period_end": "2026-12-31"},
                "subscription:2026-12-01",
            )
            self.assertFalse(created)
            self.assertEqual(repeated, legacy)
            self.assertEqual(await db.subscription_invoices.find_one({"id": "historical"}), legacy)
            with self.assertRaisesRegex(ValueError, "historische factuur"):
                await remove_unpaid_invoice_charge(db, "historical", "plan-change:pro:2026-12-02")
            self.assertEqual(await db.subscription_invoices.find_one({"id": "historical"}), legacy)

        asyncio.run(scenario())

    def test_period_lookup_checks_all_invoices_without_merging_or_changing_them(self):
        async def scenario():
            db = _Database()
            december = {
                "id": "december", "company_id": "company-b", "kind": "subscription", "status": "paid",
                "period_start": "2026-12-01", "period_end": "2026-12-31", "created_at": "2026-12-01",
            }
            january = {
                **december, "id": "january", "period_start": "2027-01-01", "period_end": "2027-01-31",
                "created_at": "2027-01-01",
            }
            db.subscription_invoices.documents.extend([december, january])
            before = copy.deepcopy(db.subscription_invoices.documents)
            found = await find_company_invoice_for_period(
                db, "company-b", datetime(2026, 12, 1, tzinfo=timezone.utc),
                datetime(2026, 12, 31, tzinfo=timezone.utc), fully=True,
            )
            self.assertEqual(found["id"], "december")
            self.assertIsNone(await find_open_company_invoice(db, "company-b"))
            self.assertEqual(db.subscription_invoices.documents, before)

        asyncio.run(scenario())

    def test_plan_changes_stay_separate_and_cancel_without_erasing_the_invoice(self):
        async def scenario():
            db = _Database()
            charge = {
                "id": "monthly", "company_id": "company-a", "kind": "subscription", "amount": 100,
                "status": "open", "currency": "SRD", "period_start": "2026-12-01", "period_end": "2026-12-31",
            }
            monthly, _ = await append_company_invoice_charge(db, charge, "subscription:2026-12-01")
            key = "plan-change:pro:2026-12-04"
            change, _ = await append_company_invoice_charge(db, {**charge, "id": "change", "kind": "plan_change"}, key)
            self.assertNotEqual(monthly["id"], change["id"])
            cancelled = await remove_unpaid_invoice_charge(db, change["id"], key)
            self.assertEqual(cancelled["status"], "cancelled")
            self.assertEqual(cancelled["amount"], 100)
            self.assertEqual(cancelled["charge_history"], change["charge_history"])
            retried, created = await append_company_invoice_charge(db, {**charge, "id": "retry", "kind": "plan_change"}, key)
            self.assertTrue(created)
            await update_invoice_paid_amount(db, retried["id"], 25)
            with self.assertRaisesRegex(ValueError, "al op is betaald"):
                await remove_unpaid_invoice_charge(db, retried["id"], key)
            self.assertEqual(await db.subscription_invoices.find_one({"id": "monthly"}), monthly)

        asyncio.run(scenario())

    def test_concurrent_invoice_creation_returns_the_winner_without_an_extra_charge(self):
        async def scenario():
            db = _Database()
            invoice = {
                "id": "request", "company_id": "company-a", "amount": 100, "kind": "subscription",
                "status": "open", "period_start": "2026-12-01", "period_end": "2026-12-31",
            }
            async def concurrent_insert(document):
                db.subscription_invoices.documents.append({**document, "id": "winner"})
                raise DuplicateKeyError("race")
            with patch.object(db.subscription_invoices, "insert_one", side_effect=concurrent_insert):
                result, created = await append_company_invoice_charge(db, invoice, "subscription:2026-12-01")
            self.assertFalse(created)
            self.assertEqual(result["id"], "winner")
            self.assertEqual(len(db.subscription_invoices.documents), 1)
            self.assertEqual(result["amount"], 100)

        asyncio.run(scenario())

    def test_installment_payments_only_update_the_selected_invoice_schedule(self):
        async def scenario():
            db = _Database()
            db.saas_payment_plans.documents.append({
                "id": "plan-b",
                "company_id": "company-b",
                "invoice_id": "historical",
                "total_amount": 100,
                "installments": 2,
                "schedule": [
                    {"seq": 1, "amount": 50, "paid_amount": 50, "status": "paid"},
                    {"seq": 2, "amount": 50, "paid_amount": 0, "status": "open"},
                ],
            })
            other = {
                "id": "plan-c", "invoice_id": "january",
                "schedule": [{"seq": 1, "amount": 100, "paid_amount": 0, "status": "open"}],
            }
            db.saas_payment_plans.documents.append(copy.deepcopy(other))
            await apply_saas_plan_payment(db, "historical", 50, "plan-b", 2)
            plan = db.saas_payment_plans.documents[0]
            self.assertEqual([term["status"] for term in plan["schedule"]], ["paid", "paid"])
            self.assertEqual(db.saas_payment_plans.documents[1], other)

        asyncio.run(scenario())

    def test_auto_billing_creates_separate_months_even_when_the_previous_month_is_unpaid(self):
        from routes import _deps, superadmin

        async def scenario():
            db = _Database()
            db.companies.documents.append({
                "id": "company-a", "name": "Company A", "plan": "starter",
                "billing_status": "active", "subscription_renews_at": "2026-12-28",
                "owner_email": "owner@example.test",
            })
            historical = {
                "id": "historical", "company_id": "company-a", "master_invoice": True,
                "kind": "subscription", "amount": 100, "paid_amount": 100, "status": "paid",
                "period_start": "2026-11-01", "period_end": "2026-11-30",
            }
            db.subscription_invoices.documents.append(copy.deepcopy(historical))
            clock = [datetime(2026, 12, 28, 12, tzinfo=timezone.utc)]
            identifiers = iter(["december", "january"])
            hook = AsyncMock(return_value="disabled")
            sms = AsyncMock()
            with patch.multiple(
                _deps, create=True, db=db, now_utc=lambda: clock[0],
                send_platform_sms=sms,
                get_plan=AsyncMock(return_value={"interval": "month"}),
                billing_summary=AsyncMock(return_value={"monthly_amount": 100, "currency": "SRD"}),
                fixed_monthly_billing_period=fixed_monthly_billing_period,
                fixed_monthly_invoice_date=fixed_monthly_invoice_date,
                saas_invoice_cycle_fields=saas_invoice_cycle_fields,
                saas_due_date=saas_invoice_due_date, iso=lambda date: date.isoformat(),
                new_id=lambda: next(identifiers),
            ), patch.dict(sys.modules, {"routes.saas_stripe": SimpleNamespace(on_new_saas_invoice=hook)}):
                first = await superadmin.saas_auto_invoice_tick()
                self.assertEqual([row["invoice_id"] for row in first], ["december"])
                self.assertEqual(await superadmin.saas_auto_invoice_tick(), [])
                clock[0] = datetime(2027, 1, 28, 12, tzinfo=timezone.utc)
                db.companies.documents[0].update({
                    "billing_status": "expired",
                    "subscription_started_at": "2026-10-01",
                })
                second = await superadmin.saas_auto_invoice_tick()
                self.assertEqual([row["invoice_id"] for row in second], ["january"])
                self.assertEqual(await superadmin.saas_auto_invoice_tick(), [])
            self.assertEqual(sms.await_count, 2)
            self.assertEqual(
                [call.kwargs["invoice"]["id"] for call in sms.await_args_list],
                ["december", "january"],
            )
            self.assertEqual(len(db.subscription_invoices.documents), 3)
            self.assertEqual(db.subscription_invoices.documents[0], historical)
            december = await db.subscription_invoices.find_one({"id": "december"})
            january = await db.subscription_invoices.find_one({"id": "january"})
            self.assertEqual(december["amount"], 100)
            self.assertEqual(january["amount"], 100)
            self.assertEqual(december["period_start"][:10], "2026-12-01")
            self.assertEqual(january["period_start"][:10], "2027-01-01")
            self.assertEqual(december["due_date"], "2027-01-10")
            self.assertEqual(january["due_date"], "2027-02-10")
            self.assertEqual(hook.await_count, 2)

        asyncio.run(scenario())

    def test_payment_plan_can_target_one_month_without_merging_another_month(self):
        from routes import _deps, superadmin

        async def scenario():
            db = _Database()
            db.companies.documents.append({"id": "company-a", "name": "Company A"})
            invoices = [
                {"id": "december", "company_id": "company-a", "amount": 100, "balance_due": 100, "status": "open", "currency": "SRD"},
                {"id": "january", "company_id": "company-a", "amount": 150, "balance_due": 150, "status": "open", "currency": "SRD"},
            ]
            db.subscription_invoices.documents.extend(copy.deepcopy(invoices))
            db.saas_payment_plans.documents.append({
                "id": "existing", "invoice_id": "december",
                "schedule": [{"seq": 1, "amount": 100, "status": "open"}],
            })
            with patch.multiple(
                _deps, db=db, now_utc=lambda: datetime(2027, 1, 28, tzinfo=timezone.utc),
                iso=lambda date: date.isoformat(), new_id=lambda: "january-plan",
            ):
                result = await superadmin.create_saas_payment_plan(
                    superadmin.SaasPlanIn(company_id="company-a", invoice_id="january", total_amount=150, installments=3),
                    {"email": "operator@example.test"},
                )
            self.assertEqual(result["plan"]["invoice_id"], "january")
            self.assertEqual(sum(term["amount"] for term in result["invoices"]), 150)
            self.assertEqual(db.subscription_invoices.documents, [
                invoices[0], {**invoices[1], "financial_activity": True},
            ])
            self.assertEqual(db.saas_payment_plans.documents[0]["invoice_id"], "december")

        asyncio.run(scenario())

    def test_paying_an_old_month_cannot_revert_the_current_plan_renewal_or_pending_change(self):
        async def scenario():
            db = _Database()
            company = {
                "id": "company-a", "plan": "professional", "billing_status": "active",
                "subscription_started_at": "2026-01-01", "subscription_renews_at": "2027-02-28",
                "pending_plan": "enterprise", "pending_invoice_id": "pending", "pending_charge_key": "change",
            }
            db.companies.documents.append(copy.deepcopy(company))
            invoice = {
                "id": "old", "company_id": "company-a", "plan": "starter", "status": "paid",
                "period_end": "2026-11-30", "next_invoice_at": "2026-12-28",
            }
            await activate_company_after_saas_payment(
                db, "company-a", datetime(2026, 12, 4, tzinfo=timezone.utc),
                AsyncMock(return_value={"interval": "month"}), invoice=invoice, plan_in_payment="starter",
            )
            updated = db.companies.documents[0]
            for key in ("plan", "subscription_renews_at", "pending_plan", "pending_invoice_id", "pending_charge_key"):
                self.assertEqual(updated[key], company[key])

        asyncio.run(scenario())

    def test_only_the_linked_paid_invoice_applies_a_pending_plan(self):
        async def scenario():
            db = _Database()
            db.companies.documents.append({
                "id": "company-a", "plan": "starter", "pending_plan": "professional",
                "pending_invoice_id": "change", "subscription_renews_at": "2027-01-28",
            })
            invoice = {
                "id": "different", "status": "paid", "plan": "professional", "period_end": "2026-12-31",
            }
            get_plan = AsyncMock(return_value={"interval": "month"})
            now = datetime(2026, 12, 4, tzinfo=timezone.utc)
            await activate_company_after_saas_payment(
                db, "company-a", now, get_plan, invoice=invoice, plan_in_payment="professional",
            )
            self.assertEqual(db.companies.documents[0]["plan"], "starter")
            self.assertEqual(db.companies.documents[0]["pending_invoice_id"], "change")
            await activate_company_after_saas_payment(
                db, "company-a", now, get_plan, invoice={**invoice, "id": "change"}, plan_in_payment="professional",
            )
            self.assertEqual(db.companies.documents[0]["plan"], "professional")
            self.assertIsNone(db.companies.documents[0]["pending_invoice_id"])

        asyncio.run(scenario())

    def test_another_overdue_invoice_prevents_reactivation_until_it_is_settled(self):
        async def scenario():
            db = _Database()
            db.companies.documents.append({
                "id": "company-a", "plan": "starter", "billing_status": "expired",
                "expired_at": "2026-12-11", "subscription_renews_at": "2027-01-28",
            })
            db.subscription_invoices.documents.append({
                "id": "unpaid", "company_id": "company-a", "amount": 100, "balance_due": 100,
                "status": "open", "due_date": "2026-12-10",
            })
            invoice = {"id": "old", "status": "paid", "period_end": "2026-11-30"}
            get_plan = AsyncMock(return_value={"interval": "month"})
            now = datetime(2026, 12, 20, tzinfo=timezone.utc)
            await activate_company_after_saas_payment(db, "company-a", now, get_plan, invoice=invoice)
            self.assertEqual(db.companies.documents[0]["billing_status"], "expired")
            self.assertEqual(db.companies.documents[0]["expired_at"], "2026-12-11")
            await update_invoice_paid_amount(db, "unpaid", 100)
            await activate_company_after_saas_payment(db, "company-a", now, get_plan, invoice=invoice)
            self.assertEqual(db.companies.documents[0]["billing_status"], "active")
            self.assertNotIn("expired_at", db.companies.documents[0])

        asyncio.run(scenario())
