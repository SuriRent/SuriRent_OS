import asyncio
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from routes import _deps
from settings_service import merge_section, reveal_section

_deps.require_role = lambda role: lambda: None
_deps.get_current_user = lambda: None

from routes import saas_uni5pay
from routes.saas_uni5pay import _merchant_order_no, _payment_amount, _verify_amount


@pytest.mark.parametrize("enabled", [True, False])
def test_public_config_never_offers_qr_but_keeps_enabled_link(monkeypatch, enabled):
    monkeypatch.setattr(saas_uni5pay, "_active_config", AsyncMock(return_value={
        "enabled": enabled, "mode": "test",
    }))
    config = asyncio.run(saas_uni5pay.public_config())
    assert config["methods"] == (["link"] if enabled else [])


def test_new_qr_payment_is_rejected_without_loading_invoices_or_contacting_uni5pay(monkeypatch):
    invoices = AsyncMock()
    provider = AsyncMock()
    monkeypatch.setattr(saas_uni5pay, "_resolve_invoices", invoices)
    monkeypatch.setattr(saas_uni5pay, "_provider_post", provider)
    with pytest.raises(HTTPException, match="QR is uitgeschakeld") as raised:
        asyncio.run(saas_uni5pay.create_payment(
            saas_uni5pay.Uni5PayCreateIn(invoice_id="invoice-a", method="qr"), {"id": "admin-a"},
        ))
    assert raised.value.status_code == 400
    invoices.assert_not_awaited()
    provider.assert_not_awaited()


def test_payment_amount_sums_srd_balances_without_float_rounding():
    amount = _payment_amount([
        {"id": "inv-1", "currency": "SRD", "amount": 12.5, "paid_amount": 2.5},
        {"id": "inv-2", "currency": "SRD", "balance_due": "0.10"},
    ])

    assert str(amount) == "10.10"


def test_payment_amount_rejects_non_srd_and_fractional_cents():
    with pytest.raises(HTTPException, match="alleen facturen in SRD"):
        _payment_amount([{"currency": "USD", "balance_due": "10.00"}])
    with pytest.raises(HTTPException, match="maximaal twee decimalen"):
        _payment_amount([{"currency": "SRD", "balance_due": "10.001"}])


def test_payment_verification_requires_matching_amount_currency_and_reference():
    tx = {"original_amount": "10.00", "ext_order_no": "WEB-123"}
    assert _verify_amount({
        "amount": "10.00", "currency": "968", "extOrderNo": "WEB-123",
    }, tx, "extOrderNo")
    assert not _verify_amount({
        "amount": "9.99", "currency": "968", "extOrderNo": "WEB-123",
    }, tx, "extOrderNo")
    assert not _verify_amount({
        "amount": "10.00", "currency": "840", "extOrderNo": "WEB-123",
    }, tx, "extOrderNo")
    assert not _verify_amount({
        "amount": "10.00", "currency": "968", "extOrderNo": "WEB-other",
    }, tx, "extOrderNo")


def test_merchant_order_number_is_numeric_and_within_documented_limit():
    order_no = _merchant_order_no()

    assert order_no.isdigit()
    assert len(order_no) <= 20


def test_registration_callback_returns_to_registration_without_trusting_provider_status(monkeypatch):
    monkeypatch.setenv("APP_PUBLIC_URL", "https://app.example.test")
    success, failure, notify = saas_uni5pay._callback_urls(
        "tx-123", "/saas/registration-payment/inv-123"
    )
    assert success == "https://app.example.test/saas/registration-payment/inv-123?provider=uni5pay&transaction_id=tx-123&provider_return=success"
    assert failure == "https://app.example.test/saas/registration-payment/inv-123?provider=uni5pay&transaction_id=tx-123&provider_return=failure"
    assert notify == "https://app.example.test/api/saas-uni5pay/notify"


@pytest.mark.parametrize("value", [
    "//evil.example/saas/registration-payment/inv-123",
    "/saas/registration-payment/inv-123?redirect=https://evil.example",
    "/saas/registration-payment/../admin",
])
def test_registration_return_path_rejects_external_or_invalid_paths(value):
    assert saas_uni5pay._safe_return_path(value) == "/admin/mijn_abonnement"


def test_provider_http_error_includes_safe_provider_reason(monkeypatch):
    class Response:
        status_code = 400
        is_success = False

        def json(self):
            return {"rspMsg": "Invalid terminal"}

    class Client:
        def __init__(self, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def post(self, *args, **kwargs):
            return Response()

    monkeypatch.setattr(saas_uni5pay.httpx, "AsyncClient", Client)

    with pytest.raises(HTTPException, match="HTTP 400: Invalid terminal"):
        asyncio.run(saas_uni5pay._provider_post("qrcode_online", "test-key", {}))


def test_saas_uni5pay_api_keys_are_encrypted_at_rest():
    stored = merge_section("saas_uni5pay", {}, {
        "mode": "test", "enabled": True,
        "test_api_key": "test-key-value", "live_api_key": None,
    })

    assert stored["test_api_key"] != "test-key-value"
    assert reveal_section("saas_uni5pay", stored)["test_api_key"] == "test-key-value"


@pytest.mark.parametrize("method,provider_status,include_details", [
    ("link", "PAID", True),
    ("qr", "PAID", True),
    ("link", "PENDING", True),
    ("qr", "PENDING", True),
    ("qr", "PENDING", False),
])
def test_verified_payment_status_handles_paid_and_pending_responses(
    monkeypatch, method, provider_status, include_details
):
    tx = {
        "method": method,
        "mode": "test",
        "mcht_order_no": "1234567890123456789",
        "payment_link_id": "payment-link-id",
        "ext_order_no": "WEB-123",
        "original_amount": "10.00",
    }
    verified = {
        "id": "payment-link-id",
        "extOrderNo": "WEB-123",
        "amount": "10.00",
        "currency": "968",
        "status": provider_status,
    }
    if not include_details:
        verified = {"rspCode": "00", "rspMsg": "SUCCESS", "status": provider_status}
    marked = []

    async def config():
        return {"test_api_key": "test-api-key"}

    async def provider_post(path, api_key, payload):
        assert api_key == "test-api-key"
        assert path == ("transaction_verify_link" if method == "link" else "transaction_verify")
        assert payload == (
            {"id": "payment-link-id"} if method == "link"
            else {"extOrderNo": "WEB-123", "amount": "10.00", "currency": "968"}
        )
        return verified

    async def mark_paid(order_no, provider):
        marked.append((order_no, provider))

    monkeypatch.setattr(saas_uni5pay, "_config", config)
    monkeypatch.setattr(saas_uni5pay, "_provider_post", provider_post)
    monkeypatch.setattr(saas_uni5pay, "_mark_paid", mark_paid)

    assert asyncio.run(saas_uni5pay._verify_and_mark_paid(tx)) == provider_status.lower()
    assert marked == ([(tx["mcht_order_no"], "uni5pay")] if provider_status == "PAID" else [])


@pytest.mark.parametrize("provider_status,details", [
    ("PAID", {"extOrderNo": "WEB-123", "amount": "9.99", "currency": "968"}),
    ("PAID", {}),
    ("PENDING", {"extOrderNo": "WEB-123"}),
    ("PENDING", {"extOrderNo": "WEB-123", "amount": "9.99", "currency": "968"}),
])
def test_status_rejects_incomplete_or_mismatched_transaction_details(monkeypatch, provider_status, details):
    tx = {
        "method": "qr",
        "mode": "test",
        "mcht_order_no": "1234567890123456789",
        "ext_order_no": "WEB-123",
        "original_amount": "10.00",
    }

    async def config():
        return {"test_api_key": "test-api-key"}

    async def provider_post(path, api_key, payload):
        return {"rspCode": "00", "status": provider_status, **details}

    async def mark_paid(*args, **kwargs):
        pytest.fail("Incomplete or mismatched transaction details must never be recorded as paid.")

    monkeypatch.setattr(saas_uni5pay, "_config", config)
    monkeypatch.setattr(saas_uni5pay, "_provider_post", provider_post)
    monkeypatch.setattr(saas_uni5pay, "_mark_paid", mark_paid)

    with pytest.raises(HTTPException, match="transactiegegevens") as exc:
        asyncio.run(saas_uni5pay._verify_and_mark_paid(tx))
    if provider_status == "PAID" and not details:
        assert "Betaal niet opnieuw" in exc.value.detail
