import asyncio
import os
import re
import uuid
from unittest.mock import AsyncMock

import pytest
from httpx import ASGITransport, AsyncClient
from motor.motor_asyncio import AsyncIOMotorClient


def test_admin_invoice_preparation_is_scoped_audited_and_does_not_send(monkeypatch):
    url = os.environ.get("TEST_MONGO_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        os.environ.setdefault("MONGO_URL", url)
        os.environ.setdefault("DB_NAME", "test_unused_online_deposit_preparation")
        os.environ.setdefault("JWT_SECRET", "test-only-online-deposit-preparation-secret")
        import server

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_deposit_prepare_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        credit = AsyncMock()
        sms = AsyncMock()
        notify = AsyncMock()
        monkeypatch.setattr(server, "_apply_tenant_credit_to_invoice", credit)
        monkeypatch.setattr(server, "_process_online_deposit_invoice_notification", sms)
        monkeypatch.setattr(server, "_record_online_deposit_admin_history", notify)
        user = {"active_company_id": "company", "role": "admin", "id": "admin", "name": "Beheerder"}
        checkout_id = str(uuid.uuid4())
        path = "/api/tenants/tenant/online-deposit/prepare-invoice"
        body = {"checkout_id": checkout_id}
        try:
            await db.tenants.insert_one({
                "id": "tenant", "company_id": "company", "status": "active", "apartment_id": "apt",
                "deposit_required": True, "deposit_status": "paid", "deposit_id": checkout_id,
                "deposit_checkout": {
                    "id": checkout_id, "status": "paid", "method": "mope", "currency": "SRD",
                    "amount_cents": 10000, "apartment_id": "apt", "deposit_id": checkout_id,
                    "followup": {"invoice": {"state": "pending", "period_year": 2026, "period_month": 1},
                                 "notification": {"state": "pending"}},
                },
            })
            await db.deposits.insert_one({
                "id": checkout_id, "company_id": "company", "tenant_id": "tenant",
                "deposit_checkout_id": checkout_id, "status": "held",
            })
            await db.apartments.insert_one({
                "id": "apt", "company_id": "company", "tenant_id": "tenant", "status": "occupied",
                "rent_amount": 100, "currency": "SRD",
            })
            await db.payments.insert_one({
                "id": "credit", "company_id": "company", "tenant_id": "tenant",
                "currency": "SRD", "credit_remaining": 40, "status": "approved",
            })
            monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user, lambda: user)
            async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as api:
                user["active_company_id"] = "other"
                assert (await api.post(path, json=body)).status_code == 404
                user["active_company_id"] = None
                assert (await api.post(path, json=body)).status_code == 403
                user.update({"active_company_id": "company", "staff": True})
                assert (await api.post(path, json=body)).status_code == 403
                user.update({"staff": False, "role": "medewerker"})
                assert (await api.post(path, json=body)).status_code == 403
                user.update({"role": "admin", "id": ""})
                assert (await api.post(path, json=body)).status_code == 403
                user["id"] = "admin"
                assert (await api.post(path, json={"checkout_id": str(uuid.uuid4())})).status_code == 409
                assert (await api.post(path, json={"checkout_id": "invalid"})).status_code == 422
                await db.tenants.update_one({"id": "tenant"}, {"$set": {"deposit_checkout.status": "pending"}})
                assert (await api.post(path, json=body)).status_code == 409
                assert await db.invoices.count_documents({}) == 0
                await db.tenants.update_one({"id": "tenant"}, {"$set": {"deposit_checkout.status": "paid"}})
                responses = await asyncio.gather(api.post(path, json=body), api.post(path, json=body))
                assert all(response.status_code in {200, 409} for response in responses)
                assert any(response.status_code == 200 and response.json()["state"] == "credit_pending"
                           for response in responses)
                assert (await api.post(path, json=body)).status_code == 409
                report = await api.get("/api/tenants/tenant/online-deposit/review")
                assert report.json()["invoice_admin_preparation"]["id"] == "admin"
                assert report.json()["invoice_followup"]["state"] == "credit_pending"
                await db.tenants.update_one(
                    {"id": "tenant"}, {"$set": {"deposit_checkout.followup.invoice.state": "review"}},
                )
                assert (await api.post(path, json=body)).status_code == 409

            assert await db.invoices.count_documents({"tenant_id": "tenant"}) == 1
            assert (await db.payments.find_one({"id": "credit"}))["credit_remaining"] == 40
            assert (await db.tenants.find_one({"id": "tenant"}))["deposit_checkout"]["followup"]["invoice"]["sms_state"] == "pending"
            credit.assert_not_awaited()
            sms.assert_not_awaited()
            notify.assert_not_awaited()
        finally:
            monkeypatch.delitem(server.app.dependency_overrides, server.get_current_user, raising=False)
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())
