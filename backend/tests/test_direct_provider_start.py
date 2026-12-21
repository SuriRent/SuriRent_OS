import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

import direct_rent_attempts
from test_rent_checkout import checkout
from routes import _deps

mope, stripe, uni5pay = checkout.mope, checkout.cards, checkout.uni5pay


@pytest.mark.parametrize("provider", ["uni5pay", "mope", "stripe"])
def test_direct_provider_marks_immediately_before_external_request(monkeypatch, provider):
    async def scenario():
        marked = []
        requests = []
        attempts = []
        intent = direct_rent_attempts.BookingIntent(plain_amount_cents=1000, category="huur")
        collection = SimpleNamespace(
            insert_one=AsyncMock(side_effect=lambda item: attempts.append(item)),
        )
        collection.with_options = lambda **kwargs: collection
        monkeypatch.setattr(_deps, "require_plan_feature", AsyncMock())
        monkeypatch.setattr(_deps, "db", SimpleNamespace(
            tenants=SimpleNamespace(find_one=AsyncMock(return_value={"name": "Tenant"})),
            direct_rent_provider_attempts=collection,
        ))
        monkeypatch.setattr(_deps, "new_id", lambda: "local-id")
        monkeypatch.setattr(_deps, "public_url", lambda path: "https://example.test" + path)
        monkeypatch.setattr(_deps, "now_utc", lambda: "now")
        monkeypatch.setattr(_deps, "iso", lambda value: value)

        def mark():
            assert len(attempts) == 1
            assert attempts[0]["state"] == "starting"
            assert attempts[0]["provider"] == provider
            assert attempts[0]["booking_intent"]["plain_amount_cents"] == 1000
            marked.append(True)

        async def async_request(*args, **kwargs):
            assert marked == [True]
            requests.append(True)
            raise RuntimeError("simulated provider timeout")

        def sync_request(*args, **kwargs):
            assert marked == [True]
            requests.append(True)
            raise RuntimeError("simulated provider timeout")

        if provider == "uni5pay":
            monkeypatch.setattr(uni5pay, "_config", AsyncMock(return_value={}))
            monkeypatch.setattr(uni5pay, "_active", lambda _: {"enabled": True, "api_key": "test", "mode": "test"})
            monkeypatch.setattr(uni5pay.provider, "_public_origin", lambda *args: "https://example.test")
            monkeypatch.setattr(uni5pay.provider, "_provider_post", async_request)
            start = lambda: uni5pay._create_request(
                uni5pay.PaymentRequestIn(amount=10, method="link", booking_intent=intent),
                "company", "tenant", before_provider_request=mark,
            )
        elif provider == "mope":
            monkeypatch.setattr(mope, "_config", AsyncMock(return_value={"api_token": "test"}))
            monkeypatch.setattr(mope, "_active", lambda _: True)
            monkeypatch.setattr(mope, "_request_api", async_request)
            start = lambda: mope._create_request(
                "company", "tenant", 10, "SRD", "kiosk", before_provider_request=mark, booking_intent=intent,
            )
        else:
            monkeypatch.setattr(stripe, "_cfg_doc", AsyncMock(return_value={}))
            monkeypatch.setattr(stripe, "_active", lambda _: {
                "enabled": True, "methods": ["card"], "secret_key": "test", "mode": "test",
            })
            monkeypatch.setattr(stripe, "_to_eur_cents", AsyncMock(return_value=(1000, 1)))
            monkeypatch.setattr(stripe.stripe.PaymentIntent, "create", sync_request)
            start = lambda: stripe._create_intent(
                stripe.KioskIntentIn(tenant_id="tenant", amount=10, method="card", booking_intent=intent),
                "company", before_provider_request=mark,
            )

        monkeypatch.setattr(_deps, "require_plan_feature", AsyncMock(side_effect=HTTPException(400, "disabled")))
        with pytest.raises(HTTPException):
            await start()
        assert marked == [] and requests == []
        monkeypatch.setattr(_deps, "require_plan_feature", AsyncMock())
        with pytest.raises(RuntimeError, match="simulated provider timeout"):
            await start()
        assert marked == [True] and requests == [True]
        assert len(attempts) == 1

    asyncio.run(scenario())
