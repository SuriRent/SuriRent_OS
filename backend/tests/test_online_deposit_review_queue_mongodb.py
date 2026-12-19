import asyncio
import os
import re
import uuid

import pytest
from httpx import ASGITransport, AsyncClient
from motor.motor_asyncio import AsyncIOMotorClient


def test_review_queue_is_scoped_read_only_and_paginated(monkeypatch):
    url = os.environ.get("TEST_MONGO_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        os.environ.setdefault("MONGO_URL", url)
        os.environ.setdefault("DB_NAME", "test_unused_deposit_review_queue")
        os.environ.setdefault("JWT_SECRET", "test-only-deposit-review-queue-secret")
        import server

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_deposit_queue_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        user = {"active_company_id": "company", "role": "admin"}

        def tenant(index, company="company", status="creating", followup=None):
            return {
                "id": f"tenant-{index}", "company_id": company, "name": f"Tenant {index}",
                "deposit_checkout": {
                    "id": f"checkout-{index}", "status": status, "method": "mope",
                    "created_at": f"2026-01-01T00:00:{int(index):02d}Z",
                    "client_secret": "hidden-secret", "followup": followup or {},
                },
            }

        try:
            await db.tenants.insert_many([
                *[tenant(str(i).zfill(2)) for i in range(26)],
                tenant("26", status="pending", followup={"invoice": {"invoice_id": "missing-invoice"}}),
                tenant("27", status="paid", followup={
                    "invoice": {"state": "credit_processing", "sms_state": "pending", "invoice_id": "invoice-27"},
                    "notification": {"history_state": "complete"},
                }),
                tenant("28", status="paid", followup={
                    "invoice": {"state": "complete", "sms_state": "accepted", "invoice_id": "invoice-28"},
                    "notification": {"history_state": "complete"},
                }),
                tenant("29", company="other"),
                tenant("30", status="unknown"),
                tenant("31", status="paid", followup={
                    "invoice": {"state": "complete", "sms_state": "review", "invoice_id": "invoice-31"},
                    "notification": {"history_state": "complete"},
                }),
            ])
            await db.tenants.update_one({"id": "tenant-01"}, {"$set": {"deposit_checkout.method": "creditcard"}})
            await db.tenants.update_one({"id": "tenant-02"}, {"$set": {"deposit_checkout.method": "uni5pay_qr"}})
            await db.tenants.update_one({"id": "tenant-03"}, {"$set": {"deposit_checkout.method": "unknown"}})
            await db.tenants.update_one({"id": "tenant-00"}, {"$set": {"deposit_checkout.provider_order_no": "prepared-order"}})
            await db.kiosk_mope_payments.insert_many([
                {"company_id": "company", "tenant_id": "tenant-00", "deposit_checkout_id": "checkout-00",
                 "payment_request_id": f"mope-{i}", "status": "open", "payment_url": "hidden-secret"}
                for i in range(3)
            ] + [
                {"company_id": "other", "tenant_id": "tenant-00", "deposit_checkout_id": "checkout-00",
                 "payment_request_id": "other-company"},
                {"company_id": "company", "tenant_id": "someone-else", "deposit_checkout_id": "checkout-00",
                 "payment_request_id": "other-tenant"},
            ])
            await db.kiosk_stripe_payments.insert_one({
                "company_id": "company", "tenant_id": "tenant-01", "deposit_checkout_id": "checkout-01",
                "payment_intent_id": "pi_test", "status": "pending", "mode": "test", "client_secret": "hidden-secret",
            })
            await db.kiosk_uni5pay_payments.insert_one({
                "company_id": "company", "tenant_id": "tenant-02", "deposit_checkout_id": "checkout-02",
                "payment_link_id": "uni-id", "status": "pending", "mode": "live", "payment_link": "hidden-secret",
            })
            await db.invoices.insert_many([
                {"id": "invoice-27", "company_id": "company", "tenant_id": "tenant-27",
                 "amount": 100, "rent_checkout_reservation": None},
                {"id": "invoice-27", "company_id": "other", "tenant_id": "other",
                 "amount": 999, "private_field": "foreign-invoice-secret"},
                {"id": "invoice-28", "company_id": "company", "tenant_id": "tenant-28", "amount": 50},
                {"id": "invoice-31", "company_id": "company", "tenant_id": "tenant-31", "amount": 80},
                {"id": "invoice-31", "company_id": "company", "tenant_id": "tenant-31", "amount": 90},
            ])
            await db.payment_plans.insert_many([
                {"id": f"plan-{i:02}", "company_id": "company", "tenant_id": "tenant-27",
                 "invoice_ids": ["invoice-27"], "status": "active", "currency": "SRD", "private_field": "hidden-secret"}
                for i in range(22)
            ] + [
                {"id": "other-company-plan", "company_id": "other", "tenant_id": "tenant-27",
                 "invoice_ids": ["invoice-27"]},
                {"id": "other-tenant-plan", "company_id": "company", "tenant_id": "other",
                 "invoice_ids": ["invoice-27"]},
                {"id": "plan-01", "company_id": "company", "tenant_id": "other",
                 "invoice_ids": ["other-invoice"]},
                {"id": "plan-00", "company_id": "other", "tenant_id": "other",
                 "invoice_ids": ["other-invoice"]},
            ])
            await db.payment_plan_installments.insert_many([
                {"plan_id": "plan-00", "company_id": "company", "sequence": i + 1,
                 "due_date": "2026-03-01", "amount": 10, "status": "pending", "private_field": "hidden-secret"}
                for i in range(22)
            ] + [
                {"plan_id": "plan-00", "company_id": "other", "sequence": 0, "status": "foreign-installment"},
                {"plan_id": "plan-00", "sequence": 0, "status": "unscoped-installment"},
                {"plan_id": "plan-01", "company_id": "company", "sequence": 1, "status": "ambiguous-installment"},
            ])
            await db.payments.insert_many([
                {"id": f"credit-{i:02}", "company_id": "company", "tenant_id": "tenant-27",
                 "status": "approved", "currency": "USD" if i == 1 else "SRD",
                 "credit_remaining": 10 + i, "paid_at": f"2026-01-{i + 1:02}T00:00:00Z",
                 "private_field": "hidden-secret",
                 **({"credit_application_claim": None, "credit_application_state": "review"} if i == 0 else {}),
                 **({"credit_application_claim": "private-claim-value"} if i == 1 else {})}
                for i in range(22)
            ] + [
                {"id": "foreign-company-credit", "company_id": "other", "tenant_id": "tenant-27",
                 "status": "approved", "currency": "SRD", "credit_remaining": 40},
                {"id": "foreign-tenant-credit", "company_id": "company", "tenant_id": "other",
                 "status": "approved", "currency": "SRD", "credit_remaining": 40},
                {"id": "pending-credit", "company_id": "company", "tenant_id": "tenant-27",
                 "status": "pending", "currency": "SRD", "credit_remaining": 40},
                {"id": "empty-credit", "company_id": "company", "tenant_id": "tenant-27",
                 "status": "approved", "currency": "SRD", "credit_remaining": 0},
            ])
            before = await db.tenants.find({}).sort("id", 1).to_list(None)
            invoices_before = await db.invoices.find({}).sort("_id", 1).to_list(None)
            payments_before = await db.payments.find({}).sort("_id", 1).to_list(None)
            plans_before = await db.payment_plans.find({}).sort("_id", 1).to_list(None)
            installments_before = await db.payment_plan_installments.find({}).sort("_id", 1).to_list(None)
            provider_before = {
                collection: await db[collection].find({}).sort("_id", 1).to_list(None)
                for collection in ("kiosk_mope_payments", "kiosk_stripe_payments", "kiosk_uni5pay_payments")
            }
            monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user, lambda: user)
            async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as api:
                path = "/api/online-deposits/review-queue"
                first = await api.get(path)
                assert first.status_code == 200 and first.headers["cache-control"] == "no-store"
                assert first.json()["offset"] == 0 and first.json()["has_more"] is True
                assert len(first.json()["items"]) == 25 and "hidden-secret" not in first.text
                second = (await api.get(path, params={"offset": 25})).json()
                assert second["offset"] == 25 and second["has_more"] is False
                assert {item["tenant_id"] for item in second["items"]} == {
                    "tenant-25", "tenant-26", "tenant-27", "tenant-30", "tenant-31",
                }
                assert (await api.get(path, params={"offset": -1})).status_code == 422
                mope_response = await api.get("/api/tenants/tenant-00/online-deposit/review")
                evidence = mope_response.json()["provider_evidence"]
                assert evidence["provider"] == "mope" and evidence["lookup_supported"]
                assert evidence["order_reference"] == "prepared-order"
                assert evidence["truncated"] and len(evidence["records"]) == 2
                assert {row["reference"] for row in evidence["records"]} <= {"mope-0", "mope-1", "mope-2"}
                assert all(value not in mope_response.text for value in ("hidden-secret", "other-company", "other-tenant"))
                for tenant_id, provider, reference in [
                    ("tenant-01", "stripe", "pi_test"), ("tenant-02", "uni5pay", "uni-id"),
                ]:
                    result = await api.get(f"/api/tenants/{tenant_id}/online-deposit/review")
                    evidence = result.json()["provider_evidence"]
                    assert evidence["provider"] == provider and evidence["records"][0]["reference"] == reference
                    assert "hidden-secret" not in result.text
                no_invoice = (await api.get("/api/tenants/tenant-04/online-deposit/review")).json()
                assert no_invoice["invoice_lookup"] == "not_linked" and no_invoice["invoice"] is None
                empty = no_invoice["provider_evidence"]
                assert empty["lookup_supported"] and empty["records"] == []
                unknown = (await api.get("/api/tenants/tenant-03/online-deposit/review")).json()["provider_evidence"]
                assert not unknown["lookup_supported"]
                plan_response = await api.get("/api/tenants/tenant-27/online-deposit/review")
                assert plan_response.status_code == 200
                assert plan_response.json()["invoice_lookup"] == "single"
                assert plan_response.json()["invoice"]["reserved"] is True
                assert "rent_checkout_reservation" not in plan_response.json()["invoice"]
                assert "foreign-invoice-secret" not in plan_response.text
                assert len(plan_response.json()["linked_plans"]) == 20
                assert plan_response.json()["linked_plans_truncated"] is True
                assert all(row["status"] == "active" for row in plan_response.json()["linked_plans"])
                assert all(value not in plan_response.text for value in ("hidden-secret", "other-company-plan", "other-tenant-plan"))
                plans = plan_response.json()["linked_plans"]
                terms = plans[0]["installments_snapshot"]
                assert plans[0]["id"] == "plan-00" and plans[0]["currency"] == "SRD"
                assert terms["status"] == "snapshot" and terms["truncated"] is True
                assert len(terms["records"]) == 20 and terms["records"][0]["sequence"] == 1
                assert plans[1]["installments_snapshot"] == {"status": "ambiguous", "records": [], "truncated": False}
                assert plans[2]["installments_snapshot"] == {"status": "snapshot", "records": [], "truncated": False}
                assert all(value not in plan_response.text for value in (
                    "foreign-installment", "unscoped-installment", "ambiguous-installment",
                ))
                credits = plan_response.json()["positive_credit_records"]
                assert len(credits) == 20 and plan_response.json()["positive_credit_records_truncated"] is True
                assert credits[0]["id"] == "credit-00" and credits[0]["credit_claim_present"] is True
                assert credits[0]["credit_application_state"] == "review"
                assert credits[1]["currency"] == "USD" and credits[1]["credit_claim_present"] is True
                assert credits[2]["credit_claim_present"] is False
                assert all(value not in plan_response.text for value in (
                    "private-claim-value", "foreign-company-credit", "foreign-tenant-credit",
                    "pending-credit", "empty-credit",
                ))
                empty_credits = (await api.get("/api/tenants/tenant-31/online-deposit/review")).json()
                assert empty_credits["invoice_lookup"] == "ambiguous" and empty_credits["invoice"] is None
                assert empty_credits["positive_credit_records"] == []
                assert empty_credits["positive_credit_records_truncated"] is False
                missing_invoice = (await api.get("/api/tenants/tenant-26/online-deposit/review")).json()
                assert missing_invoice["invoice_lookup"] == "missing" and missing_invoice["invoice"] is None
                unreserved = (await api.get("/api/tenants/tenant-28/online-deposit/review")).json()
                assert unreserved["invoice_lookup"] == "single" and unreserved["invoice"]["reserved"] is False
                user["active_company_id"] = "other"
                assert [item["tenant_id"] for item in (await api.get(path)).json()["items"]] == ["tenant-29"]
                assert (await api.get("/api/tenants/tenant-00/online-deposit/review")).status_code == 404
                user["active_company_id"] = None
                assert (await api.get(path)).status_code == 403
                user.update({"active_company_id": "company", "role": "admin", "staff": True})
                assert (await api.get(path)).status_code == 403
                user.update({"role": "medewerker", "staff": False})
                assert (await api.get(path)).status_code == 403
            assert await db.tenants.find({}).sort("id", 1).to_list(None) == before
            assert await db.invoices.find({}).sort("_id", 1).to_list(None) == invoices_before
            assert await db.payments.find({}).sort("_id", 1).to_list(None) == payments_before
            assert await db.payment_plans.find({}).sort("_id", 1).to_list(None) == plans_before
            assert await db.payment_plan_installments.find({}).sort("_id", 1).to_list(None) == installments_before
            for collection, original in provider_before.items():
                assert await db[collection].find({}).sort("_id", 1).to_list(None) == original
        finally:
            monkeypatch.delitem(server.app.dependency_overrides, server.get_current_user, raising=False)
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())
