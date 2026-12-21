import asyncio
from datetime import datetime, timedelta, timezone
from email.utils import format_datetime
from types import SimpleNamespace
from urllib.parse import parse_qs, urlencode, urlsplit
from unittest.mock import AsyncMock

import pytest
import httpx
from fastapi import HTTPException, Response

from routes import _deps
from settings_service import merge_section, reveal_section

_deps.require_role = lambda role: lambda: None
_deps.get_current_user = lambda: None

from routes import saas_uni5pay
from routes.saas_uni5pay import _merchant_order_no, _payment_amount, _verify_amount


def test_retry_after_accepts_future_http_date():
    retry_at = datetime.now(timezone.utc) + timedelta(seconds=120)
    assert 60 < saas_uni5pay._retry_after_seconds(format_datetime(retry_at, usegmt=True)) <= 120


@pytest.mark.parametrize(("config", "expected"), [
    ({"enabled": False, "mode": "test"}, "disabled"),
    ({"enabled": True, "mode": "test"}, "not_configured"),
])
def test_health_does_not_contact_provider_without_active_configuration(monkeypatch, config, expected):
    monkeypatch.setattr(saas_uni5pay, "_config", AsyncMock(return_value=config))
    client = AsyncMock()
    monkeypatch.setattr(saas_uni5pay.httpx, "AsyncClient", client)
    response = Response()
    assert asyncio.run(saas_uni5pay.uni5pay_health(response, {}))["status"] == expected
    assert response.headers["Cache-Control"] == "no-store"
    client.assert_not_called()


@pytest.mark.parametrize(("provider_status", "expected"), [(200, "reachable"), (503, "unavailable")])
def test_health_checks_only_public_site_without_sending_api_key(monkeypatch, provider_status, expected):
    monkeypatch.setattr(saas_uni5pay, "_config", AsyncMock(return_value={
        "enabled": True, "mode": "test", "test_api_key": "test-secret",
    }))
    requests = []
    def handle(request):
        requests.append(request)
        assert request.method == "GET"
        assert str(request.url) == "https://payment.uni5pay.sr/"
        assert "apikey" not in request.headers
        assert not request.content
        return httpx.Response(provider_status)
    client = httpx.AsyncClient
    monkeypatch.setattr(saas_uni5pay.httpx, "AsyncClient",
                        lambda **kwargs: client(transport=httpx.MockTransport(handle), **kwargs))
    assert asyncio.run(saas_uni5pay.uni5pay_health(Response(), {})) == {"status": expected, "mode": "test"}
    assert len(requests) == 1


def test_health_reports_provider_connection_failure(monkeypatch):
    monkeypatch.setattr(saas_uni5pay, "_config", AsyncMock(return_value={
        "enabled": True, "mode": "live", "live_api_key": "test-secret",
    }))
    def handle(request):
        raise httpx.ConnectError("unavailable", request=request)
    client = httpx.AsyncClient
    monkeypatch.setattr(saas_uni5pay.httpx, "AsyncClient",
                        lambda **kwargs: client(transport=httpx.MockTransport(handle), **kwargs))
    assert asyncio.run(saas_uni5pay.uni5pay_health(Response(), {})) == {"status": "unavailable", "mode": "live"}


@pytest.mark.parametrize("enabled", [True, False])
def test_public_config_never_offers_qr_but_keeps_enabled_link(monkeypatch, enabled):
    monkeypatch.setattr(saas_uni5pay, "_active_config", AsyncMock(return_value={
        "enabled": enabled, "mode": "test",
    }))
    config = asyncio.run(saas_uni5pay.public_config())
    assert config["methods"] == (["link"] if enabled else [])
    assert config["hosted_qr_supported"] is True


def test_hosted_qr_preserves_the_native_app_payload_not_the_payment_url():
    content = "000201010212TEST MERCHANT+A&B"
    deep_link = f"uni5pay+://payment?{urlencode({'qrcode': content})}"
    html = f'<a href="{deep_link}">Open app</a><a href="{deep_link}">Open app again</a>'
    assert saas_uni5pay._qr_from_hosted_html(html) == (content, deep_link)


@pytest.mark.parametrize("html", [
    '<a href="https://payment.uni5pay.sr/link">Pay</a>',
    '<a href="uni5pay+://payment?qrcode=https%3A%2F%2Fexample.test">Pay</a>',
    '<a href="uni5pay+://payment?qrcode=000201FIRST">Pay</a>'
    '<a href="uni5pay+://payment?qrcode=000201SECOND">Pay</a>',
])
def test_hosted_qr_rejects_missing_or_ambiguous_app_codes(html):
    with pytest.raises(HTTPException, match="geen eenduidige QR-code"):
        saas_uni5pay._qr_from_hosted_html(html)


@pytest.mark.parametrize("redirect", [False, True])
def test_hosted_qr_reads_only_the_existing_public_payment_page(monkeypatch, redirect):
    requests = []

    def handle(request):
        requests.append(request)
        assert request.method == "GET"
        assert request.url.host == "payment.uni5pay.sr"
        assert "apikey" not in request.headers
        if redirect:
            return httpx.Response(302, headers={"Location": "https://example.test/other"})
        return httpx.Response(200, headers={"Content-Type": "text/html; charset=utf-8"},
                              text='<a href="uni5pay+://payment?qrcode=000201NATIVE">Open app</a>')

    client = httpx.AsyncClient
    monkeypatch.setattr(saas_uni5pay.httpx, "AsyncClient",
                        lambda **kwargs: client(transport=httpx.MockTransport(handle), **kwargs))
    if redirect:
        with pytest.raises(HTTPException, match="kon niet worden gelezen"):
            asyncio.run(saas_uni5pay._hosted_payment_qr("https://payment.uni5pay.sr/link-123"))
    else:
        assert asyncio.run(saas_uni5pay._hosted_payment_qr("https://payment.uni5pay.sr/link-123")) == (
            "000201NATIVE", "uni5pay+://payment?qrcode=000201NATIVE",
        )
    assert len(requests) == 1


def test_hosted_qr_allows_slow_provider_responses_without_changing_connection_timeout(monkeypatch):
    client = httpx.AsyncClient
    settings = {}

    def make_client(**kwargs):
        settings.update(kwargs)
        return client(transport=httpx.MockTransport(lambda request: httpx.Response(
            200, headers={"Content-Type": "text/html"},
            text='<a href="uni5pay+://payment?qrcode=000201NATIVE">Open app</a>',
        )), **kwargs)

    monkeypatch.setattr(saas_uni5pay.httpx, "AsyncClient", make_client)
    asyncio.run(saas_uni5pay._hosted_payment_qr("https://payment.uni5pay.sr/link-123"))
    assert settings["timeout"].read >= 30
    assert settings["timeout"].connect == 5


def test_retry_saas_qr_checks_company_and_reuses_the_existing_link(monkeypatch):
    tx = {"id": "tx-1", "company_id": "company-a", "method": "link", "status": "pending",
          "payment_link": "https://payment.uni5pay.sr/link-123", "qr_image": None}
    collection = SimpleNamespace(find_one=AsyncMock(return_value=tx), update_one=AsyncMock(
        return_value=SimpleNamespace(matched_count=1),
    ))
    monkeypatch.setattr(_deps, "db", SimpleNamespace(saas_uni5pay_transactions=collection))
    monkeypatch.setattr(_deps, "company_id_of", lambda user: user.get("company_id"))
    verify = AsyncMock(return_value="pending")
    hosted = AsyncMock(return_value=("000201NATIVE", "uni5pay+://payment?qrcode=000201NATIVE"))
    create = AsyncMock()
    monkeypatch.setattr(saas_uni5pay, "_verify_and_mark_paid", verify)
    monkeypatch.setattr(saas_uni5pay, "_hosted_payment_qr", hosted)
    monkeypatch.setattr(saas_uni5pay, "_provider_post", create)
    with pytest.raises(HTTPException) as denied:
        asyncio.run(saas_uni5pay.retry_payment_qr("tx-1", {"company_id": "company-b"}))
    assert denied.value.status_code == 404
    verify.assert_not_awaited()
    result = asyncio.run(saas_uni5pay.retry_payment_qr("tx-1", {"company_id": "company-a"}))
    assert result["qr_image"].startswith("data:image/png;base64,")
    hosted.assert_awaited_once_with(tx["payment_link"])
    create.assert_not_awaited()
    collection.update_one.assert_awaited_once()
    assert collection.update_one.await_args.args[0] == {"id": "tx-1", "status": "pending"}


def test_retry_qr_does_not_restore_a_payment_completed_during_the_fetch(monkeypatch):
    tx = {"status": "pending", "payment_link": "https://payment.uni5pay.sr/link-123"}
    collection = SimpleNamespace(update_one=AsyncMock(return_value=SimpleNamespace(matched_count=0)))
    monkeypatch.setattr(saas_uni5pay, "_hosted_payment_qr", AsyncMock(
        return_value=("000201NATIVE", "uni5pay+://payment?qrcode=000201NATIVE"),
    ))
    with pytest.raises(HTTPException) as denied:
        asyncio.run(saas_uni5pay._retry_transaction_qr(tx, collection, {"id": "tx-1"}))
    assert denied.value.status_code == 409


def test_retry_saas_qr_does_not_fetch_a_paid_transaction(monkeypatch):
    tx = {"id": "tx-1", "company_id": "company-a", "method": "link", "status": "pending",
          "payment_link": "https://payment.uni5pay.sr/link-123"}
    collection = SimpleNamespace(find_one=AsyncMock(return_value=tx), update_one=AsyncMock())
    monkeypatch.setattr(_deps, "db", SimpleNamespace(saas_uni5pay_transactions=collection))
    monkeypatch.setattr(_deps, "company_id_of", lambda user: user.get("company_id"))
    monkeypatch.setattr(saas_uni5pay, "_verify_and_mark_paid", AsyncMock(return_value="paid"))
    hosted = AsyncMock()
    monkeypatch.setattr(saas_uni5pay, "_hosted_payment_qr", hosted)
    with pytest.raises(HTTPException) as denied:
        asyncio.run(saas_uni5pay.retry_payment_qr("tx-1", {"company_id": "company-a"}))
    assert denied.value.status_code == 409
    hosted.assert_not_awaited()
    collection.update_one.assert_not_awaited()


@pytest.mark.parametrize("url", [
    "https://example.test/link", "http://payment.uni5pay.sr/link",
    "https://user:password@payment.uni5pay.sr/link", "https://payment.uni5pay.sr:8080/link",
])
def test_hosted_qr_rejects_foreign_or_nonpublic_origins(url):
    with pytest.raises(HTTPException, match="geen geldige betaalpagina"):
        asyncio.run(saas_uni5pay._hosted_payment_qr(url))


@pytest.mark.parametrize("qr_available", [True, False])
def test_hosted_qr_keeps_one_link_transaction_and_retains_it_when_qr_loading_fails(monkeypatch, qr_available):
    monkeypatch.setenv("APP_PUBLIC_URL", "https://app.example.test")
    monkeypatch.setattr(saas_uni5pay, "_active_config", AsyncMock(return_value={
        "enabled": True, "api_key": "test-key", "mode": "test",
    }))
    monkeypatch.setattr(_deps, "new_id", lambda: "tx-hosted")
    monkeypatch.setattr(_deps, "now_utc", lambda: datetime(2026, 12, 4, tzinfo=timezone.utc))
    monkeypatch.setattr(_deps, "iso", lambda value: value.isoformat())
    transactions = SimpleNamespace(insert_one=AsyncMock(), update_one=AsyncMock())
    monkeypatch.setattr(_deps, "db", SimpleNamespace(saas_uni5pay_transactions=transactions))
    monkeypatch.setattr(saas_uni5pay, "_protect_invoices", AsyncMock())
    provider = AsyncMock(return_value={"paymentLink": "https://payment.uni5pay.sr/link-123", "id": "link-123"})
    monkeypatch.setattr(saas_uni5pay, "_provider_post", provider)
    hosted = AsyncMock(return_value=("000201NATIVE", "uni5pay+://payment?qrcode=000201NATIVE"))
    if not qr_available:
        hosted.side_effect = HTTPException(502, "De QR-code kon niet worden gelezen.")
    monkeypatch.setattr(saas_uni5pay, "_hosted_payment_qr", hosted)
    result = asyncio.run(saas_uni5pay._create_invoice_payment(
        saas_uni5pay.Uni5PayCreateIn(invoice_id="inv-123", display_qr=True),
        {"id": "admin-a"}, [{"id": "inv-123", "amount": 10, "currency": "SRD"}],
    ))
    provider.assert_awaited_once()
    assert provider.await_args.args[0] == "qrcode_online"
    stored = transactions.insert_one.await_args.args[0]
    assert stored["method"] == result["method"] == "link"
    assert stored["payment_link_id"] == "link-123"
    assert result["payment_link"] == "https://payment.uni5pay.sr/link-123"
    assert stored["status"] == "pending"
    if qr_available:
        assert result["qr_image"].startswith("data:image/png;base64,")
        assert result["qr_error"] is None
        assert transactions.update_one.await_args.args[1]["$set"]["qr_image"] == result["qr_image"]
    else:
        assert result["qr_image"] is None
        assert result["qr_error"] == "De QR-code kon niet worden gelezen."
        transactions.update_one.assert_not_awaited()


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

@pytest.mark.parametrize("path", ["/kiosk", "/bedrijf/kiosk", "/c/bedrijf/kiosk"])
def test_kiosk_callback_returns_directly_without_browser_session_storage(monkeypatch, path):
    monkeypatch.setenv("APP_PUBLIC_URL", "https://app.example.test")
    success, failure, _ = saas_uni5pay._callback_urls(
        "tx-123", f"{path}?terminal=2&subscription_checkout=inv-123#beheer",
    )
    for url, status in [(success, "success"), (failure, "failure")]:
        parsed = urlsplit(url)
        assert parsed.netloc == "app.example.test"
        assert parsed.path == path
        assert parsed.fragment == "beheer"
        assert parse_qs(parsed.query) == {
            "terminal": ["2"], "subscription_checkout": ["inv-123"],
            "provider": ["uni5pay"], "transaction_id": ["tx-123"],
            "provider_return": [status],
        }


@pytest.mark.parametrize("path", [
    "https://evil.example/kiosk?subscription_checkout=inv-123",
    "//evil.example/kiosk?subscription_checkout=inv-123",
    "/kiosk/huurder?subscription_checkout=inv-123",
    "/c/../kiosk?subscription_checkout=inv-123",
    "/kiosk?subscription_checkout=inv-123&subscription_checkout=inv-other",
])
def test_invalid_kiosk_callback_is_rejected_before_contacting_provider(monkeypatch, path):
    monkeypatch.setattr(saas_uni5pay, "_active_config", AsyncMock(return_value={"enabled": True}))
    monkeypatch.setattr(_deps, "new_id", lambda: "tx-123")
    provider = AsyncMock()
    monkeypatch.setattr(saas_uni5pay, "_provider_post", provider)
    with pytest.raises(HTTPException, match="kiosk-factuur"):
        asyncio.run(saas_uni5pay._create_invoice_payment(
            saas_uni5pay.Uni5PayCreateIn(invoice_id="inv-123", return_to=path),
            {"id": "admin-a"}, [{"id": "inv-123", "amount": 10}],
        ))
    provider.assert_not_awaited()


@pytest.mark.parametrize("ids,requested", [
    (["inv-123"], "inv-other"),
    (["inv-123", "inv-other"], "inv-123"),
])
def test_kiosk_callback_must_match_one_authorized_invoice(monkeypatch, ids, requested):
    monkeypatch.setattr(saas_uni5pay, "_active_config", AsyncMock(return_value={"enabled": True}))
    monkeypatch.setattr(_deps, "new_id", lambda: "tx-123")
    provider = AsyncMock()
    monkeypatch.setattr(saas_uni5pay, "_provider_post", provider)
    with pytest.raises(HTTPException, match="kiosk-factuur"):
        asyncio.run(saas_uni5pay._create_invoice_payment(
            saas_uni5pay.Uni5PayCreateIn(invoice_id="inv-123", return_to=f"/kiosk?subscription_checkout={requested}"),
            {"id": "admin-a"}, [{"id": invoice_id, "amount": 10} for invoice_id in ids],
        ))
    provider.assert_not_awaited()

def test_kiosk_payment_creation_sends_direct_callbacks_to_uni5pay(monkeypatch):
    monkeypatch.setenv("APP_PUBLIC_URL", "https://app.example.test")
    monkeypatch.setattr(saas_uni5pay, "_active_config", AsyncMock(return_value={
        "enabled": True, "api_key": "test-key", "mode": "test",
    }))
    monkeypatch.setattr(_deps, "new_id", lambda: "tx-123")
    monkeypatch.setattr(_deps, "now_utc", lambda: datetime(2026, 12, 4, tzinfo=timezone.utc))
    monkeypatch.setattr(_deps, "iso", lambda value: value.isoformat())
    monkeypatch.setattr(_deps, "db", SimpleNamespace(
        saas_uni5pay_transactions=SimpleNamespace(insert_one=AsyncMock()),
    ))
    monkeypatch.setattr(saas_uni5pay, "_protect_invoices", AsyncMock())
    provider = AsyncMock(return_value={"paymentLink": "https://payment.uni5pay.sr/link-123", "id": "link-123"})
    monkeypatch.setattr(saas_uni5pay, "_provider_post", provider)
    result = asyncio.run(saas_uni5pay._create_invoice_payment(
        saas_uni5pay.Uni5PayCreateIn(invoice_id="inv-123", return_to="/kiosk?subscription_checkout=inv-123"),
        {"id": "admin-a"}, [{"id": "inv-123", "amount": 10, "currency": "SRD"}],
    ))
    payload = provider.await_args.args[2]
    assert payload["url_success"] == "https://app.example.test/kiosk?subscription_checkout=inv-123&provider=uni5pay&transaction_id=tx-123&provider_return=success"
    assert payload["url_failure"] == "https://app.example.test/kiosk?subscription_checkout=inv-123&provider=uni5pay&transaction_id=tx-123&provider_return=failure"
    assert result["transaction_id"] == "tx-123"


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


@pytest.mark.parametrize("status,unavailable", [(400, False), (401, False), (429, True), (500, True), (503, True)])
def test_provider_unavailability_is_distinguished_from_other_errors(monkeypatch, status, unavailable):
    class Response:
        status_code = status
        is_success = False

        def json(self):
            return {}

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
    with pytest.raises(HTTPException) as error:
        asyncio.run(saas_uni5pay._provider_post("transaction_verify_link", "test-key", {}))
    assert isinstance(error.value, saas_uni5pay.ProviderUnavailable) is unavailable


@pytest.mark.parametrize("header,expected", [
    ("120", 120), ("5", 60), ("99999", 3600), ("999999999", 3600), ("invalid", 60), ("²", 60),
    ("9" * 5000, 60), ("Mon, 01 Jan 2001 00:00:00 GMT", 60),
])
def test_rate_limit_retains_provider_retry_interval(monkeypatch, header, expected):
    class Response:
        status_code = 429
        is_success = False
        headers = {"Retry-After": header}

        def json(self):
            return {}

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
    with pytest.raises(saas_uni5pay.ProviderRateLimited) as error:
        asyncio.run(saas_uni5pay._provider_post("transaction_verify_link", "test-key", {}))
    assert error.value.retry_seconds == expected


@pytest.mark.parametrize("error_type", [saas_uni5pay.httpx.TimeoutException, saas_uni5pay.httpx.RequestError])
def test_provider_connection_errors_are_temporarily_unavailable(monkeypatch, error_type):
    class Client:
        def __init__(self, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def post(self, *args, **kwargs):
            raise error_type("connection failed")

    monkeypatch.setattr(saas_uni5pay.httpx, "AsyncClient", Client)
    with pytest.raises(saas_uni5pay.ProviderUnavailable):
        asyncio.run(saas_uni5pay._provider_post("transaction_verify_link", "test-key", {}))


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
