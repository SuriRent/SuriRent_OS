import asyncio

import pytest
from fastapi import HTTPException

from test_rent_checkout import Collection, checkout, store


@pytest.fixture
def guard_store(store, monkeypatch):
    monkeypatch.setattr(Collection, "with_options", lambda self, **kwargs: self, raising=False)
    if not hasattr(store, "pos_terminal_operations"):
        store.pos_terminal_operations = Collection()
    return store


@pytest.mark.parametrize("route", ["uni-kiosk", "uni-tenant", "mope-kiosk", "mope-tenant", "stripe-kiosk"])
def test_direct_provider_routes_allow_existing_online_claim(guard_store, monkeypatch, route):
    async def scenario():
        guard_store.tenants.rows[0].update({"online_rent_claim_id": "previous", "online_rent_claim_state": "review"})
        if route.startswith("uni"):
            provider = checkout.uni5pay
            method = "_create_request"
        elif route.startswith("mope"):
            provider = checkout.mope
            method = "_create_request"
        else:
            provider = checkout.cards
            method = "_create_intent"
        calls = []

        async def create(*args, before_provider_request, **kwargs):
            assert guard_store.tenants.rows[0]["online_rent_claim_id"] == "previous"
            before_provider_request()
            calls.append(True)
            return {"status": "pending"}

        monkeypatch.setattr(provider, method, create)
        if route.startswith("uni"):
            body = provider.PaymentRequestIn(amount=10, tenant_id="tenant-a", method="qr")
            result = await (provider.kiosk_request(body, {"company_id": "company-a"})
                            if route == "uni-kiosk" else provider.tenant_request(
                                body, {"company_id": "company-a", "id": "tenant-a"}))
        elif route.startswith("mope"):
            body = provider.MopeRequestIn(amount=10, tenant_id="tenant-a")
            result = await (provider.kiosk_mope_request(body, {"company_id": "company-a"})
                            if route == "mope-kiosk" else provider.tenant_mope_request(
                                body, {"company_id": "company-a", "id": "tenant-a"}))
        else:
            body = provider.KioskIntentIn(tenant_id="tenant-a", amount=10, method="card")
            result = await provider.kiosk_stripe_intent(body, {"company_id": "company-a"})

        assert result == {"status": "pending"}
        assert calls == [True]
        assert guard_store.tenants.rows[0]["online_rent_claim_state"] == "review"

    asyncio.run(scenario())


@pytest.mark.parametrize("provider_started", [False, True])
def test_direct_provider_failure_does_not_create_tenant_wide_block(guard_store, provider_started):
    async def scenario():
        async def create(mark_started):
            if provider_started:
                mark_started()
            raise RuntimeError("provider failed")

        if provider_started:
            with pytest.raises(HTTPException) as error:
                await checkout._start_direct_provider("company-a", "tenant-a", "uni5pay", create)
            assert error.value.status_code == 502
            assert "niet bevestigd" in error.value.detail
        else:
            with pytest.raises(RuntimeError, match="provider failed"):
                await checkout._start_direct_provider("company-a", "tenant-a", "uni5pay", create)
        assert "online_rent_claim_id" not in guard_store.tenants.rows[0]

    asyncio.run(scenario())


def test_direct_provider_can_start_when_pos_reservation_exists(guard_store):
    async def scenario():
        guard_store.invoices.rows[0]["rent_checkout_reservation"] = "pos-coordinated:pending"
        calls = []

        async def create(mark_started):
            calls.append(True)

        await checkout._start_direct_provider("company-a", "tenant-a", "uni5pay", create)
        assert calls == [True]
        assert guard_store.invoices.rows[0]["rent_checkout_reservation"] == "pos-coordinated:pending"
        assert "online_rent_claim_id" not in guard_store.tenants.rows[0]

    asyncio.run(scenario())


def test_direct_provider_still_requires_tenant_in_the_company(guard_store):
    async def scenario():
        called = False

        async def create(mark_started):
            nonlocal called
            called = True

        with pytest.raises(HTTPException) as error:
            await checkout._start_direct_provider("other-company", "tenant-a", "uni5pay", create)
        assert error.value.status_code == 404
        assert not called

    asyncio.run(scenario())
