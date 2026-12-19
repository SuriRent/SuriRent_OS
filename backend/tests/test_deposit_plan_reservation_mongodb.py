import asyncio
import os
import re
import uuid
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI, HTTPException
from httpx import ASGITransport, AsyncClient
from motor.motor_asyncio import AsyncIOMotorClient


def test_plan_creation_and_deposit_invoice_reservations_cannot_overlap(monkeypatch):
    url = os.environ.get("TEST_MONGO_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        os.environ.setdefault("MONGO_URL", url)
        os.environ.setdefault("DB_NAME", "test_unused_deposit_plan")
        os.environ.setdefault("JWT_SECRET", "test-only-deposit-plan-secret")
        import deposit_checkout
        import server
        from payment_plans import make_router
        from routes import _deps

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_deposit_plan_{uuid.uuid4().hex}"
        db = client[name]
        entered, release = asyncio.Event(), asyncio.Event()
        pause_insert = False
        fail_installment = False

        class Plans:
            def __getattr__(self, attr):
                return getattr(db.payment_plans, attr)

            async def insert_one(self, *args, **kwargs):
                if pause_insert:
                    entered.set()
                    await release.wait()
                return await db.payment_plans.insert_one(*args, **kwargs)

        class Installments:
            def __getattr__(self, attr):
                return getattr(db.payment_plan_installments, attr)

            async def insert_one(self, *args, **kwargs):
                if fail_installment:
                    raise RuntimeError("installment write failed")
                return await db.payment_plan_installments.insert_one(*args, **kwargs)

        class Database:
            payment_plans = Plans()
            payment_plan_installments = Installments()

            def __getattr__(self, attr):
                return getattr(db, attr)

        database = Database()
        monkeypatch.setattr(server, "db", database)
        monkeypatch.setattr(server, "get_kiosk_session", AsyncMock(return_value={"company_id": "company"}))
        admin_notice = AsyncMock()
        kiosk_notice = AsyncMock()
        monkeypatch.setattr(_deps, "notify_kiosk_employees", admin_notice)
        monkeypatch.setattr(server, "_notify_company_admins", kiosk_notice)
        monkeypatch.setattr(server, "_notify_kiosk_employees", kiosk_notice)

        user = {"id": "admin", "name": "Admin", "active_company_id": "company", "role": "admin"}
        helpers = dict(server._pp_helpers)
        helpers["require_role"] = lambda *roles: lambda: user
        helpers["get_current_user"] = lambda: user
        app = FastAPI()
        app.include_router(make_router(database, helpers), prefix="/api")

        async def make_invoice(invoice_id, company="company", tenant="tenant"):
            await db.invoices.insert_one({
                "id": invoice_id, "company_id": company, "tenant_id": tenant,
                "deposit_checkout_id": f"checkout-{invoice_id}", "status": "open",
                "amount": 100.0, "paid_amount": 0.0, "currency": "SRD",
            })

        async def make_deposit_case(suffix):
            tenant_id = f"deposit-tenant-{suffix}"
            invoice_id = f"deposit-invoice-{suffix}"
            checkout_id = f"deposit-checkout-{suffix}"
            apartment_id = f"apartment-{suffix}"
            await db.tenants.insert_one({
                "id": tenant_id, "company_id": "company", "status": "active", "name": "Tenant",
                "apartment_id": apartment_id, "deposit_required": True, "deposit_status": "paid",
                "deposit_id": checkout_id, "deposit_checkout": {
                    "id": checkout_id, "status": "paid", "apartment_id": apartment_id,
                    "followup": {"invoice": {
                        "state": "credit_pending", "outcome": "created", "invoice_id": invoice_id,
                        "period_year": 2026, "period_month": 1,
                    }},
                },
            })
            await db.deposits.insert_one({
                "id": checkout_id, "deposit_checkout_id": checkout_id, "company_id": "company",
                "tenant_id": tenant_id, "status": "held",
            })
            await db.invoices.insert_one({
                "id": invoice_id, "company_id": "company", "tenant_id": tenant_id,
                "deposit_checkout_id": checkout_id, "apartment_id": apartment_id,
                "period_year": 2026, "period_month": 1, "amount": 100.0,
                "paid_amount": 0.0, "currency": "SRD", "status": "open",
            })
            await db.payments.insert_one({
                "id": f"credit-{suffix}", "company_id": "company", "tenant_id": tenant_id,
                "status": "approved", "currency": "SRD", "credit_remaining": 40.0,
            })
            return tenant_id, invoice_id, checkout_id

        async def create_plan(api, route, invoice_id, *, tenant_id="tenant", legacy=False):
            payload = {
                "tenant_id": tenant_id, "invoice_ids": [invoice_id] if invoice_id else [], "total_amount": 100,
                "num_installments": 2, "currency": "SRD", "start_date": "2026-01-01",
            }
            if legacy:
                payload.pop("invoice_ids")
                payload["invoice_id"] = invoice_id
            if route == "admin":
                response = await api.post("/api/payment-plans", json=payload)
                return response.status_code, response.json()
            try:
                body = server.KioskQuickPlanIn(**payload)
                return 200, await server.kiosk_quick_payment_plan(body, None)
            except HTTPException as error:
                return error.status_code, error.detail

        try:
            await db.tenants.insert_one({"id": "tenant", "company_id": "company", "name": "Tenant"})
            async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as api:
                for route in ("admin", "kiosk"):
                    blocked = f"blocked-{route}"
                    await make_invoice(blocked)
                    async with server._claim_invoice_changes("company", [blocked]):
                        status, _ = await create_plan(api, route, blocked, legacy=route == "kiosk")
                        assert status == 409
                        assert not await db.payment_plans.find_one({"invoice_ids": blocked})
                    assert not await db.invoices.find_one({
                        "id": blocked, "rent_checkout_reservation": {"$exists": True},
                    })

                    invoice_id = f"creating-{route}"
                    await make_invoice(invoice_id)
                    entered.clear()
                    release.clear()
                    pause_insert = True
                    task = asyncio.create_task(create_plan(api, route, invoice_id))
                    try:
                        await asyncio.wait_for(entered.wait(), timeout=10)
                        with pytest.raises(HTTPException) as exc:
                            async with server._claim_invoice_changes("company", [invoice_id]):
                                pytest.fail("deposit processing must not acquire this invoice")
                        assert exc.value.status_code == 409
                        assert not await db.payment_plans.find_one({"invoice_ids": invoice_id})
                    finally:
                        release.set()
                    status, result = await asyncio.wait_for(task, timeout=10)
                    pause_insert = False
                    assert status == 200
                    assert await db.payment_plan_installments.count_documents({"plan_id": result["id"]}) == 2
                    assert not await db.invoices.find_one({
                        "id": invoice_id, "rent_checkout_reservation": {"$exists": True},
                    })

                    tenant_id, invoice_id, checkout_id = await make_deposit_case(f"deposit-first-{route}")
                    original_credit_apply = server._apply_tenant_credit_to_invoice
                    entered.clear()
                    release.clear()

                    async def pause_deposit(*args, **kwargs):
                        entered.set()
                        await release.wait()
                        return await original_credit_apply(*args, **kwargs)

                    monkeypatch.setattr(server, "_apply_tenant_credit_to_invoice", pause_deposit)
                    deposit_task = asyncio.create_task(
                        server._process_online_deposit_invoice("company", tenant_id, checkout_id),
                    )
                    try:
                        await asyncio.wait_for(entered.wait(), timeout=10)
                        status, _ = await create_plan(api, route, invoice_id, tenant_id=tenant_id)
                        assert status == 409
                        assert not await db.payment_plans.find_one({"invoice_ids": invoice_id})
                    finally:
                        release.set()
                    assert (await asyncio.wait_for(deposit_task, timeout=10))["credit_applied"] == 40
                    monkeypatch.setattr(server, "_apply_tenant_credit_to_invoice", original_credit_apply)

                    tenant_id, invoice_id, checkout_id = await make_deposit_case(f"plan-first-{route}")
                    entered.clear()
                    release.clear()
                    pause_insert = True
                    plan_task = asyncio.create_task(create_plan(api, route, invoice_id, tenant_id=tenant_id))
                    try:
                        await asyncio.wait_for(entered.wait(), timeout=10)
                        with pytest.raises(HTTPException) as exc:
                            await server._process_online_deposit_invoice("company", tenant_id, checkout_id)
                        assert exc.value.status_code == 502
                        assert (await db.invoices.find_one({"id": invoice_id}))["paid_amount"] == 0
                        assert (await db.payments.find_one({"tenant_id": tenant_id}))["credit_remaining"] == 40
                    finally:
                        release.set()
                    status, result = await asyncio.wait_for(plan_task, timeout=10)
                    pause_insert = False
                    assert status == 200
                    assert await db.payment_plan_installments.count_documents({"plan_id": result["id"]}) == 2
                    assert (await db.tenants.find_one({"id": tenant_id}))["deposit_checkout"]["followup"]["invoice"]["state"] == "review"

                    foreign = f"foreign-{route}"
                    await make_invoice(foreign, company="other", tenant="other")
                    status, _ = await create_plan(api, route, foreign)
                    assert status == 409
                    assert not await db.payment_plans.find_one({"invoice_ids": foreign})

                    wrong_tenant = f"wrong-tenant-{route}"
                    await make_invoice(wrong_tenant, tenant="other")
                    status, _ = await create_plan(api, route, wrong_tenant)
                    assert status == 409
                    assert not await db.payment_plans.find_one({"invoice_ids": wrong_tenant})

                    duplicate = f"duplicate-{route}"
                    await make_invoice(duplicate)
                    await make_invoice(duplicate, company="other", tenant="other")
                    status, _ = await create_plan(api, route, duplicate)
                    assert status == 409
                    assert not await db.payment_plans.find_one({"invoice_ids": duplicate})

                    unavailable = f"unavailable-{route}"
                    await make_invoice(unavailable)
                    original_transactions_available = deposit_checkout.transactions_available
                    monkeypatch.setattr(deposit_checkout, "transactions_available", AsyncMock(return_value=False))
                    try:
                        status, _ = await create_plan(api, route, unavailable)
                    finally:
                        monkeypatch.setattr(deposit_checkout, "transactions_available", original_transactions_available)
                    assert status == 503
                    assert not await db.payment_plans.find_one({"invoice_ids": unavailable})
                    assert not await db.invoices.find_one({
                        "id": unavailable, "rent_checkout_reservation": {"$exists": True},
                    })

                    normal = f"normal-{route}"
                    await db.invoices.insert_one({
                        "id": normal, "company_id": "company", "tenant_id": "tenant",
                        "status": "open", "amount": 100, "paid_amount": 0,
                    })
                    status, result = await create_plan(api, route, normal)
                    assert status == 200
                    assert await db.payment_plan_installments.count_documents({"plan_id": result["id"]}) == 2
                    status, result = await create_plan(api, route, None)
                    assert status == 200
                    assert await db.payment_plan_installments.count_documents({"plan_id": result["id"]}) == 2

                    failed = f"failed-{route}"
                    await make_invoice(failed)
                    admin_notice.reset_mock()
                    kiosk_notice.reset_mock()
                    fail_installment = True
                    try:
                        status, _ = await create_plan(api, route, failed)
                    finally:
                        fail_installment = False
                    assert status == 502
                    plan = await db.payment_plans.find_one({"invoice_ids": failed})
                    assert not plan
                    invoice = await db.invoices.find_one({"id": failed})
                    assert invoice["rent_checkout_reservation"]
                    assert invoice["rent_invoice_change_state"] == "review"
                    admin_notice.assert_not_awaited()
                    kiosk_notice.assert_not_awaited()
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())
