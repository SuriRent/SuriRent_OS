import asyncio
import os
import re
import uuid
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from httpx import ASGITransport, AsyncClient
from motor.motor_asyncio import AsyncIOMotorClient

import deposit_checkout


def test_kiosk_online_deposit_routes_are_scoped_recoverable_and_idempotent(monkeypatch):
    url = os.environ.get("TEST_MONGO_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        os.environ.setdefault("MONGO_URL", url)
        os.environ.setdefault("DB_NAME", "test_unused_online_deposit_routes")
        os.environ.setdefault("JWT_SECRET", "test-only-online-deposit-routes-secret")
        import server
        from routes import company_mope

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_deposit_routes_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(deposit_checkout, "_check_method_available", AsyncMock())
        session = {"company_id": "company", "account_id": "employee:test"}
        checkout_id = str(uuid.uuid4())
        path = "/api/kiosk/tenants/tenant/online-deposit"
        body = {"checkout_id": checkout_id, "method": "mope", "currency": "SRD", "amount": "125.25"}
        message = AsyncMock(return_value="accepted")
        monkeypatch.setattr(server, "_notify_auto_invoice_sms", message)

        async def create_provider(cid, tenant_id, amount, currency, source, *, deposit_checkout_id, order_no):
            await db.kiosk_mope_payments.insert_one({
                "company_id": cid, "tenant_id": tenant_id, "deposit_checkout_id": deposit_checkout_id,
                "payment_request_id": "provider-id", "payment_url": "https://pay.mope.sr/payment",
                "currency": currency, "amount_cents": 12525, "booked_amount_cents": 0, "status": "open",
            })

        create = AsyncMock(side_effect=create_provider)
        monkeypatch.setattr(company_mope, "_create_request", create)
        paid = False

        async def verify(database, *, company_id, tenant_id, checkout):
            tx = await database.kiosk_mope_payments.find_one({
                "company_id": company_id, "tenant_id": tenant_id, "deposit_checkout_id": checkout["id"],
            }, {"_id": 0})
            return {**tx, "status": "paid" if paid else "pending"}

        verifier = AsyncMock(side_effect=verify)
        monkeypatch.setattr(deposit_checkout, "_verify_provider", verifier)
        try:
            await db.users.insert_one({"id": "admin", "company_id": "company", "role": "admin"})
            await db.tenants.insert_one({
                "id": "tenant", "company_id": "company", "name": "Test", "phone": "+5978888888",
                "apartment_id": "apartment", "status": "active", "deposit_required": True,
                "deposit_status": "pending",
            })
            await db.apartments.insert_one({
                "id": "apartment", "company_id": "company", "tenant_id": "tenant",
                "status": "occupied", "rent_amount": 100, "currency": "SRD",
            })
            await db.contracts.insert_one({
                "id": "contract", "company_id": "company", "tenant_id": "tenant",
                "apartment_id": "apartment", "status": "draft", "active": False,
            })
            async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as api:
                assert (await api.post(f"{path}/resume")).status_code == 401
                monkeypatch.setitem(server.app.dependency_overrides, server.get_kiosk_session, lambda: session)
                monkeypatch.delenv("ENABLE_KIOSK_ONLINE_DEPOSIT", raising=False)
                config = await api.get("/api/kiosk/online-deposit/config")
                assert config.json() == {"enabled": False} and config.headers["cache-control"] == "no-store"
                assert (await api.post(f"{path}/start", json=body)).status_code == 503
                create.assert_not_awaited()

                monkeypatch.setenv("ENABLE_KIOSK_ONLINE_DEPOSIT", "1")
                assert (await api.get("/api/kiosk/online-deposit/config")).json() == {"enabled": True}
                assert (await api.post(f"{path}/start", json={**body, "checkout_id": "invalid"})).status_code == 422
                result = await api.post(f"{path}/start", json=body)
                assert result.status_code == 200 and result.headers["cache-control"] == "no-store"
                assert result.json()["status"] == "pending"
                assert (await api.post(f"{path}/start", json=body)).json() == result.json()
                create.assert_awaited_once()
                assert (await api.post(f"{path}/start", json={**body, "checkout_id": str(uuid.uuid4())})).status_code == 409

                session["company_id"] = "other"
                assert (await api.post(f"{path}/resume")).status_code == 404
                assert (await api.post(f"{path}/book", json={"checkout_id": checkout_id})).status_code == 404
                session["company_id"] = "company"
                not_paid = await api.post(f"{path}/book", json={"checkout_id": checkout_id})
                assert not_paid.status_code == 409 and "nog niet bevestigd" in not_paid.json()["detail"]
                assert await db.deposits.count_documents({}) == 0
                message.assert_not_awaited()

                paid = True
                monkeypatch.delenv("ENABLE_KIOSK_ONLINE_DEPOSIT")
                assert (await api.post(f"{path}/start", json=body)).status_code == 503
                resumed = await api.post(f"{path}/resume")
                assert resumed.status_code == 200 and resumed.headers["cache-control"] == "no-store"
                result = await api.post(f"{path}/book", json={"checkout_id": checkout_id})
                assert result.status_code == 200 and result.headers["cache-control"] == "no-store"
                assert result.json()["deposit"]["id"] == checkout_id
                assert result.json()["invoices_created"] == 1
                assert result.json()["checkout"]["invoice_followup"] == "complete"
                assert result.json()["checkout"]["invoice_notification_followup"] == "accepted"
                assert result.json()["checkout"]["notification_followup"] == "pending"
                assert (await api.post(f"{path}/book", json={"checkout_id": checkout_id})).status_code == 200
                assert await db.deposits.count_documents({}) == 1
                assert await db.invoices.count_documents({}) == 1
                assert await db.notifications.count_documents({"company_id": "company", "user_id": "admin"}) == 1
                assert (await db.contracts.find_one({"id": "contract"}))["active"] is True
                message.assert_awaited_once()
                create.assert_awaited_once()

                for resume_tenant_id, invoice_state in (
                    ("resume-pending", "credit_pending"),
                    ("resume-processing", "credit_processing"),
                    ("resume-review", "review"),
                ):
                    resume_checkout_id = str(uuid.uuid4())
                    await db.tenants.insert_one({
                        "id": resume_tenant_id, "company_id": "company", "name": resume_tenant_id,
                        "apartment_id": f"apt-{resume_tenant_id}", "status": "active",
                        "deposit_required": True, "deposit_status": "paid", "deposit_id": resume_checkout_id,
                        "deposit_checkout": {
                            "id": resume_checkout_id, "status": "paid", "method": "mope",
                            "currency": "SRD", "amount_cents": 10000,
                            "apartment_id": f"apt-{resume_tenant_id}",
                            "deposit_id": resume_checkout_id,
                            "followup": {
                                "invoice": {"state": invoice_state, "invoice_id": f"invoice-{resume_tenant_id}",
                                            "outcome": "created", "sms_state": "pending"},
                                "notification": {"state": "pending"},
                            },
                        },
                    })
                    await db.apartments.insert_one({
                        "id": f"apt-{resume_tenant_id}", "company_id": "company",
                        "tenant_id": resume_tenant_id, "status": "occupied",
                        "rent_amount": 100, "currency": "SRD",
                    })
                    await db.deposits.insert_one({
                        "id": resume_checkout_id, "company_id": "company", "tenant_id": resume_tenant_id,
                        "deposit_checkout_id": resume_checkout_id, "status": "held",
                    })

                original_process = server._process_online_deposit_invoice
                original_notification = server._process_online_deposit_invoice_notification
                original_history = server._record_online_deposit_admin_history

                async def resume_process(cid, tenant_id, checkout_id):
                    await db.tenants.update_one(
                        {"id": tenant_id, "company_id": cid},
                        {"$set": {
                            "deposit_checkout.followup.invoice.state": "complete",
                            "deposit_checkout.followup.invoice.sms_state": "pending",
                        }},
                    )
                    return {"state": "complete"}

                process_resume = AsyncMock(side_effect=resume_process)
                notification_resume = AsyncMock(return_value="accepted")
                history_resume = AsyncMock(return_value="complete")
                monkeypatch.setattr(server, "_process_online_deposit_invoice", process_resume)
                monkeypatch.setattr(server, "_process_online_deposit_invoice_notification", notification_resume)
                monkeypatch.setattr(server, "_record_online_deposit_admin_history", history_resume)

                resume_response = await api.post("/api/kiosk/tenants/resume-pending/online-deposit/resume")
                assert resume_response.status_code == 200
                assert process_resume.await_count == 1
                assert notification_resume.await_count == 1
                assert history_resume.await_count == 1
                for unsafe_tenant_id in ("resume-processing", "resume-review"):
                    await api.post(f"/api/kiosk/tenants/{unsafe_tenant_id}/online-deposit/resume")
                assert process_resume.await_count == 1
                assert notification_resume.await_count == 1
                assert history_resume.await_count == 3
                monkeypatch.setattr(server, "_process_online_deposit_invoice", original_process)
                monkeypatch.setattr(server, "_process_online_deposit_invoice_notification", original_notification)
                monkeypatch.setattr(server, "_record_online_deposit_admin_history", original_history)

                await db.tenants.insert_one({
                    "id": "failed", "company_id": "company", "name": "Test", "phone": "+5978888888",
                    "apartment_id": "apartment-failed", "status": "active", "deposit_required": True,
                    "deposit_status": "pending",
                })
                await db.apartments.insert_one({
                    "id": "apartment-failed", "company_id": "company", "tenant_id": "failed",
                    "status": "occupied", "rent_amount": 100, "currency": "SRD",
                })
                failed_id = str(uuid.uuid4())
                failed_path = "/api/kiosk/tenants/failed/online-deposit"
                monkeypatch.setenv("ENABLE_KIOSK_ONLINE_DEPOSIT", "1")
                assert (await api.post(f"{failed_path}/start", json={**body, "checkout_id": failed_id})).status_code == 200
                original_process = server._process_online_deposit_invoice
                monkeypatch.setattr(
                    server, "_process_online_deposit_invoice", AsyncMock(side_effect=HTTPException(409, "review")),
                )
                result = await api.post(f"{failed_path}/book", json={"checkout_id": failed_id})
                assert result.status_code == 502 and "borg is geregistreerd" in result.json()["detail"].lower()
                assert (await api.post(f"{failed_path}/resume")).json()["status"] == "paid"
                monkeypatch.setattr(server, "_process_online_deposit_invoice", original_process)
                assert (await api.post(f"{failed_path}/book", json={"checkout_id": failed_id})).status_code == 200
                assert await db.deposits.count_documents({"tenant_id": "failed"}) == 1
        finally:
            monkeypatch.delitem(server.app.dependency_overrides, server.get_kiosk_session, raising=False)
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())
