import asyncio
import os
import re
import uuid

import pytest
from fastapi import HTTPException
from motor.motor_asyncio import AsyncIOMotorClient

import pos_invoice_preparation
from routes import _deps, company_mope, company_stripe, company_uni5pay


@pytest.mark.parametrize("route", ["uni-kiosk", "uni-tenant", "mope-kiosk", "mope-tenant", "stripe-kiosk"])
def test_direct_payment_guard_serializes_with_pos_and_retains_uncertain_attempt(monkeypatch, route):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_direct_regression_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(_deps, "db", db)
        entered, release = asyncio.Event(), asyncio.Event()
        state = {"uncertain": False}
        if route.startswith("uni"):
            provider, method = company_uni5pay, "_create_request"
        elif route.startswith("mope"):
            provider, method = company_mope, "_create_request"
        else:
            provider, method = company_stripe, "_create_intent"

        async def create(*args, before_provider_request, **kwargs):
            before_provider_request()
            if state["uncertain"]:
                raise RuntimeError("unconfirmed provider response")
            entered.set()
            await asyncio.wait_for(release.wait(), 10)
            return {"status": "pending"}

        monkeypatch.setattr(provider, method, create)

        async def start():
            if route.startswith("uni"):
                body = provider.PaymentRequestIn(amount=10, tenant_id="tenant", method="qr")
                return await (provider.kiosk_request(body, {"company_id": "company"})
                              if route == "uni-kiosk" else provider.tenant_request(
                                  body, {"company_id": "company", "id": "tenant"}))
            if route.startswith("mope"):
                body = provider.MopeRequestIn(amount=10, tenant_id="tenant")
                return await (provider.kiosk_mope_request(body, {"company_id": "company"})
                              if route == "mope-kiosk" else provider.tenant_mope_request(
                                  body, {"company_id": "company", "id": "tenant"}))
            body = provider.KioskIntentIn(tenant_id="tenant", amount=10, method="card")
            return await provider.kiosk_stripe_intent(body, {"company_id": "company"})

        try:
            await db.tenants.insert_one({"company_id": "company", "id": "tenant"})
            await db.invoices.insert_one({
                "company_id": "company", "tenant_id": "tenant", "id": "invoice",
                "status": "open", "amount": 100, "paid_amount": 0, "currency": "SRD",
            })
            task = asyncio.create_task(start())
            await asyncio.wait_for(entered.wait(), 10)
            with pytest.raises(HTTPException) as error:
                await pos_invoice_preparation.prepare_invoice(
                    db, company_id="company", tenant_id="tenant", invoice_id="invoice", request_id="test",
                )
            assert error.value.status_code == 409
            with pytest.raises(HTTPException) as error:
                await start()
            assert error.value.status_code == 409
            release.set()
            assert await task == {"status": "pending"}
            assert "online_rent_claim_id" not in await db.tenants.find_one({"id": "tenant"})

            state["uncertain"] = True
            with pytest.raises(HTTPException) as error:
                await start()
            assert error.value.status_code == 502 and "niet opnieuw" in error.value.detail
            assert (await db.tenants.find_one({"id": "tenant"}))["online_rent_claim_state"] == "review"
            with pytest.raises(HTTPException) as error:
                await start()
            assert error.value.status_code == 409
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())
