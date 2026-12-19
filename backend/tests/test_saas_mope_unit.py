import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from routes import _deps

_deps.require_role = lambda role: lambda: None
_deps.get_current_user = lambda: None
_deps.get_kiosk_session = lambda: None
_deps.get_tenant_session = lambda: None

from routes import saas_mope
from routes import saas_stripe
from settings_service import merge_section, reveal_section


PAYMENT_ID = "c43f24a3-df4f-43b7-9045-b454529369dc"
TX = {"id": "tx-1", "payment_request_id": PAYMENT_ID, "amount_cents": 1000,
      "original_currency": "SRD", "invoice_id": "inv-1", "invoice_ids": ["inv-1"], "company_id": "company-1"}


@pytest.mark.parametrize("provider", ["stripe", "uni5pay", "mope"])
def test_status_does_not_report_success_when_transaction_was_deleted_during_verification(monkeypatch, provider):
    from routes import saas_uni5pay

    module = {"stripe": saas_stripe, "uni5pay": saas_uni5pay, "mope": saas_mope}[provider]
    transactions = SimpleNamespace(
        find_one=AsyncMock(side_effect=[{**TX, "status": "pending"}, None]),
        update_one=AsyncMock(),
    )
    db = SimpleNamespace()
    setattr(db, f"saas_{provider}_transactions", transactions)
    monkeypatch.setattr(_deps, "db", db)
    if provider == "stripe":
        monkeypatch.setattr(saas_stripe, "_stripe_doc", AsyncMock(return_value={}))
        monkeypatch.setattr(saas_stripe, "_keys_for", lambda *args: {"secret_key": "fake"})
        monkeypatch.setattr(saas_stripe.stripe.PaymentIntent, "retrieve", lambda *args, **kwargs: SimpleNamespace(status="succeeded"))
        monkeypatch.setattr(saas_stripe, "_mark_paid", AsyncMock())
        handler = saas_stripe.intent_status("removed")
    else:
        monkeypatch.setattr(module, "_verify_and_mark_paid" if provider == "uni5pay" else "_verify", AsyncMock(return_value="paid"))
        handler = module.payment_status("removed", {"role": "superadmin"})
    with pytest.raises(HTTPException) as raised:
        asyncio.run(handler)
    assert raised.value.status_code == 404


def test_saas_mope_token_is_encrypted():
    stored = merge_section("saas_mope", {}, {"api_token": "live-secret", "enabled": True})
    assert stored["api_token"] != "live-secret"
    assert reveal_section("saas_mope", stored)["api_token"] == "live-secret"


def test_create_payment_uses_invoice_balance_and_registration_return(monkeypatch):
    stored = []
    sent = []

    class Transactions:
        async def insert_one(self, tx):
            stored.append(tx)

    class Invoices:
        protected = False
        operation_id = None

        async def update_one(self, query, update):
            assert query["id"] == "inv-1"
            if "financial_activity" in update.get("$set", {}):
                self.protected = update["$set"]["financial_activity"]
            if "financial_operation_id" in update.get("$set", {}):
                self.operation_id = update["$set"]["financial_operation_id"]
            if "financial_operation_id" in update.get("$unset", {}):
                self.operation_id = None
            return SimpleNamespace(matched_count=1)

    invoices = Invoices()

    async def resolve(invoice_id, user):
        assert invoice_id == "inv-1"
        return {"id": invoice_id, "company_id": "company-1", "amount": 12, "paid_amount": 2, "currency": "SRD", "status": "open"}

    async def config():
        return {"enabled": True, "api_token": "live-token"}

    async def request(method, path, token, payload):
        assert invoices.protected, "Invoice must be protected before contacting the payment provider"
        assert invoices.operation_id, "Deletion must be locked until the transaction is recorded"
        sent.append((method, path, token, payload))
        return SimpleNamespace(is_success=True, json=lambda: {"id": PAYMENT_ID, "url": f"https://mope.sr/p/{PAYMENT_ID}"})

    monkeypatch.setattr(_deps, "db", SimpleNamespace(saas_mope_transactions=Transactions(), subscription_invoices=invoices), raising=False)
    monkeypatch.setattr(_deps, "new_id", lambda: "tx-1", raising=False)
    monkeypatch.setattr(_deps, "now_utc", lambda: datetime.now(timezone.utc), raising=False)
    monkeypatch.setattr(_deps, "iso", lambda value: value.isoformat(), raising=False)
    monkeypatch.setattr(saas_mope, "_resolve_invoice", resolve)
    monkeypatch.setattr(saas_mope, "_active_config", config)
    monkeypatch.setattr(saas_mope, "_request_api", request)
    monkeypatch.setenv("APP_PUBLIC_URL", "https://app.example.test")
    result = asyncio.run(saas_mope.create_payment(saas_mope.MopeCreateIn(invoice_id="inv-1"), {"email": "test@example.test"}))
    payload = sent[0][3]
    assert payload["amount"] == 1000 and payload["currency"] == "SRD"
    assert payload["redirect_url"] == "https://app.example.test/saas/registration-payment/inv-1?provider=mope&transaction_id=tx-1"
    assert payload["order_id"] == "tx-1"
    assert stored[0]["company_id"] == "company-1"
    assert stored[0]["invoice_amounts"] == {"inv-1": 10.0}
    assert result["payment_url"] == f"https://mope.sr/p/{PAYMENT_ID}"
    assert invoices.operation_id is None


def test_test_token_cannot_enable_real_payments(monkeypatch):
    async def config():
        return {"enabled": True, "api_token": "test_example"}

    monkeypatch.setattr(saas_mope, "_config", config)
    assert asyncio.run(saas_mope._active_config())["enabled"] is False


def test_payment_url_rejects_external_and_embedded_credentials():
    assert saas_mope._payment_url("https://mope.sr/p/test") == "https://mope.sr/p/test"
    for url in ("https://mope.sr.evil.test/p", "http://mope.sr/p", "https://user@mope.sr/p"):
        with pytest.raises(HTTPException):
            saas_mope._payment_url(url)


@pytest.mark.parametrize("changed", [
    {"amount": 999}, {"currency": {"code": "USD"}}, {"id": "other"}, {"status": "unknown"},
])
def test_verification_rejects_mismatched_provider_data(monkeypatch, changed):
    async def config():
        return {"api_token": "live-token"}

    async def request(*args):
        data = {"id": PAYMENT_ID, "amount": 1000, "currency": {"code": "SRD"}, "status": "paid", **changed}
        return SimpleNamespace(is_success=True, json=lambda: data)

    async def mark(*args, **kwargs):
        pytest.fail("A mismatched payment must not be booked")

    monkeypatch.setattr(saas_mope, "_config", config)
    monkeypatch.setattr(saas_mope, "_request_api", request)
    monkeypatch.setattr(saas_mope, "_mark_paid", mark)
    with pytest.raises(HTTPException, match="transactiegegevens"):
        asyncio.run(saas_mope._verify(TX))


def test_paid_status_requires_live_token_and_verified_provider(monkeypatch):
    called = []

    async def config():
        return {"api_token": "live-token"}

    async def request(method, path, token):
        assert method == "GET" and PAYMENT_ID in path and token == "live-token"
        return SimpleNamespace(is_success=True, json=lambda: {
            "id": PAYMENT_ID, "amount": 1000, "currency": {"code": "SRD"}, "status": "paid",
        })

    async def mark(payment_id, provider):
        called.append((payment_id, provider))

    monkeypatch.setattr(saas_mope, "_config", config)
    monkeypatch.setattr(saas_mope, "_request_api", request)
    monkeypatch.setattr(saas_mope, "_mark_paid", mark)
    assert asyncio.run(saas_mope._verify(TX)) == "paid"
    assert called == [(PAYMENT_ID, "mope")]

    async def test_config():
        return {"api_token": "test_example"}

    monkeypatch.setattr(saas_mope, "_config", test_config)
    with pytest.raises(HTTPException, match="live Mopé-token"):
        asyncio.run(saas_mope._verify(TX))
    assert len(called) == 1


@pytest.mark.parametrize("days,expected", [(1, "pending"), (-1, "expired")])
def test_pending_and_expired_status(monkeypatch, days, expected):
    async def config():
        return {"api_token": "live-token"}

    async def request(*args):
        return SimpleNamespace(is_success=True, json=lambda: {
            "id": PAYMENT_ID, "amount": 1000, "currency": {"code": "SRD"}, "status": "open",
            "expires_at": (datetime.now(timezone.utc) + timedelta(days=days)).isoformat(),
        })

    monkeypatch.setattr(saas_mope, "_config", config)
    monkeypatch.setattr(saas_mope, "_request_api", request)
    assert asyncio.run(saas_mope._verify(TX)) == expected


def test_status_checks_ownership_before_provider_verification(monkeypatch):
    class Transactions:
        async def find_one(self, *args):
            return TX

    monkeypatch.setattr(_deps, "db", SimpleNamespace(saas_mope_transactions=Transactions()), raising=False)
    monkeypatch.setattr(_deps, "company_id_of", lambda user: user["company_id"], raising=False)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(saas_mope.payment_status("tx-1", {"company_id": "other", "role": "admin"}))
    assert exc.value.status_code == 404


def test_paid_transaction_requires_paid_invoice(monkeypatch):
    class Transactions:
        async def find_one(self, *args):
            return {**TX, "status": "paid"}

    class Invoices:
        async def find_one(self, *args):
            return {"status": "open"}

    monkeypatch.setattr(_deps, "db", SimpleNamespace(saas_mope_transactions=Transactions(), subscription_invoices=Invoices()), raising=False)
    monkeypatch.setattr(_deps, "company_id_of", lambda user: user["company_id"], raising=False)
    with pytest.raises(HTTPException, match="factuur is nog niet verwerkt"):
        asyncio.run(saas_mope.payment_status("tx-1", {"company_id": "company-1", "role": "admin"}))


def test_paid_transaction_requires_activated_company(monkeypatch):
    class Transactions:
        async def find_one(self, *args):
            return {**TX, "status": "paid"}

    class Invoices:
        async def find_one(self, *args):
            return {"status": "paid"}

    class Companies:
        async def find_one(self, *args):
            return {"billing_status": "pending_payment"}

    monkeypatch.setattr(_deps, "db", SimpleNamespace(
        saas_mope_transactions=Transactions(), subscription_invoices=Invoices(), companies=Companies(),
    ), raising=False)
    monkeypatch.setattr(_deps, "company_id_of", lambda user: user["company_id"], raising=False)
    with pytest.raises(HTTPException, match="nog niet geactiveerd"):
        asyncio.run(saas_mope.payment_status("tx-1", {"company_id": "company-1", "role": "admin"}))


def test_webhook_verifies_provider_instead_of_trusting_payload(monkeypatch):
    verified = []

    class Transactions:
        async def find_one(self, query, *args):
            assert query == {"payment_request_id": PAYMENT_ID}
            return {**TX, "status": "pending"}

    class Request:
        async def json(self):
            return {"id": PAYMENT_ID, "status": "paid"}

    async def verify(tx):
        verified.append(tx)
        return "pending"

    monkeypatch.setattr(_deps, "db", SimpleNamespace(saas_mope_transactions=Transactions()), raising=False)
    monkeypatch.setattr(saas_mope, "_verify", verify)
    asyncio.run(saas_mope.notify(Request()))
    assert len(verified) == 1


@pytest.mark.parametrize("provider,transaction_field,reference_field,original_amount,message_amount,method", [
    ("mope", "payment_request_id", "mope_payment_request_id", 10.0, "10.00", "mope"),
    ("uni5pay", "mcht_order_no", "uni5pay_order_no", "5000.00", "5,000.00", "uni5pay"),
    ("stripe", "payment_intent_id", "stripe_payment_intent_id", 10.0, "10.00", "creditcard"),
])
def test_verified_payment_is_recorded_notified_and_activates_once(
    monkeypatch, provider, transaction_field, reference_field, original_amount, message_amount, method,
):
    records, activated, notifications, emails, sms = [], [], [], [], []
    transaction_id = PAYMENT_ID if provider == "mope" else "1234567890123456789"
    tx = {**TX, transaction_field: transaction_id, "status": "pending",
          "original_amount": original_amount, "invoice_amounts": {"inv-1": original_amount}}

    class Transactions:
        async def update_one(self, query, update):
            assert query == {transaction_field: transaction_id, "status": {"$ne": "paid"}}
            if tx["status"] == "paid":
                return SimpleNamespace(modified_count=0)
            tx.update(update["$set"])
            return SimpleNamespace(modified_count=1)

        async def find_one(self, query, *args):
            assert query == {transaction_field: transaction_id}
            return tx

    class Invoices:
        operation_id = None

        def find(self, *args):
            return self

        async def to_list(self, *args):
            return [{"id": "inv-1", "currency": "SRD", "plan": "starter"}]

        async def update_one(self, query, update):
            if "financial_operation_id" in update.get("$set", {}):
                self.operation_id = update["$set"]["financial_operation_id"]
            if "financial_operation_id" in update.get("$unset", {}):
                self.operation_id = None
            return SimpleNamespace(matched_count=1)

    class Companies:
        async def find_one(self, *args):
            return {"name": "Example"}

    class Payments:
        async def insert_one(self, record):
            assert db.subscription_invoices.operation_id, "Callback must remain protected until the receipt is recorded"
            records.append(record)

    async def paid(*args):
        return {"status": "paid"}

    async def plan(*args):
        pass

    async def activate(company_id, **kwargs):
        activated.append(company_id)

    async def notify(*args):
        notifications.append(args)

    async def email(*args):
        emails.append(args)

    async def sms_notification(*args, **kwargs):
        sms.append((args, kwargs))

    db = SimpleNamespace(subscription_invoices=Invoices(), companies=Companies(), subscription_payments=Payments())
    setattr(db, f"saas_{provider}_transactions", Transactions())
    monkeypatch.setattr(_deps, "db", db, raising=False)
    monkeypatch.setattr(_deps, "now_utc", lambda: datetime.now(timezone.utc), raising=False)
    monkeypatch.setattr(_deps, "iso", lambda value: value.isoformat(), raising=False)
    monkeypatch.setattr(_deps, "new_id", lambda: "payment-1", raising=False)
    monkeypatch.setattr(_deps, "notify_superadmins", notify, raising=False)
    monkeypatch.setattr(_deps, "notify_superadmin_sms", sms_notification, raising=False)
    monkeypatch.setattr(_deps, "activate_company_after_payment", activate, raising=False)
    monkeypatch.setattr(_deps, "send_saas_payment_email", email, raising=False)
    monkeypatch.setattr(saas_stripe, "update_invoice_paid_amount", paid)
    monkeypatch.setattr(saas_stripe, "apply_saas_plan_payment", plan)
    asyncio.run(saas_stripe._mark_paid(transaction_id, provider=provider))
    asyncio.run(saas_stripe._mark_paid(transaction_id, provider=provider))
    assert len(records) == 1
    assert records[0]["method"] == method
    assert records[0]["amount"] == float(original_amount)
    assert records[0][reference_field] == transaction_id
    assert notifications == [(
        "payments", "SaaS-betaling ontvangen", f"Example: SRD {message_amount}.",
        {"kind": "saas_payment", "url": "/admin/saas_payments"},
    )]
    assert activated == ["company-1"]
    assert sms == [(
        (
            f"subscription-payment:{provider}:{transaction_id}",
            "Abonnementsbetaling ontvangen",
            f"SuriRent: betaling SRD {float(original_amount):.2f} ontvangen van Example.",
        ),
        {
            "template_key": "payment_received_admin",
            "template_values": {
                "bedrag": f"SRD {float(original_amount):.2f}",
                "bedrijf": "Example",
            },
        },
    )]
    assert len(emails) == 1
    assert db.subscription_invoices.operation_id is None
