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


def test_deposit_invoice_recovery_and_credit_are_safe(monkeypatch):
    url = os.environ.get("TEST_MONGO_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        os.environ.setdefault("MONGO_URL", url)
        os.environ.setdefault("DB_NAME", "test_unused_deposit_invoice")
        os.environ.setdefault("JWT_SECRET", "test-only-deposit-invoice-secret")
        import server

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_deposit_invoice_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        notify = AsyncMock()
        monkeypatch.setattr(server, "_notify_auto_invoice_sms", notify)
        monkeypatch.setattr(server, "_sync_plan_installments_with_invoice", AsyncMock())
        user = {"active_company_id": "company", "role": "admin", "id": "admin"}

        async def paid_checkout(tenant_id, **tenant_fields):
            apt_id, checkout_id = f"apt-{tenant_id}", f"checkout-{tenant_id}"
            await db.tenants.insert_one({
                "id": tenant_id, "company_id": "company", "name": tenant_id, "apartment_id": apt_id,
                "status": "active", "deposit_required": True, "deposit_status": "pending", **tenant_fields,
            })
            await db.apartments.insert_one({
                "id": apt_id, "company_id": "company", "tenant_id": tenant_id,
                "status": "occupied", "rent_amount": 100.0, "currency": "SRD",
            })
            await deposit_checkout.reserve(
                db, company_id="company", tenant_id=tenant_id, checkout_id=checkout_id,
                method="mope", amount=100, currency="SRD", created_at="2026-01-15T00:00:00Z",
            )
            await deposit_checkout.attach_provider(
                db, company_id="company", tenant_id=tenant_id, checkout_id=checkout_id, provider_id=tenant_id,
            )
            verified = {
                "payment_request_id": tenant_id, "company_id": "company", "tenant_id": tenant_id,
                "deposit_checkout_id": checkout_id, "amount_cents": 10000, "currency": "SRD", "status": "paid",
            }
            await db.kiosk_mope_payments.insert_one({**verified, "status": "open", "booked_amount_cents": 0})
            await deposit_checkout._book_verified(
                db, client, company_id="company", tenant_id=tenant_id, checkout_id=checkout_id,
                verified=verified, created_at="2026-01-15T00:00:00Z", year=2026,
            )
            return checkout_id

        async def process(tenant_id):
            return await server._process_online_deposit_invoice("company", tenant_id, f"checkout-{tenant_id}")

        try:
            await db.company_settings.insert_one({
                "company_id": "company", "invoicing": {"mode": "fixed_day", "billing_day": 5, "payment_term_days": 14},
            })
            checkout_id = await paid_checkout("recovery")
            await db.payments.insert_one({
                "id": "credit", "company_id": "company", "tenant_id": "recovery",
                "status": "approved", "amount": 40.0, "currency": "SRD", "credit_remaining": 40.0,
                "method": "bank", "paid_at": "2025-12-01T00:00:00Z",
            })
            prepared = await server._prepare_online_deposit_invoice("company", "recovery", checkout_id)
            assert prepared["state"] == "credit_pending"
            invoice_id = prepared["invoice_id"]
            invoice = await db.invoices.find_one({"id": invoice_id})
            assert invoice["invoice_date"] == "2026-01-05" and invoice["due_date"] == "2026-01-19"
            with pytest.raises(HTTPException) as exc:
                await server.delete_tenant("recovery", user)
            assert exc.value.status_code == 409
            with pytest.raises(HTTPException) as exc:
                await server.tenant_move_out("recovery", server.MoveOutIn(move_out_date="2026-01-31"), user)
            assert exc.value.status_code == 409
            result = await process("recovery")
            assert result["state"] == "complete" and result["credit_applied"] == 40
            assert (await process("recovery"))["state"] == "complete"
            invoice = await db.invoices.find_one({"id": invoice_id})
            assert invoice["paid_amount"] == 40 and invoice["status"] == "partial"
            credit = await db.payments.find_one({"id": "credit"})
            assert credit["credit_remaining"] == 0 and len(credit["allocations"]) == 1
            assert await db.invoices.count_documents({"tenant_id": "recovery"}) == 1
            status = await deposit_checkout.status(db, company_id="company", tenant_id="recovery")
            assert status["invoice_followup"] == "complete"
            assert status["invoice_notification_followup"] == "pending"
            notify.assert_not_awaited()

            await paid_checkout("multiple-credits")
            await db.payments.insert_many([
                {"id": f"multi-credit-{i}", "company_id": "company", "tenant_id": "multiple-credits",
                 "status": "approved", "amount": amount, "currency": "SRD", "credit_remaining": amount,
                 "paid_at": f"2025-12-0{i}T00:00:00Z"}
                for i, amount in ((1, 25.0), (2, 15.0))
            ])
            result = await process("multiple-credits")
            assert result["credit_applied"] == 40
            assert (await db.invoices.find_one({"tenant_id": "multiple-credits"}))["paid_amount"] == 40
            assert await db.payments.count_documents({
                "tenant_id": "multiple-credits", "credit_remaining": 0,
            }) == 2

            for kind in ("active", "other-company", "other-tenant", "processing", "cancelled", "prior-claim", "completed"):
                tenant_id = f"linked-plan-{kind}"
                checkout_id = await paid_checkout(tenant_id)
                await db.payments.insert_one({
                    "id": f"plan-credit-{kind}", "company_id": "company", "tenant_id": tenant_id,
                    "status": "approved", "currency": "SRD", "credit_remaining": 40.0,
                    **({"credit_application_claim": "previous-attempt"} if kind == "prior-claim" else {}),
                })
                prepared = await server._prepare_online_deposit_invoice("company", tenant_id, checkout_id)
                plan = {
                    "id": f"plan-{kind}", "company_id": "other" if kind == "other-company" else "company",
                    "tenant_id": "other" if kind in {"other-company", "other-tenant"} else tenant_id,
                    "invoice_ids": [prepared["invoice_id"]],
                    "status": "cancelled" if kind == "cancelled" else "completed" if kind == "completed" else "active",
                }
                if kind == "processing":
                    plan["payment_claim_id"] = "processing"
                await db.payment_plans.insert_one(plan)
                await db.payment_plan_installments.insert_one({
                    "id": f"term-{kind}", "plan_id": plan["id"], "company_id": plan["company_id"],
                    "status": "pending", "amount": 100.0, "sequence": 1,
                })
                if kind in {"completed", "cancelled", "other-company", "other-tenant"}:
                    assert (await process(tenant_id))["credit_applied"] == 40
                    assert (await db.invoices.find_one({"id": prepared["invoice_id"]}))["paid_amount"] == 40
                elif kind == "active":
                    result = await process(tenant_id)
                    assert result["credit_applied"] == 40
                    invoice = await db.invoices.find_one({"id": prepared["invoice_id"]})
                    assert invoice["paid_amount"] == 40
                    assert (await db.payment_plans.find_one({"id": plan["id"]}))["status"] == "active"
                    term = await db.payment_plan_installments.find_one({"id": f"term-{kind}"})
                    assert term["status"] in {"pending", "paid"}
                else:
                    with pytest.raises(HTTPException) as exc:
                        await process(tenant_id)
                    assert exc.value.status_code == 502
                    invoice = await db.invoices.find_one({"id": prepared["invoice_id"]})
                    assert invoice["paid_amount"] == 0 and invoice["rent_invoice_change_state"] == "review"
                    assert invoice.get("rent_checkout_reservation")
                    payment = await db.payments.find_one({"id": f"plan-credit-{kind}"})
                    assert payment["credit_remaining"] == 40
                    assert payment.get("credit_application_claim") == ("previous-attempt" if kind == "prior-claim" else None)
                    step = (await db.tenants.find_one({"id": tenant_id}))["deposit_checkout"]["followup"]["invoice"]
                    assert step["state"] == "review"
                    assert step["reason"] == (
                        "linked_plan_before_credit" if kind in {"processing"} else "credit_unconfirmed"
                    )
                    if kind == "active":
                        report = await server.review_online_deposit(tenant_id, server.Response(), user)
                        assert report["payments"] == []
                        assert [(row["id"], row["credit_remaining"]) for row in report["positive_credit_records"]] == [
                            ("plan-credit-active", 40.0),
                        ]
                        assert report["positive_credit_records"][0]["credit_claim_present"] is False
                assert (await db.payment_plans.find_one({"id": plan["id"]}))["status"] == plan["status"]
                assert (await db.payment_plan_installments.find_one({"id": f"term-{kind}"}))["status"] == "pending"

            checkout_id = await paid_checkout("plan-without-credit")
            prepared = await server._prepare_online_deposit_invoice("company", "plan-without-credit", checkout_id)
            await db.payment_plans.insert_one({
                "id": "plan-without-credit", "company_id": "company", "tenant_id": "plan-without-credit",
                "invoice_ids": [prepared["invoice_id"]], "status": "active",
            })
            assert (await process("plan-without-credit"))["credit_applied"] == 0

            for stage in ("before-invoice", "after-invoice"):
                tenant_id = f"concurrent-plan-{stage}"
                checkout_id = await paid_checkout(tenant_id)
                await db.payments.insert_one({
                    "id": f"credit-{stage}", "company_id": "company", "tenant_id": tenant_id,
                    "status": "approved", "currency": "SRD", "credit_remaining": 40.0,
                })
                prepared = await server._prepare_online_deposit_invoice("company", tenant_id, checkout_id)
                invoice = await db.invoices.find_one({"id": prepared["invoice_id"]})
                entered, release = asyncio.Event(), asyncio.Event()
                original_invoice_apply = server._apply_payment_to_invoice

                async def pause_before_invoice(*args, **kwargs):
                    entered.set()
                    await release.wait()
                    return await original_invoice_apply(*args, **kwargs)

                class PausedPlanInvoices:
                    def __getattr__(self, attr):
                        return getattr(db.invoices, attr)

                    async def update_one(self, query, update, *args, **kwargs):
                        result = await db.invoices.update_one(query, update, *args, **kwargs)
                        if query.get("_id") == invoice["_id"] and "paid_amount" in update.get("$set", {}):
                            entered.set()
                            await release.wait()
                        return result

                class PausedPlanDatabase:
                    invoices = PausedPlanInvoices()

                    def __getattr__(self, attr):
                        return getattr(db, attr)

                if stage == "before-invoice":
                    monkeypatch.setattr(server, "_apply_payment_to_invoice", pause_before_invoice)
                else:
                    monkeypatch.setattr(server, "db", PausedPlanDatabase())
                task = asyncio.create_task(process(tenant_id))
                try:
                    await asyncio.wait_for(entered.wait(), timeout=10)
                    await db.payment_plans.insert_one({
                        "id": f"concurrent-plan-{stage}", "company_id": "company", "tenant_id": tenant_id,
                        "invoice_ids": [prepared["invoice_id"]], "status": "active",
                    })
                finally:
                    release.set()
                with pytest.raises(HTTPException) as exc:
                    await asyncio.wait_for(task, timeout=10)
                assert exc.value.status_code == 502
                assert (await db.invoices.find_one({"_id": invoice["_id"]}))["paid_amount"] == (40 if stage == "after-invoice" else 0)
                payment = await db.payments.find_one({"id": f"credit-{stage}"})
                assert payment["credit_remaining"] == 40 and payment["credit_application_state"] == "review"
                step = (await db.tenants.find_one({"id": tenant_id}))["deposit_checkout"]["followup"]["invoice"]
                assert step["state"] == "review" and step["reason"] == "credit_unconfirmed"
                assert (await db.payment_plans.find_one({"id": f"concurrent-plan-{stage}"}))["status"] == "active"
                monkeypatch.setattr(server, "_apply_payment_to_invoice", original_invoice_apply)
                monkeypatch.setattr(server, "db", db)

            await paid_checkout("duplicate-payment-id")
            prepared = await server._prepare_online_deposit_invoice(
                "company", "duplicate-payment-id", "checkout-duplicate-payment-id",
            )
            await db.payments.insert_many([
                {"id": "duplicate-credit", "company_id": "other", "tenant_id": "other",
                 "status": "approved", "currency": "SRD", "credit_remaining": 90.0,
                 "allocations": [{"invoice_id": prepared["invoice_id"], "amount": 90.0}]},
                {"id": "duplicate-credit", "company_id": "company", "tenant_id": "duplicate-payment-id",
                 "status": "approved", "currency": "SRD", "credit_remaining": 40.0},
            ])
            with pytest.raises(HTTPException) as exc:
                await process("duplicate-payment-id")
            assert exc.value.status_code == 502
            assert (await db.invoices.find_one({"id": prepared["invoice_id"]}))["paid_amount"] == 0
            assert (await db.payments.find_one({"id": "duplicate-credit", "company_id": "other"}))["credit_remaining"] == 90
            assert (await db.payments.find_one({"id": "duplicate-credit", "company_id": "company"}))["credit_remaining"] == 40
            assert (await db.tenants.find_one({"id": "duplicate-payment-id"}))["deposit_checkout"]["followup"]["invoice"]["state"] == "review"

            original_invoice_apply = server._apply_payment_to_invoice
            for change in ("tenant", "company", "currency", "balance", "status", "allocations", "replacement"):
                tenant_id = f"payment-race-{change}"
                checkout_id = await paid_checkout(tenant_id)
                await db.payments.insert_one({
                    "id": f"payment-{change}", "company_id": "company", "tenant_id": tenant_id,
                    "status": "approved", "currency": "SRD", "credit_remaining": 40.0,
                })
                credit = await db.payments.find_one({"id": f"payment-{change}"})
                prepared = await server._prepare_online_deposit_invoice("company", tenant_id, checkout_id)
                entered, release = asyncio.Event(), asyncio.Event()

                async def pause_before_credit_booking(*args, **kwargs):
                    entered.set()
                    await release.wait()
                    return await original_invoice_apply(*args, **kwargs)

                monkeypatch.setattr(server, "_apply_payment_to_invoice", pause_before_credit_booking)
                task = asyncio.create_task(process(tenant_id))
                try:
                    await asyncio.wait_for(entered.wait(), timeout=10)
                    updates = {
                        "tenant": {"tenant_id": "someone-else"},
                        "company": {"company_id": "other"},
                        "currency": {"currency": "USD"},
                        "balance": {"credit_remaining": 25.0},
                        "status": {"status": "rejected"},
                        "allocations": {"allocations": [{"invoice_id": "another", "amount": 3.0}]},
                        "replacement": {"id": "moved-payment"},
                    }
                    await db.payments.update_one({"_id": credit["_id"]}, {"$set": updates[change]})
                    if change == "replacement":
                        replacement = {**credit}
                        replacement.pop("_id")
                        await db.payments.insert_one(replacement)
                finally:
                    release.set()
                with pytest.raises(HTTPException) as exc:
                    await asyncio.wait_for(task, timeout=10)
                assert exc.value.status_code == 502
                assert (await db.invoices.find_one({"id": prepared["invoice_id"]}))["paid_amount"] == 0
                changed_credit = await db.payments.find_one({"_id": credit["_id"]})
                assert changed_credit["credit_application_state"] == "review"
                assert not any(row.get("invoice_id") == prepared["invoice_id"]
                               for row in changed_credit.get("allocations", []))
                if change == "replacement":
                    replacement = await db.payments.find_one({"id": credit["id"]})
                    assert replacement["credit_remaining"] == 40 and not replacement.get("allocations")
                tenant = await db.tenants.find_one({"id": tenant_id})
                assert tenant["deposit_checkout"]["followup"]["invoice"]["state"] == "review"
                monkeypatch.setattr(server, "_apply_payment_to_invoice", original_invoice_apply)

            for stage in ("claim", "allocation", "balance", "duplicate"):
                tenant_id = f"payment-stage-{stage}"
                checkout_id = await paid_checkout(tenant_id)
                await db.payments.insert_one({
                    "id": tenant_id, "company_id": "company", "tenant_id": tenant_id,
                    "status": "approved", "currency": "SRD", "credit_remaining": 40.0,
                })
                credit = await db.payments.find_one({"id": tenant_id})
                prepared = await server._prepare_online_deposit_invoice("company", tenant_id, checkout_id)
                invoice = await db.invoices.find_one({"id": prepared["invoice_id"]})
                entered, release = asyncio.Event(), asyncio.Event()

                class PausedPayments:
                    def __getattr__(self, attr):
                        return getattr(db.payments, attr)

                    async def find_one_and_update(self, query, update, *args, **kwargs):
                        if stage == "claim" and query.get("_id") == credit["_id"]:
                            entered.set()
                            await release.wait()
                        return await db.payments.find_one_and_update(query, update, *args, **kwargs)

                    async def update_one(self, query, update, *args, **kwargs):
                        if stage == "balance" and "credit_remaining" in update.get("$set", {}):
                            entered.set()
                            await release.wait()
                        return await db.payments.update_one(query, update, *args, **kwargs)

                class PausedInvoices:
                    def __getattr__(self, attr):
                        return getattr(db.invoices, attr)

                    async def update_one(self, query, update, *args, **kwargs):
                        result = await db.invoices.update_one(query, update, *args, **kwargs)
                        if (stage in {"allocation", "duplicate"} and query.get("_id") == invoice["_id"]
                                and "paid_amount" in update.get("$set", {})):
                            entered.set()
                            await release.wait()
                        return result

                class PausedDatabase:
                    invoices = PausedInvoices()
                    payments = PausedPayments()

                    def __getattr__(self, attr):
                        return getattr(db, attr)

                monkeypatch.setattr(server, "db", PausedDatabase())
                task = asyncio.create_task(process(tenant_id))
                try:
                    await asyncio.wait_for(entered.wait(), timeout=10)
                    if stage == "duplicate":
                        await db.payments.insert_one({
                            "id": credit["id"], "company_id": "other", "tenant_id": "other",
                            "status": "approved", "currency": "SRD", "credit_remaining": 90.0,
                        })
                    else:
                        await db.payments.update_one({"_id": credit["_id"]}, {"$set": {"tenant_id": "someone-else"}})
                finally:
                    release.set()
                with pytest.raises(HTTPException) as exc:
                    await asyncio.wait_for(task, timeout=10)
                assert exc.value.status_code == 502
                stored_invoice = await db.invoices.find_one({"_id": invoice["_id"]})
                changed_credit = await db.payments.find_one({"_id": credit["_id"]})
                assert stored_invoice["paid_amount"] == (0 if stage == "claim" else 40)
                assert changed_credit["credit_remaining"] == 40
                assert len(changed_credit.get("allocations", [])) == (1 if stage in {"balance", "duplicate"} else 0)
                if stage != "claim":
                    assert changed_credit["credit_application_state"] == "review"
                assert (await db.tenants.find_one({"id": tenant_id}))["deposit_checkout"]["followup"]["invoice"]["state"] == "review"
                monkeypatch.setattr(server, "db", db)

            await paid_checkout("before-credit-read")
            await db.payments.insert_one({
                "id": "before-credit-read", "company_id": "company", "tenant_id": "before-credit-read",
                "status": "approved", "amount": 40.0, "currency": "SRD", "credit_remaining": 40.0,
            })
            prepared = await server._prepare_online_deposit_invoice(
                "company", "before-credit-read", "checkout-before-credit-read",
            )
            original_credit_apply = server._apply_tenant_credit_to_invoice
            entered, release = asyncio.Event(), asyncio.Event()

            async def pause_before_credit_read(*args, **kwargs):
                entered.set()
                await release.wait()
                return await original_credit_apply(*args, **kwargs)

            monkeypatch.setattr(server, "_apply_tenant_credit_to_invoice", pause_before_credit_read)
            task = asyncio.create_task(process("before-credit-read"))
            try:
                await asyncio.wait_for(entered.wait(), timeout=10)
                await db.invoices.update_one(
                    {"id": prepared["invoice_id"]}, {"$set": {"amount": 20.0}},
                )
            finally:
                release.set()
            with pytest.raises(HTTPException) as exc:
                await asyncio.wait_for(task, timeout=10)
            assert exc.value.status_code == 502
            assert (await db.invoices.find_one({"id": prepared["invoice_id"]}))["paid_amount"] == 0
            credit = await db.payments.find_one({"id": "before-credit-read"})
            assert credit["credit_remaining"] == 40 and not credit.get("credit_application_claim")
            assert (await db.tenants.find_one({"id": "before-credit-read"}))["deposit_checkout"]["followup"]["invoice"]["state"] == "review"
            monkeypatch.setattr(server, "_apply_tenant_credit_to_invoice", original_credit_apply)

            original_invoice_apply = server._apply_payment_to_invoice
            for change in ("tenant", "checkout", "period", "amount", "currency", "reservation", "replacement"):
                tenant_id = f"invoice-race-{change}"
                checkout_id = await paid_checkout(tenant_id)
                await db.payments.insert_one({
                    "id": f"race-credit-{change}", "company_id": "company", "tenant_id": tenant_id,
                    "status": "approved", "amount": 40.0, "currency": "SRD", "credit_remaining": 40.0,
                })
                prepared = await server._prepare_online_deposit_invoice("company", tenant_id, checkout_id)
                invoice_id = prepared["invoice_id"]
                invoice = await db.invoices.find_one({"id": invoice_id})
                entered, release = asyncio.Event(), asyncio.Event()

                async def pause_before_invoice_write(*args, **kwargs):
                    entered.set()
                    await release.wait()
                    return await original_invoice_apply(*args, **kwargs)

                monkeypatch.setattr(server, "_apply_payment_to_invoice", pause_before_invoice_write)
                task = asyncio.create_task(process(tenant_id))
                try:
                    await asyncio.wait_for(entered.wait(), timeout=10)
                    updates = {
                        "tenant": {"tenant_id": "someone-else"},
                        "checkout": {"deposit_checkout_id": "another-checkout"},
                        "period": {"period_month": 2},
                        "amount": {"amount": 20.0},
                        "currency": {"currency": "USD"},
                        "reservation": {"rent_checkout_reservation": "another-reservation"},
                        "replacement": {"id": f"moved-{change}"},
                    }
                    await db.invoices.update_one({"_id": invoice["_id"]}, {"$set": updates[change]})
                    if change == "replacement":
                        replacement = {**invoice, "id": invoice_id, "tenant_id": "someone-else"}
                        replacement.pop("_id")
                        await db.invoices.insert_one(replacement)
                finally:
                    release.set()
                with pytest.raises(HTTPException) as exc:
                    await asyncio.wait_for(task, timeout=10)
                assert exc.value.status_code == 502
                assert (await db.invoices.find_one({"_id": invoice["_id"]}))["paid_amount"] == 0
                if change == "replacement":
                    assert (await db.invoices.find_one({"id": invoice_id}))["paid_amount"] == 0
                credit = await db.payments.find_one({"id": f"race-credit-{change}"})
                assert credit["credit_remaining"] == 40 and not credit.get("allocations")
                assert credit["credit_application_state"] == "review"
                tenant = await db.tenants.find_one({"id": tenant_id})
                assert tenant["deposit_checkout"]["followup"]["invoice"]["state"] == "review"
                monkeypatch.setattr(server, "_apply_payment_to_invoice", original_invoice_apply)

            await paid_checkout("during-invoice-write")
            await db.payments.insert_one({
                "id": "during-invoice-write", "company_id": "company", "tenant_id": "during-invoice-write",
                "status": "approved", "amount": 40.0, "currency": "SRD", "credit_remaining": 40.0,
            })
            prepared = await server._prepare_online_deposit_invoice(
                "company", "during-invoice-write", "checkout-during-invoice-write",
            )
            invoice = await db.invoices.find_one({"id": prepared["invoice_id"]})
            entered, release = asyncio.Event(), asyncio.Event()

            class PausedInvoiceWrite:
                def __getattr__(self, attr):
                    return getattr(db.invoices, attr)

                async def update_one(self, query, update, *args, **kwargs):
                    if query.get("_id") == invoice["_id"] and "paid_amount" in update.get("$set", {}):
                        entered.set()
                        await release.wait()
                    return await db.invoices.update_one(query, update, *args, **kwargs)

            class PausedInvoiceDatabase:
                invoices = PausedInvoiceWrite()

                def __getattr__(self, attr):
                    return getattr(db, attr)

            monkeypatch.setattr(server, "db", PausedInvoiceDatabase())
            task = asyncio.create_task(process("during-invoice-write"))
            try:
                await asyncio.wait_for(entered.wait(), timeout=10)
                await db.invoices.update_one({"_id": invoice["_id"]}, {"$set": {"tenant_id": "someone-else"}})
            finally:
                release.set()
            with pytest.raises(HTTPException) as exc:
                await asyncio.wait_for(task, timeout=10)
            assert exc.value.status_code == 502
            assert (await db.invoices.find_one({"_id": invoice["_id"]}))["paid_amount"] == 0
            credit = await db.payments.find_one({"id": "during-invoice-write"})
            assert credit["credit_remaining"] == 40 and not credit.get("allocations")
            assert credit["credit_application_state"] == "review"
            assert (await db.tenants.find_one({"id": "during-invoice-write"}))["deposit_checkout"]["followup"]["invoice"]["state"] == "review"
            monkeypatch.setattr(server, "db", db)

            for change in ("tenant", "company", "checkout", "apartment", "period", "archived",
                           "duplicate-id", "deposit", "tenant-apartment"):
                tenant_id = f"binding-{change}"
                checkout_id = await paid_checkout(tenant_id)
                await db.payments.insert_one({
                    "id": f"credit-{change}", "company_id": "company", "tenant_id": tenant_id,
                    "status": "approved", "amount": 40.0, "currency": "SRD", "credit_remaining": 40.0,
                    "method": "bank", "paid_at": "2025-12-01T00:00:00Z",
                })
                prepared = await server._prepare_online_deposit_invoice("company", tenant_id, checkout_id)
                invoice_id = prepared["invoice_id"]
                updates = {
                    "tenant": {"tenant_id": "someone-else"},
                    "company": {"company_id": "other-company"},
                    "checkout": {"deposit_checkout_id": "other-checkout"},
                    "apartment": {"apartment_id": "other-apartment"},
                    "period": {"period_month": 2},
                    "archived": {"archived": True},
                }
                if change in updates:
                    await db.invoices.update_one({"id": invoice_id}, {"$set": updates[change]})
                elif change == "duplicate-id":
                    await db.invoices.insert_one({
                        "id": invoice_id, "company_id": "other-company", "tenant_id": "someone-else",
                        "amount": 100.0, "paid_amount": 0.0, "status": "open",
                    })
                elif change == "deposit":
                    await db.deposits.update_one({"id": checkout_id}, {"$set": {"status": "returned"}})
                else:
                    await db.tenants.update_one({"id": tenant_id}, {"$set": {"apartment_id": "other-apartment"}})
                with pytest.raises(HTTPException) as exc:
                    await process(tenant_id)
                assert exc.value.status_code == 502
                tenant = await db.tenants.find_one({"id": tenant_id})
                assert tenant["deposit_checkout"]["followup"]["invoice"]["state"] == "review"
                assert (await db.payments.find_one({"id": f"credit-{change}"}))["credit_remaining"] == 40
                assert all(row.get("paid_amount") == 0 for row in await db.invoices.find(
                    {"id": invoice_id}, {"paid_amount": 1},
                ).to_list(None))
                assert not await db.invoices.find_one({
                    "id": invoice_id, "rent_checkout_reservation": {"$exists": True},
                })
            notify.assert_not_awaited()

            await paid_checkout("future", billing_start_period="2026-02")
            future = await process("future")
            assert future["state"] == "complete" and future["outcome"] == "not_due"
            assert await db.invoices.count_documents({"tenant_id": "future"}) == 0

            await paid_checkout("existing")
            await db.invoices.insert_one({
                "id": "existing-invoice", "company_id": "company", "tenant_id": "existing",
                "period_year": 2026, "period_month": 1, "amount": 100, "status": "open",
            })
            existing = await process("existing")
            assert existing["outcome"] == "existing" and existing["sms_state"] == "not_needed"
            assert await db.invoices.count_documents({"tenant_id": "existing"}) == 1

            await paid_checkout("duplicates")
            await db.invoices.insert_many([
                {"id": f"legacy-{index}", "company_id": "company", "tenant_id": "duplicates",
                 "period_year": 2026, "period_month": 1}
                for index in range(2)
            ])
            with pytest.raises(HTTPException) as exc:
                await process("duplicates")
            assert exc.value.status_code == 409
            tenant = await db.tenants.find_one({"id": "duplicates"})
            assert tenant["deposit_checkout"]["followup"]["invoice"]["reason"] == "multiple_period_invoices"
            assert await db.invoices.count_documents({"tenant_id": "duplicates"}) == 2

            await paid_checkout("changed")
            await db.tenants.update_one({"id": "changed"}, {"$set": {"apartment_id": "other"}})
            with pytest.raises(HTTPException) as exc:
                await process("changed")
            assert exc.value.status_code == 409
            assert await db.invoices.count_documents({"tenant_id": "changed"}) == 0

            for change in ("rent", "reassigned", "deleted"):
                tenant_id = f"apartment-{change}"
                await paid_checkout(tenant_id)
                apartment_read, continue_invoice = asyncio.Event(), asyncio.Event()

                class PausedApartments:
                    paused = False

                    def __getattr__(self, attr):
                        return getattr(db.apartments, attr)

                    async def find_one(self, query, *args, **kwargs):
                        apartment = await db.apartments.find_one(query, *args, **kwargs)
                        if query.get("id") == f"apt-{tenant_id}" and not self.paused:
                            self.paused = True
                            apartment_read.set()
                            await continue_invoice.wait()
                        return apartment

                class PausedDatabase:
                    apartments = PausedApartments()

                    def __getattr__(self, attr):
                        return getattr(db, attr)

                monkeypatch.setattr(server, "db", PausedDatabase())
                pending = asyncio.create_task(process(tenant_id))
                await asyncio.wait_for(apartment_read.wait(), timeout=5)
                if change == "rent":
                    await db.apartments.update_one(
                        {"id": f"apt-{tenant_id}"}, {"$set": {"rent_amount": 135, "currency": "USD"}},
                    )
                elif change == "reassigned":
                    await db.apartments.update_one(
                        {"id": f"apt-{tenant_id}"}, {"$set": {"tenant_id": "different"}},
                    )
                else:
                    await db.apartments.delete_one({"id": f"apt-{tenant_id}"})
                continue_invoice.set()
                if change == "rent":
                    assert (await asyncio.wait_for(pending, timeout=10))["state"] == "complete"
                    invoice = await db.invoices.find_one({"tenant_id": tenant_id})
                    assert invoice["amount"] == 135 and invoice["currency"] == "USD"
                else:
                    with pytest.raises(HTTPException) as exc:
                        await asyncio.wait_for(pending, timeout=10)
                    assert exc.value.status_code == 409
                    tenant = await db.tenants.find_one({"id": tenant_id})
                    assert tenant["deposit_checkout"]["followup"]["invoice"]["reason"] == "deposit_or_apartment_changed"
                    assert await db.invoices.count_documents({"tenant_id": tenant_id}) == 0
                monkeypatch.setattr(server, "db", db)

            await paid_checkout("rollback")

            class FailingInvoices:
                def __getattr__(self, attr):
                    return getattr(db.invoices, attr)

                async def insert_one(self, *args, **kwargs):
                    raise RuntimeError("invoice insertion failed")

            class FailingDatabase:
                invoices = FailingInvoices()

                def __getattr__(self, attr):
                    return getattr(db, attr)

            monkeypatch.setattr(server, "db", FailingDatabase())
            counter_before = (await db.counters.find_one({"_id": "invoice_2026"}))["seq"]
            with pytest.raises(RuntimeError, match="invoice insertion failed"):
                await server._prepare_online_deposit_invoice("company", "rollback", "checkout-rollback")
            tenant = await db.tenants.find_one({"id": "rollback"})
            assert tenant["deposit_checkout"]["followup"]["invoice"]["state"] == "pending"
            assert (await db.counters.find_one({"_id": "invoice_2026"}))["seq"] == counter_before
            assert await db.invoices.count_documents({"tenant_id": "rollback"}) == 0
            assert "deposit_invoice_write_version" not in await db.apartments.find_one({"id": "apt-rollback"})
            monkeypatch.setattr(server, "db", db)
            assert (await process("rollback"))["state"] == "complete"

            await paid_checkout("concurrent")
            candidate = {
                "id": "regular-concurrent", "company_id": "company", "tenant_id": "concurrent",
                "period_year": 2026, "period_month": 1, "amount": 100, "paid_amount": 0, "status": "open",
            }
            query = {key: candidate[key] for key in ("company_id", "tenant_id", "period_year", "period_month")}
            prepared, (regular, inserted) = await asyncio.gather(
                server._prepare_online_deposit_invoice("company", "concurrent", "checkout-concurrent"),
                server._insert_invoice_safely(candidate, duplicate_query=query),
            )
            assert await db.invoices.count_documents(query) == 1
            if inserted:
                assert prepared["state"] == "complete" and prepared["invoice_id"] == regular["id"]
            else:
                assert prepared["state"] == "credit_pending" and prepared["invoice_id"] == regular["id"]
            assert (await process("concurrent"))["state"] == "complete"

            await paid_checkout("during-move")
            context_ready, continue_move = asyncio.Event(), asyncio.Event()
            original_context = server._move_out_context

            async def pause_move_context(*args):
                context = await original_context(*args)
                context_ready.set()
                await continue_move.wait()
                return context

            monkeypatch.setattr(server, "_move_out_context", pause_move_context)
            move = asyncio.create_task(server.tenant_move_out(
                "during-move", server.MoveOutIn(move_out_date="2026-01-31"), user,
            ))
            await asyncio.wait_for(context_ready.wait(), timeout=5)
            assert (await process("during-move"))["state"] == "complete"
            continue_move.set()
            with pytest.raises(HTTPException) as exc:
                await asyncio.wait_for(move, timeout=5)
            assert exc.value.status_code == 409
            assert (await db.tenants.find_one({"id": "during-move"}))["status"] == "active"
            assert await db.invoices.count_documents({"tenant_id": "during-move"}) == 1
            monkeypatch.setattr(server, "_move_out_context", original_context)

            await paid_checkout("failure")
            prepared = await server._prepare_online_deposit_invoice("company", "failure", "checkout-failure")
            original_apply = server._apply_tenant_credit_to_invoice

            async def fail_after_change(*args, **kwargs):
                await db.invoices.update_one({"id": prepared["invoice_id"]}, {"$set": {"paid_amount": 1}})
                raise RuntimeError("credit result unconfirmed")

            monkeypatch.setattr(server, "_apply_tenant_credit_to_invoice", fail_after_change)
            with pytest.raises(HTTPException) as exc:
                await process("failure")
            assert exc.value.status_code == 502
            tenant = await db.tenants.find_one({"id": "failure"})
            assert tenant["deposit_checkout"]["followup"]["invoice"]["state"] == "review"
            invoice = await db.invoices.find_one({"id": prepared["invoice_id"]})
            assert invoice["rent_invoice_change_state"] == "review"
            with pytest.raises(HTTPException) as exc:
                await process("failure")
            assert exc.value.status_code == 409
            assert await db.invoices.count_documents({"tenant_id": "failure"}) == 1
            monkeypatch.setattr(server, "_apply_tenant_credit_to_invoice", original_apply)

            await paid_checkout("cancelled")
            await db.payments.insert_one({
                "id": "cancelled-credit", "company_id": "company", "tenant_id": "cancelled",
                "status": "approved", "amount": 20.0, "currency": "SRD", "credit_remaining": 20.0,
                "method": "bank", "paid_at": "2025-12-01T00:00:00Z",
            })

            async def cancel_after_credit(*args, **kwargs):
                await original_apply(*args, **kwargs)
                raise asyncio.CancelledError()

            monkeypatch.setattr(server, "_apply_tenant_credit_to_invoice", cancel_after_credit)
            with pytest.raises(asyncio.CancelledError):
                await process("cancelled")
            tenant = await db.tenants.find_one({"id": "cancelled"})
            invoice_state = tenant["deposit_checkout"]["followup"]["invoice"]
            assert invoice_state["state"] == "credit_processing"
            invoice = await db.invoices.find_one({"id": invoice_state["invoice_id"]})
            assert invoice["paid_amount"] == 20 and invoice["rent_invoice_change_state"] == "review"
            with pytest.raises(HTTPException) as exc:
                await process("cancelled")
            assert exc.value.status_code == 409
            credit = await db.payments.find_one({"id": "cancelled-credit"})
            assert credit["credit_remaining"] == 0 and len(credit["allocations"]) == 1
            monkeypatch.setattr(server, "_apply_tenant_credit_to_invoice", original_apply)

            await db.payments.insert_one({
                "id": "uncertain-credit", "company_id": "company", "tenant_id": "cancelled",
                "status": "approved", "amount": 5, "currency": "SRD", "credit_remaining": 5,
                "credit_application_invoice_id": invoice["id"], "credit_application_state": "review",
            })
            await db.payments.insert_one({
                "id": "other-company-credit", "company_id": "other", "tenant_id": "cancelled",
                "credit_application_invoice_id": invoice["id"], "client_secret": "hidden-secret",
            })
            await db.tenants.update_one(
                {"id": "cancelled"}, {"$set": {"deposit_checkout.client_secret": "hidden-secret"}},
            )
            tenant_before = await db.tenants.find_one({"id": "cancelled"})
            invoice_before = await db.invoices.find_one({"id": invoice["id"]})
            payments_before = await db.payments.find({"tenant_id": "cancelled"}).sort("id", 1).to_list(None)
            account = {"active_company_id": "company", "role": "admin"}
            monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user, lambda: account)
            async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as api:
                url_path = "/api/tenants/cancelled/online-deposit/review"
                response = await api.get(url_path)
                assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
                report = response.json()
                assert report["invoice_followup"]["state"] == "credit_processing"
                assert report["invoice"]["id"] == invoice["id"] and report["invoice"]["reserved"]
                assert {row["id"] for row in report["payments"]} == {"cancelled-credit", "uncertain-credit"}
                assert next(row for row in report["payments"] if row["id"] == "uncertain-credit")["credit_application_state"] == "review"
                assert "hidden-secret" not in response.text
                assert not report["payments_truncated"]
                account["active_company_id"] = "other"
                assert (await api.get(url_path)).status_code == 404
                account["active_company_id"] = None
                assert (await api.get(url_path)).status_code == 403
                account.update({"active_company_id": "company", "role": "admin", "staff": True})
                assert (await api.get(url_path)).status_code == 403
                account.update({"role": "medewerker", "staff": False})
                assert (await api.get(url_path)).status_code == 403
            assert await db.tenants.find_one({"id": "cancelled"}) == tenant_before
            assert await db.invoices.find_one({"id": invoice["id"]}) == invoice_before
            assert await db.payments.find({"tenant_id": "cancelled"}).sort("id", 1).to_list(None) == payments_before
            monkeypatch.delitem(server.app.dependency_overrides, server.get_current_user)

            await paid_checkout("parallel")
            entered, release = asyncio.Event(), asyncio.Event()

            async def wait_on_credit(*args, **kwargs):
                entered.set()
                await release.wait()
                return await original_apply(*args, **kwargs)

            monkeypatch.setattr(server, "_apply_tenant_credit_to_invoice", wait_on_credit)
            first = asyncio.create_task(process("parallel"))
            await asyncio.wait_for(entered.wait(), timeout=10)
            with pytest.raises(HTTPException) as exc:
                await process("parallel")
            assert exc.value.status_code == 409
            release.set()
            assert (await asyncio.wait_for(first, timeout=10))["state"] == "complete"
            assert await db.invoices.count_documents({"tenant_id": "parallel"}) == 1
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())
