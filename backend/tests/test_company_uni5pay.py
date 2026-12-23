import asyncio
import ast
import copy
from pathlib import Path
from types import SimpleNamespace
from typing import Optional, Literal
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from pydantic import BaseModel, Field

from routes import _deps

_deps.require_role = lambda role: lambda: None
_deps.get_current_user = lambda: None
_deps.get_kiosk_session = lambda: None
_deps.get_tenant_session = lambda: None

from routes import company_uni5pay as payments
from routes import rent_checkout
from models import PaymentIn
from settings_service import merge_section, reveal_section


@pytest.fixture
def store(monkeypatch):
    configs = {
        cid: {"company_id": cid, "uni5pay": merge_section("uni5pay", {}, {
            "mode": "test", "enabled": True, "test_api_key": f"{cid}-test-api-key",
        })}
        for cid in ("company-a", "company-b")
    }
    transactions = []
    cooldowns = {}
    attempts = {}

    async def save_config(query, update, **kwargs):
        configs.setdefault(query["company_id"], {}).update(update["$set"])

    async def find_tx(query, *args):
        return next((copy.deepcopy(tx) for tx in transactions
                     if all(tx.get(key) == value for key, value in query.items())), None)

    async def update_tx(query, update):
        for tx in transactions:
            if all(tx.get(key) == value for key, value in query.items()):
                tx.update(update["$set"])
                return SimpleNamespace(matched_count=1)
        return SimpleNamespace(matched_count=0)

    async def consume(query, update):
        for tx in transactions:
            if (all(tx.get(k) == v for k, v in query.items() if k != "booked_amount_cents")
                    and tx["booked_amount_cents"] <= query["booked_amount_cents"]["$lte"]):
                previous = copy.deepcopy(tx)
                tx["booked_amount_cents"] += update["$inc"]["booked_amount_cents"]
                return previous
        return None

    async def find_cooldown(query, *args):
        key = query["_id"]
        return copy.deepcopy(cooldowns.get((key["company_id"], key["mode"])))

    async def update_cooldown(query, update, **kwargs):
        key = query["_id"]
        scope = (key["company_id"], key["mode"])
        current = cooldowns.setdefault(scope, {"_id": copy.deepcopy(key), "retry_after": 0})
        current["retry_after"] = max(current["retry_after"], update["$max"]["retry_after"])
        return SimpleNamespace(matched_count=1)

    async def insert_attempt(row):
        attempts[row["_id"]] = copy.deepcopy(row)

    async def update_attempt(query, update, **kwargs):
        row = attempts.get(query["_id"])
        if not row or any(row.get(key) != value for key, value in query.items()):
            return SimpleNamespace(matched_count=0)
        row.update(update.get("$set", {}))
        return SimpleNamespace(matched_count=1)

    attempts_collection = SimpleNamespace(insert_one=AsyncMock(side_effect=insert_attempt),
                                          update_one=AsyncMock(side_effect=update_attempt))
    attempts_collection.with_options = lambda **kwargs: attempts_collection
    db = SimpleNamespace(
        company_settings=SimpleNamespace(
            find_one=AsyncMock(side_effect=lambda q, *args: copy.deepcopy(configs.get(q["company_id"]))),
            update_one=AsyncMock(side_effect=save_config),
        ),
        tenants=SimpleNamespace(find_one=AsyncMock(
            side_effect=lambda q, *args: {"name": "Testhuurder"} if q["id"] == f'{q["company_id"]}-tenant' else None,
        )),
        kiosk_uni5pay_payments=SimpleNamespace(
            insert_one=AsyncMock(side_effect=lambda tx: transactions.append(copy.deepcopy(tx))),
            find_one=AsyncMock(side_effect=find_tx), update_one=AsyncMock(side_effect=update_tx),
            find_one_and_update=AsyncMock(side_effect=consume),
        ),
        uni5pay_status_cooldowns=SimpleNamespace(
            find_one=AsyncMock(side_effect=find_cooldown), update_one=AsyncMock(side_effect=update_cooldown),
        ),
        direct_rent_provider_attempts=attempts_collection,
    )
    db.kiosk_uni5pay_payments.with_options = lambda **kwargs: db.kiosk_uni5pay_payments
    monkeypatch.setattr(_deps, "db", db)
    monkeypatch.setattr(_deps, "company_id_of", lambda user: user.get("company_id"))
    monkeypatch.setattr(_deps, "require_plan_feature", AsyncMock())
    monkeypatch.setattr(_deps, "company_has_plan_feature", AsyncMock(return_value=True))
    monkeypatch.setattr(_deps, "new_id", lambda: f"tx-{len(transactions)}")
    monkeypatch.setattr(_deps, "now_utc", lambda: "now")
    monkeypatch.setattr(_deps, "iso", lambda value: value)
    monkeypatch.setenv("REACT_APP_BACKEND_URL", "https://app.example.test")
    monkeypatch.setattr(payments.provider, "_qr_image_data", lambda content: f"data:image/png;base64,{content}")
    provider = AsyncMock(return_value={
        "qrCode": "fixture", "extOrderNo": "QR-123", "id": "link-id",
        "paymentLink": "https://payment.uni5pay.sr/pay/fixture",
    })
    monkeypatch.setattr(payments.provider, "_provider_post", provider)
    hosted = AsyncMock(return_value=("000201fixture", "uni5pay+://payment?qrcode=000201fixture"))
    monkeypatch.setattr(payments.provider, "_hosted_payment_qr", hosted)
    return SimpleNamespace(db=db, configs=configs, transactions=transactions, provider=provider, hosted=hosted,
                           cooldowns=cooldowns, attempts=attempts)


def test_rate_limit_defers_only_company_status_checks_not_new_attempts(store):
    async def scenario():
        body_a = payments.PaymentRequestIn(amount=10, method="link", tenant_id="company-a-tenant")
        body_b = payments.PaymentRequestIn(amount=10, method="link", tenant_id="company-b-tenant")
        first = await payments._create_request(body_a, "company-a", "company-a-tenant")
        other = await payments._create_request(body_b, "company-b", "company-b-tenant")
        calls = []

        async def provider_request(path, key, payload):
            calls.append((path, key))
            if path == "qrcode_online":
                return {"id": "new-link", "paymentLink": "https://payment.uni5pay.sr/pay/new"}
            if key == "company-a-test-api-key" and len([item for item in calls if item[0] != "qrcode_online"]) == 1:
                raise payments.provider.ProviderRateLimited("HTTP 429", 60)
            return {"id": "link-id", "status": "PAID", "amount": "10.00", "currency": "968"}

        store.provider.side_effect = provider_request
        with pytest.raises(payments.provider.ProviderRateLimited):
            await payments._get_payment(first["id"], "company-a")
        with pytest.raises(payments.provider.ProviderRateLimited):
            await payments._get_payment(first["id"], "company-a")
        assert len(calls) == 1
        assert (await payments._get_payment(other["id"], "company-b"))["status"] == "paid"
        assert (await payments._create_request(body_a, "company-a", "company-a-tenant"))["status"] == "pending"
        store.cooldowns[("company-a", "test")]["retry_after"] = 0
        assert (await payments._get_payment(first["id"], "company-a"))["status"] == "paid"
        assert [path for path, _ in calls].count("transaction_verify_link") == 3

    asyncio.run(scenario())


def test_rate_limited_start_does_not_prevent_a_new_start(store):
    async def scenario():
        body = payments.PaymentRequestIn(amount=10, method="link", tenant_id="company-a-tenant")
        store.provider.side_effect = [
            payments.provider.ProviderRateLimited("HTTP 429", 60),
            {"id": "new-link", "paymentLink": "https://payment.uni5pay.sr/pay/new"},
        ]
        with pytest.raises(payments.provider.ProviderRateLimited):
            await payments._create_request(body, "company-a", "company-a-tenant")
        assert ("company-a", "test") in store.cooldowns
        result = await payments._create_request(body, "company-a", "company-a-tenant")
        with pytest.raises(payments.provider.ProviderRateLimited):
            await payments._get_payment(result["id"], "company-a")
        assert store.provider.await_count == 2
        assert store.transactions[0]["status"] == "pending"

    asyncio.run(scenario())


def test_company_keys_are_encrypted_masked_and_blank_updates_preserve_them(store):
    user = {"company_id": "company-a"}
    asyncio.run(payments.put_config(payments.provider.Uni5PayConfigIn(
        mode="test", enabled=True, test_api_key="replacement-test-key",
    ), user))
    asyncio.run(payments.put_config(payments.provider.Uni5PayConfigIn(mode="test", enabled=True), user))
    stored = store.configs["company-a"]["uni5pay"]
    assert stored["test_api_key"] != "replacement-test-key"
    assert reveal_section("uni5pay", stored)["test_api_key"] == "replacement-test-key"
    response = asyncio.run(payments.get_config(user))
    assert response["test_api_key_set"] is True
    assert "replacement-test-key" not in str(response)
    assert "test_api_key" not in response
    assert reveal_section("uni5pay", store.configs["company-b"]["uni5pay"])["test_api_key"] == "company-b-test-api-key"


def test_live_cannot_be_enabled_without_own_live_key(store):
    with pytest.raises(HTTPException, match="live Uni5Pay API-key"):
        asyncio.run(payments.put_config(
            payments.provider.Uni5PayConfigIn(mode="live", enabled=True),
            {"company_id": "company-a"},
        ))
    assert store.configs["company-a"]["uni5pay"]["mode"] == "test"


def test_kiosk_hides_disabled_or_unlicensed_company_methods(store, monkeypatch):
    store.configs["company-a"]["uni5pay"]["enabled"] = False
    result = asyncio.run(payments.kiosk_config({"company_id": "company-a"}))
    assert result["enabled"] is False
    assert result["methods"] == []
    monkeypatch.setattr(_deps, "company_has_plan_feature", AsyncMock(return_value=False))
    result = asyncio.run(payments.kiosk_config({"company_id": "company-b"}))
    assert result["methods"] == []
    store.provider.assert_not_awaited()


@pytest.mark.parametrize("role", ["tenant", "kiosk", "employee"])
def test_only_company_administrators_can_change_keys(store, role):
    with pytest.raises(HTTPException) as raised:
        asyncio.run(payments._admin({"company_id": "company-a", "role": role}))
    assert raised.value.status_code == 403


@pytest.mark.parametrize("cid,method", [
    ("company-a", "qr"), ("company-a", "link"), ("company-b", "qr"), ("company-b", "link"),
])
def test_create_uses_only_company_key_and_retains_test_mode(store, cid, method):
    result = asyncio.run(payments._create_request(
        payments.PaymentRequestIn(amount=10.01, method=method, tenant_id=f"{cid}-tenant"),
        cid, f"{cid}-tenant",
    ))
    path, key, payload = store.provider.call_args.args
    assert key == f"{cid}-test-api-key"
    assert path == "qrcode_online"
    assert payload["amount"] == "10.01"
    assert payload["currency"] == "968"
    assert payload["url_notify"] == "https://app.example.test/api/kiosk/uni5pay/notify"
    assert payload["url_success"] == payload["url_failure"] == "https://app.example.test/api/kiosk/uni5pay/return"
    assert result["mode"] == "test"
    assert result["qr_image"] if method == "qr" else result["payment_link"]
    assert key not in str(result)
    assert store.transactions[0]["company_id"] == cid
    assert store.transactions[0]["provider_method"] == "link"
    if method == "qr":
        store.hosted.assert_awaited_once_with(result["payment_link"])
        assert result["deep_link"] == "uni5pay+://payment?qrcode=000201fixture"
        assert store.transactions[0]["qr_image"] == result["qr_image"]
    else:
        store.hosted.assert_not_awaited()


@pytest.mark.parametrize("method,endpoint", [("qr", "qrcode_online"), ("link", "qrcode_online")])
def test_operator_kiosk_offers_and_creates_qr_and_link_payments(store, method, endpoint):
    config = asyncio.run(payments.kiosk_config({"company_id": "company-a"}))
    assert config["methods"] == ["qr", "link"]
    assert config["hosted_qr_supported"] is True
    result = asyncio.run(payments.kiosk_request(
        payments.PaymentRequestIn(amount=10, method=method, tenant_id="company-a-tenant"),
        {"company_id": "company-a"},
    ))
    assert result["method"] == method
    assert result["qr_image"] if method == "qr" else result["payment_link"]
    assert store.provider.call_args.args[0] == endpoint


def test_missing_hosted_qr_preserves_the_same_payable_and_verifiable_transaction(store):
    async def unavailable(link):
        assert len(store.transactions) == 1
        assert store.transactions[0]["payment_link"] == link
        raise HTTPException(502, "De QR-code kon niet worden opgehaald.")
    store.hosted.side_effect = unavailable
    result = asyncio.run(payments.kiosk_request(
        payments.PaymentRequestIn(amount=10, method="qr", tenant_id="company-a-tenant"),
        {"company_id": "company-a"},
    ))
    assert result["qr_image"] is None
    assert result["qr_error"] == "De QR-code kon niet worden opgehaald."
    assert result["payment_link"] == "https://payment.uni5pay.sr/pay/fixture"
    assert store.transactions[0]["qr_error"] == result["qr_error"]
    store.provider.return_value = {"id": "link-id", "status": "PAID", "amount": "10.00", "currency": "968"}
    asyncio.run(payments.consume_uni5pay_payment(
        result["id"], method="uni5pay_qr", company_id="company-a", tenant_id="company-a-tenant",
        amount=10, currency="SRD",
    ))
    assert store.provider.call_args.args == ("transaction_verify_link", "company-a-test-api-key", {"id": "link-id"})
    assert store.transactions[0]["booked_amount_cents"] == 1000
    assert [call.args[0] for call in store.provider.await_args_list] == ["qrcode_online", "transaction_verify_link"]


@pytest.mark.parametrize("tenant_portal", [False, True])
def test_retry_qr_uses_the_existing_payment_and_respects_tenant_scope(store, tenant_portal):
    store.hosted.side_effect = HTTPException(502, "QR tijdelijk niet beschikbaar")
    payment = asyncio.run(payments.kiosk_request(
        payments.PaymentRequestIn(amount=10, method="qr", tenant_id="company-a-tenant"),
        {"company_id": "company-a"},
    ))
    store.hosted.side_effect = None
    store.provider.return_value = {"id": "link-id", "status": "PENDING", "amount": "10.00", "currency": "968"}
    if tenant_portal:
        retry = lambda tenant: payments.tenant_retry_qr(payment["id"], tenant)
        with pytest.raises(HTTPException) as denied:
            asyncio.run(retry({"company_id": "company-a", "id": "other-tenant"}))
        assert denied.value.status_code == 404
        result = asyncio.run(retry({"company_id": "company-a", "id": "company-a-tenant"}))
    else:
        with pytest.raises(HTTPException) as denied:
            asyncio.run(payments.kiosk_retry_qr(payment["id"], {"company_id": "company-b"}))
        assert denied.value.status_code == 404
        result = asyncio.run(payments.kiosk_retry_qr(payment["id"], {"company_id": "company-a"}))
    assert result["qr_image"] == "data:image/png;base64,000201fixture"
    assert store.transactions[0]["qr_error"] is None
    assert len(store.transactions) == 1
    assert [call.args[0] for call in store.provider.await_args_list].count("qrcode_online") == 1


def test_retry_qr_rejects_a_payment_verified_as_paid(store):
    payment_id = pending_transaction(store)
    store.transactions[0]["qr_image"] = None
    store.provider.return_value = {"id": "link-id", "status": "PAID", "amount": "10.00", "currency": "968"}
    store.hosted.reset_mock()
    with pytest.raises(HTTPException) as denied:
        asyncio.run(payments.kiosk_retry_qr(payment_id, {"company_id": "company-a"}))
    assert denied.value.status_code == 409
    store.hosted.assert_not_awaited()


@pytest.mark.parametrize("link", [None, "http://payment.uni5pay.sr/pay/fixture", "https://other.example.test/pay"])
def test_hosted_qr_rejects_invalid_provider_links_before_reading_them(store, link):
    store.provider.return_value = {"id": "link-id", "paymentLink": link}
    with pytest.raises(HTTPException, match="geldige betaallink"):
        pending_transaction(store)
    store.hosted.assert_not_awaited()
    assert store.transactions == []


@pytest.mark.parametrize("method", ["qr", "link"])
def test_operator_kiosk_requires_a_tenant_before_creating_a_provider_payment(store, method):
    with pytest.raises(HTTPException, match="Huurder ontbreekt") as raised:
        asyncio.run(payments.kiosk_request(
            payments.PaymentRequestIn(amount=10, method=method),
            {"company_id": "company-a"},
        ))
    assert raised.value.status_code == 400
    store.provider.assert_not_awaited()
    assert store.transactions == []


@pytest.mark.parametrize("method", ["qr", "link"])
def test_tenant_payment_returns_to_tenant_kiosk(store, method):
    asyncio.run(payments.tenant_request(
        payments.PaymentRequestIn(amount=10, method=method),
        {"company_id": "company-a", "id": "company-a-tenant"},
    ))
    payload = store.provider.call_args.args[2]
    assert payload["url_success"] == payload["url_failure"] == (
        "https://app.example.test/api/kiosk/uni5pay/return?portal=tenant"
    )


def test_sms_checkout_keeps_its_personal_return_url(store):
    return_url = f"https://app.example.test/huur/{'a' * 32}"
    asyncio.run(payments._create_request(
        payments.PaymentRequestIn(amount=10, method="link"), "company-a", "company-a-tenant",
        return_url=return_url,
    ))
    payload = store.provider.call_args.args[2]
    assert payload["url_success"] == payload["url_failure"] == return_url


@pytest.mark.parametrize("query,destination", [
    ("", "/kiosk"),
    ("?portal=tenant", "/kiosk/huurder"),
    ("?status=PAID&next=https://other.example.test", "/kiosk"),
])
def test_return_redirects_to_app_without_confirming_or_booking_payment(store, query, destination):
    app = FastAPI()
    app.include_router(payments.router, prefix="/api")
    with TestClient(app) as client:
        response = client.get(f"/api/kiosk/uni5pay/return{query}", follow_redirects=False)
    assert response.status_code == 303
    assert response.headers["location"] == f"{destination}?uni5pay_return=1"
    assert response.headers["cache-control"] == "no-store"
    store.provider.assert_not_awaited()
    store.db.kiosk_uni5pay_payments.find_one_and_update.assert_not_awaited()
    store.db.kiosk_uni5pay_payments.update_one.assert_not_awaited()


def test_return_rejects_unrecognised_destinations(store):
    app = FastAPI()
    app.include_router(payments.router, prefix="/api")
    with TestClient(app) as client:
        response = client.get("/api/kiosk/uni5pay/return?portal=https://other.example.test", follow_redirects=False)
    assert response.status_code == 422
    assert "location" not in response.headers


def test_cannot_create_for_another_companys_tenant(store):
    with pytest.raises(HTTPException) as raised:
        asyncio.run(payments.kiosk_request(
            payments.PaymentRequestIn(amount=10, method="link", tenant_id="company-b-tenant"),
            {"company_id": "company-a"},
        ))
    assert raised.value.status_code == 404
    store.provider.assert_not_awaited()


def pending_transaction(store):
    return asyncio.run(payments._create_request(
        payments.PaymentRequestIn(amount=10, tenant_id="company-a-tenant"),
        "company-a", "company-a-tenant",
    ))["id"]


def test_status_is_scoped_to_company_and_tenant(store):
    payment_id = pending_transaction(store)
    for cid, tid in [("company-b", None), ("company-a", "another-tenant")]:
        with pytest.raises(HTTPException) as raised:
            asyncio.run(payments._get_payment(payment_id, cid, tid))
        assert raised.value.status_code == 404


def test_pending_callback_does_not_book_and_verification_uses_original_mode(store):
    pending_transaction(store)
    store.configs["company-a"]["uni5pay"] = merge_section(
        "uni5pay", store.configs["company-a"]["uni5pay"],
        {"mode": "live", "live_api_key": "company-a-live-api-key"},
    )
    store.provider.return_value = {"id": "link-id", "status": "PENDING", "amount": "10.00", "currency": "968"}
    asyncio.run(payments.notify(SimpleNamespace(json=AsyncMock(return_value={
        "mchtOrderNo": store.transactions[0]["mcht_order_no"], "status": "PAID",
    }))))
    assert store.transactions[0]["status"] == "pending"
    assert store.provider.call_args.args[1] == "company-a-test-api-key"
    assert store.provider.call_args.args[0] == "transaction_verify_link"


def test_unmatched_paid_callback_marks_only_the_unconfirmed_attempt_for_review(store):
    async def scenario():
        attempt_id = await payments.direct_rent_attempts.start(
            store.db, provider="uni5pay", reference="order-unknown", company_id="company-a",
            tenant_id="company-a-tenant", method="uni5pay_link", amount_cents=1000,
            currency="SRD", created_at="now",
        )
        request = SimpleNamespace(json=AsyncMock(return_value={
            "mchtOrderNo": "order-unknown", "status": "PAID",
        }))
        assert await payments.notify(request) == {"ok": True}
        assert await payments.notify(request) == {"ok": True}
        attempt = store.attempts[attempt_id]
        assert attempt["unverified_paid_notification"] is True
        assert attempt["state"] == "starting"
        assert not store.transactions
        store.provider.assert_not_awaited()

        await payments.notify(SimpleNamespace(json=AsyncMock(return_value={
            "mchtOrderNo": "different-order", "status": "PAID",
        })))
        assert len(store.attempts) == 1
        store.db.direct_rent_provider_attempts.update_one.reset_mock()
        await payments.notify(SimpleNamespace(json=AsyncMock(return_value={
            "mchtOrderNo": "order-unknown", "status": "PENDING",
        })))
        store.db.direct_rent_provider_attempts.update_one.assert_not_awaited()

    asyncio.run(scenario())


def test_failed_unverified_callback_storage_is_not_acknowledged(store):
    store.db.direct_rent_provider_attempts.update_one = AsyncMock(side_effect=RuntimeError("storage unavailable"))
    request = SimpleNamespace(json=AsyncMock(return_value={"mchtOrderNo": "order", "status": "PAID"}))
    with pytest.raises(RuntimeError, match="storage unavailable"):
        asyncio.run(payments.notify(request))


@pytest.mark.parametrize("initial_status", ["FAILED", "CANCELLED"])
def test_direct_link_with_nonfinal_status_can_later_be_paid(store, initial_status):
    async def scenario():
        transaction = await payments._create_request(
            payments.PaymentRequestIn(amount=10, method="link", tenant_id="company-a-tenant"),
            "company-a", "company-a-tenant", before_provider_request=lambda: None,
        )
        order = store.transactions[0]["mcht_order_no"]
        response = {"id": "link-id", "amount": "10.00", "currency": "968"}
        store.provider.return_value = {**response, "status": initial_status}
        assert (await payments._get_payment(transaction["id"], "company-a"))["status"] == initial_status.lower()
        store.provider.return_value = {**response, "status": "PAID"}
        await payments.notify(SimpleNamespace(json=AsyncMock(return_value={
            "mchtOrderNo": order, "status": "PAID",
        })))
        assert store.transactions[0]["status"] == "paid"
        assert store.transactions[0]["booked_amount_cents"] == 0

    asyncio.run(scenario())


def test_refresh_does_not_overwrite_a_concurrently_paid_transaction(store):
    async def scenario():
        payment_id = (await payments._create_request(
            payments.PaymentRequestIn(amount=10, tenant_id="company-a-tenant"),
            "company-a", "company-a-tenant",
        ))["id"]
        stale = copy.deepcopy(store.transactions[0])
        store.transactions[0]["status"] = "paid"
        store.provider.return_value = {
            "id": "link-id", "amount": "10.00", "currency": "968", "status": "FAILED",
        }
        result = await payments._refresh(stale)
        assert result["id"] == payment_id
        assert result["status"] == "paid"
        assert store.transactions[0]["status"] == "paid"

    asyncio.run(scenario())


@pytest.mark.parametrize("change", [{"amount": "9.99"}, {"currency": "840"}, {"id": "other"}, {"amount": None}])
def test_paid_response_requires_exact_transaction_amount_and_currency(store, change):
    payment_id = pending_transaction(store)
    store.provider.return_value = {
        "status": "PAID", "amount": "10.00", "currency": "968", "id": "link-id", **change,
    }
    with pytest.raises(HTTPException):
        asyncio.run(payments._get_payment(payment_id, "company-a"))
    assert store.transactions[0]["status"] == "pending"


@pytest.mark.parametrize("legacy", [False, True])
def test_verified_payment_supports_split_booking_but_not_reuse_or_overbooking(store, legacy):
    payment_id = pending_transaction(store)
    if legacy:
        del store.transactions[0]["provider_method"]
    store.provider.return_value = {
        "status": "PAID", "amount": "10.00", "currency": "968", "extOrderNo": "QR-123", "id": "link-id",
    }
    async def book(amount, **overrides):
        await payments.consume_uni5pay_payment(payment_id, **{
            "method": "uni5pay_qr", "company_id": "company-a", "tenant_id": "company-a-tenant",
            "amount": amount, "currency": "SRD", **overrides,
        })
    for overrides in [{"currency": "USD"}, {"method": "uni5pay_link"}, {"tenant_id": "another-tenant"}]:
        with pytest.raises(HTTPException):
            asyncio.run(book(1, **overrides))
    asyncio.run(book(6))
    asyncio.run(book(4))
    assert store.transactions[0]["booked_amount_cents"] == 1000
    with pytest.raises(HTTPException) as raised:
        asyncio.run(book(0.01))
    assert raised.value.status_code == 409


def test_legacy_direct_qr_still_rejects_incomplete_paid_confirmation(store):
    payment_id = pending_transaction(store)
    del store.transactions[0]["provider_method"]
    store.provider.return_value = {"status": "PAID"}
    with pytest.raises(HTTPException, match="transactiegegevens"):
        asyncio.run(payments._get_payment(payment_id, "company-a"))
    assert store.provider.call_args.args[0] == "transaction_verify"
    assert store.transactions[0]["status"] == "pending"
    store.db.kiosk_uni5pay_payments.find_one_and_update.assert_not_awaited()


def test_unpaid_or_mismatched_methods_cannot_be_booked(store):
    payment_id = pending_transaction(store)
    store.provider.return_value = {"status": "PENDING"}
    for method in ("uni5pay_qr", "contant"):
        with pytest.raises(HTTPException):
            asyncio.run(payments.consume_uni5pay_payment(
                payment_id, method=method, company_id="company-a", tenant_id="company-a-tenant",
                amount=10, currency="SRD",
            ))
    store.db.kiosk_uni5pay_payments.find_one_and_update.assert_not_awaited()


@pytest.mark.parametrize("plan_id,configured,expected", [
    ("professional", {}, True), ("lifetime", {}, True), ("starter", {}, False),
    ("professional", {"allow_uni5pay": False}, False),
])
def test_company_limits_migrate_uni5pay_without_overriding_explicit_choices(store, plan_id, configured, expected):
    source = ast.parse((Path(__file__).parents[1] / "server.py").read_text(encoding="utf-8-sig"))
    node = next(node for node in source.body if isinstance(node, ast.AsyncFunctionDef) and node.name == "_resolve_company_limits")
    store.db.companies = SimpleNamespace(find_one=AsyncMock(return_value={"plan": plan_id}))
    namespace = {
        "db": store.db, "DEFAULT_PLAN_LIMITS": {"allow_uni5pay": False},
        "_fetch_plan_by_id": AsyncMock(return_value={"limits": configured}),
    }
    exec(compile(ast.Module(body=[node], type_ignores=[]), "<plan limits>", "exec"), namespace)
    assert asyncio.run(namespace["_resolve_company_limits"]("company-a"))["allow_uni5pay"] is expected


@pytest.mark.parametrize("handler", [
    "create_payment", "kiosk_create_payment", "tenant_portal_create_payment",
    "kiosk_pay_installment", "tenant_portal_pay_installment",
])
@pytest.mark.parametrize("confirmed", [False, True])
def test_booking_routes_require_server_confirmation_before_creating_a_receipt(store, handler, confirmed):
    source = ast.parse((Path(__file__).parents[1] / "server.py").read_text(encoding="utf-8-sig"))
    names = {handler, "TenantPaymentIn", "_KioskPayInstallmentIn", "_TenantPayInstallmentIn"}
    nodes = [node for node in source.body if isinstance(node, (ast.AsyncFunctionDef, ast.ClassDef)) and node.name in names]
    for node in nodes:
        node.decorator_list = []
    ledger = AsyncMock()
    store.db.payment_plans = SimpleNamespace(find_one=AsyncMock(return_value={
        "id": "plan-1", "company_id": "company-a", "tenant_id": "company-a-tenant", "currency": "SRD",
    }))
    namespace = {
        "BaseModel": BaseModel, "Field": Field, "Optional": Optional, "Literal": Literal, "PaymentIn": PaymentIn,
        "PaymentOut": dict, "Depends": lambda value: None, "Query": lambda *args, **kwargs: None,
        "get_current_user": lambda: None, "get_kiosk_session": lambda: None, "get_tenant_session": lambda: None,
        "HTTPException": HTTPException, "company_id_of": _deps.company_id_of, "db": store.db,
        "_company_uni5pay_routes": payments, "_online_installment_amount": AsyncMock(return_value=10),
        "_rent_checkout_routes": rent_checkout,
        "_create_payment_doc": ledger, "_plan_core": {
            "pay_installment_for": ledger, "claim_payment": AsyncMock(return_value="claim-1"),
            "mark_external_payment": AsyncMock(), "abort_payment": AsyncMock(),
        },
    }
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "<booking routes>", "exec"), namespace)
    body = {"amount": 10, "method": "uni5pay_qr", "tenant_id": "company-a-tenant", "currency": "SRD"}
    if confirmed:
        body["uni5pay_transaction_id"] = pending_transaction(store)
        store.provider.return_value = {"status": "PAID", "amount": "10.00", "currency": "968", "id": "link-id"}
        ledger.side_effect = RuntimeError("verified receipt creation reached")
    actor = {"company_id": "company-a", "id": "company-a-tenant"}
    if "installment" in handler:
        model = "_TenantPayInstallmentIn" if handler.startswith("tenant") else "_KioskPayInstallmentIn"
        request = namespace[handler]("plan-1", 1, namespace[model](**body), actor)
    else:
        model = namespace["TenantPaymentIn"] if handler.startswith("tenant") else PaymentIn
        request = namespace[handler](model(**body), actor)
    if confirmed:
        with pytest.raises(RuntimeError, match="verified receipt creation reached"):
            asyncio.run(request)
        ledger.assert_awaited_once()
        if "installment" in handler:
            assert ledger.call_args.kwargs["uni5pay_transaction_id"] == body["uni5pay_transaction_id"]
        else:
            assert ledger.call_args.args[0].uni5pay_transaction_id == body["uni5pay_transaction_id"]
    else:
        with pytest.raises(HTTPException, match="voltooide betaling"):
            asyncio.run(request)
        ledger.assert_not_awaited()
