import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import HTTPException

import deposit_checkout
from routes import _deps

_deps.get_current_user = lambda: None
_deps.get_kiosk_session = lambda: None
_deps.get_tenant_session = lambda: None
_deps.require_role = lambda role: lambda: None

from routes import company_mope, company_stripe, company_uni5pay, rent_checkout


def provider_collection(*records):
    cursor = SimpleNamespace(to_list=AsyncMock(return_value=list(records)))
    cursor.limit = Mock(return_value=cursor)
    return SimpleNamespace(find=Mock(return_value=cursor))


@pytest.mark.parametrize("provider", ["stripe", "mope", "uni5pay"])
def test_deposit_payment_cannot_be_consumed_as_another_payment(monkeypatch, provider):
    async def scenario():
        transaction = {"deposit_checkout_id": "deposit-checkout", "status": "paid"}
        if provider == "stripe":
            collection = SimpleNamespace(find_one=AsyncMock(return_value=transaction),
                                         find_one_and_update=AsyncMock())
            monkeypatch.setattr(_deps, "db", SimpleNamespace(kiosk_stripe_payments=collection))
            operation = company_stripe.consume_kiosk_stripe_payment("company", "provider-id")
        elif provider == "mope":
            monkeypatch.setattr(company_mope, "_get_payment", AsyncMock(return_value=transaction))
            operation = company_mope.consume_mope_payment(
                "provider-id", company_id="company", tenant_id="tenant", amount=10, currency="SRD",
            )
        else:
            monkeypatch.setattr(company_uni5pay, "_get_payment", AsyncMock(return_value=transaction))
            operation = company_uni5pay.consume_uni5pay_payment(
                "provider-id", method="uni5pay_link", company_id="company", tenant_id="tenant",
                amount=10, currency="SRD",
            )
        with pytest.raises(HTTPException) as exc:
            await operation
        assert exc.value.status_code == 409
        if provider == "stripe":
            collection.find_one_and_update.assert_not_awaited()

    asyncio.run(scenario())


def test_deposit_stripe_transaction_cannot_be_used_for_rent_checkout(monkeypatch):
    collection = SimpleNamespace(find_one=AsyncMock(return_value={"deposit_checkout_id": "deposit-checkout"}))
    monkeypatch.setattr(_deps, "db", SimpleNamespace(kiosk_stripe_payments=collection))
    with pytest.raises(HTTPException) as exc:
        asyncio.run(rent_checkout._provider_tx({
            "company_id": "company", "tenant_id": "tenant", "method": "creditcard", "provider_id": "provider-id",
        }))
    assert exc.value.status_code == 409


@pytest.mark.parametrize("changes", [
    {"id": "other"}, {"amount": 1999}, {"amount_received": 1999}, {"currency": "usd"},
    {"livemode": True}, {"payment_method_types": ["ideal"]},
    {"metadata": {"company_id": "other", "tenant_id": "tenant", "source": "surirent_deposit",
                  "deposit_checkout_id": "checkout"}},
    {"metadata": {"company_id": "company", "tenant_id": "tenant", "source": "surirent_kiosk",
                  "deposit_checkout_id": "checkout"}},
    {"metadata": {"company_id": "company", "tenant_id": "tenant", "source": "surirent_deposit",
                  "deposit_checkout_id": "other"}},
])
def test_stripe_deposit_rejects_mismatched_provider_evidence(monkeypatch, changes):
    async def scenario():
        checkout = {"id": "checkout", "status": "pending", "method": "creditcard",
                    "provider_id": "pi", "currency": "SRD", "amount_cents": 10000}
        tx = {"payment_intent_id": "pi", "company_id": "company", "tenant_id": "tenant",
              "deposit_checkout_id": "checkout", "currency": "SRD", "method": "card", "amount": 100,
              "amount_eur_cents": 2000, "mode": "test"}
        pi = {"id": "pi", "amount": 2000, "amount_received": 2000, "currency": "eur", "livemode": False,
              "payment_method_types": ["card"], "status": "succeeded",
              "metadata": {"company_id": "company", "tenant_id": "tenant", "source": "surirent_deposit",
                           "deposit_checkout_id": "checkout"}}
        pi.update(changes)
        db = SimpleNamespace(kiosk_stripe_payments=provider_collection(tx))
        monkeypatch.setattr(company_stripe, "_cfg_doc", AsyncMock(return_value={
            "stripe_config": {"test": {"secret_key": "test-key"}},
        }))
        monkeypatch.setattr(deposit_checkout.stripe.PaymentIntent, "retrieve", Mock(return_value=SimpleNamespace(**pi)))
        with pytest.raises(HTTPException) as exc:
            await deposit_checkout._verify_provider(db, company_id="company", tenant_id="tenant", checkout=checkout)
        assert exc.value.status_code == 502

    asyncio.run(scenario())


@pytest.mark.parametrize("method", ["creditcard", "ideal", "mope", "uni5pay_qr", "uni5pay_link"])
def test_deposit_provider_evidence_is_fetched_for_reserved_attempt(monkeypatch, method):
    async def scenario():
        checkout = {"id": "checkout", "status": "pending", "method": method,
                    "provider_id": "provider", "currency": "SRD", "amount_cents": 10000}
        tx = {"company_id": "company", "tenant_id": "tenant", "deposit_checkout_id": "checkout",
              "currency": "SRD", "status": "paid"}
        if method in {"creditcard", "ideal"}:
            provider_method = "card" if method == "creditcard" else "ideal"
            tx.update(payment_intent_id="provider", method=provider_method, amount=100,
                      amount_eur_cents=2000, mode="test")
            collection_name = "kiosk_stripe_payments"
            pi = SimpleNamespace(id="provider", amount=2000, amount_received=2000, currency="eur", livemode=False,
                                 payment_method_types=[provider_method], status="succeeded",
                                 metadata={"company_id": "company", "tenant_id": "tenant",
                                           "source": "surirent_deposit", "deposit_checkout_id": "checkout"})
            monkeypatch.setattr(company_stripe, "_cfg_doc", AsyncMock(return_value={
                "stripe_config": {"test": {"secret_key": "test-key"}},
            }))
            provider = Mock(return_value=pi)
            monkeypatch.setattr(deposit_checkout.stripe.PaymentIntent, "retrieve", provider)
        elif method == "mope":
            tx.update(payment_request_id="provider", amount_cents=10000)
            collection_name = "kiosk_mope_payments"
            provider = AsyncMock(side_effect=lambda record: {**record, "status": "paid"})
            monkeypatch.setattr(company_mope, "_refresh", provider)
        else:
            tx.update(id="provider", method=method.removeprefix("uni5pay_"), provider_method="link",
                      amount_cents=10000, original_amount="100.00", mode="test", payment_link_id="link")
            collection_name = "kiosk_uni5pay_payments"
            monkeypatch.setattr(company_uni5pay, "_config", AsyncMock(return_value={"test_api_key": "test-key"}))
            provider = AsyncMock(return_value="paid")
            monkeypatch.setattr(company_uni5pay.provider, "_verified_provider_status", provider)
        collection = provider_collection(tx)
        db = SimpleNamespace(**{collection_name: collection})
        verified = await deposit_checkout._verify_provider(
            db, company_id="company", tenant_id="tenant", checkout=checkout,
        )
        assert verified["status"] == "paid"
        provider.assert_called_once()
        query = collection.find.call_args.args[0]
        assert query["company_id"] == "company" and query["tenant_id"] == "tenant"
        assert query["deposit_checkout_id"] == "checkout"
        if method == "mope":
            assert provider.await_args.args[0]["status"] == "open"
        if method.startswith("uni5pay"):
            assert provider.await_args.args[0]["status"] == "pending"
            assert provider.await_args.args[0]["method"] == "link"

    asyncio.run(scenario())


def test_stripe_deposit_creation_binds_provider_metadata(monkeypatch):
    async def scenario():
        create = Mock(return_value=SimpleNamespace(id="pi", client_secret="secret", next_action=None))
        collection = SimpleNamespace(insert_one=AsyncMock())
        monkeypatch.setattr(_deps, "db", SimpleNamespace(
            tenants=SimpleNamespace(find_one=AsyncMock(return_value={"name": "Tenant"})),
            kiosk_stripe_payments=collection,
        ))
        monkeypatch.setattr(_deps, "require_plan_feature", AsyncMock())
        monkeypatch.setattr(_deps, "new_id", lambda: "id")
        monkeypatch.setattr(_deps, "now_utc", lambda: "now")
        monkeypatch.setattr(_deps, "iso", lambda value: value)
        monkeypatch.setattr(company_stripe, "_cfg_doc", AsyncMock(return_value={"stripe_config": {
            "mode": "test", "test": {"secret_key": "key", "publishable_key": "pk"}, "methods": {"card": True},
        }}))
        monkeypatch.setattr(company_stripe, "_to_eur_cents", AsyncMock(return_value=(2000, 0.2)))
        monkeypatch.setattr(company_stripe.stripe.PaymentIntent, "create", create)
        await company_stripe._create_intent(
            company_stripe.KioskIntentIn(tenant_id="tenant", amount=100, currency="SRD", method="card"),
            "company", deposit_checkout_id="checkout",
        )
        assert create.call_args.kwargs["metadata"]["source"] == "surirent_deposit"
        assert create.call_args.kwargs["metadata"]["deposit_checkout_id"] == "checkout"
        assert collection.insert_one.await_args.args[0]["deposit_checkout_id"] == "checkout"

    asyncio.run(scenario())


def test_mope_deposit_order_reference_is_sent_and_stored(monkeypatch):
    async def scenario():
        collection = SimpleNamespace(insert_one=AsyncMock())
        monkeypatch.setattr(_deps, "db", SimpleNamespace(
            tenants=SimpleNamespace(find_one=AsyncMock(return_value={"name": "Tenant"})),
            kiosk_mope_payments=collection,
        ))
        monkeypatch.setattr(_deps, "require_plan_feature", AsyncMock())
        monkeypatch.setattr(_deps, "public_url", lambda path: "https://app.example.test/")
        monkeypatch.setattr(_deps, "now_utc", lambda: "now")
        monkeypatch.setattr(_deps, "iso", lambda value: value)
        monkeypatch.setattr(company_mope, "_config", AsyncMock(return_value={"enabled": True, "api_token": "token"}))
        response = SimpleNamespace(is_success=True, json=lambda: {"id": "provider-id", "url": "https://pay.mope.sr/payment"})
        send = AsyncMock(return_value=response)
        monkeypatch.setattr(company_mope, "_request_api", send)
        await company_mope._create_request(
            "company", "tenant", 100, "SRD", "deposit_checkout",
            deposit_checkout_id="checkout", order_no="order-reference",
        )
        assert send.await_args.args[3]["order_id"] == "order-reference"
        assert collection.insert_one.await_args.args[0]["id"] == "order-reference"

    asyncio.run(scenario())
