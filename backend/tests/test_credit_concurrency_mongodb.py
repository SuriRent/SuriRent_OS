import asyncio
import os
import re
import uuid
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException, Response
from motor.motor_asyncio import AsyncIOMotorClient


def _test_url():
    url = os.environ.get("TEST_MONGO_URL")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to a local test database")
    return url


def test_concurrent_credit_applications_cannot_spend_the_same_balance(monkeypatch):
    url = _test_url()

    async def scenario():
        import server

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_credit_test_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "_sync_plan_installments_with_invoice", AsyncMock())
        original_apply = server._apply_payment_to_invoice
        entered, release = asyncio.Event(), asyncio.Event()

        async def hold_first_application(*args, **kwargs):
            entered.set()
            await release.wait()
            return await original_apply(*args, **kwargs)

        monkeypatch.setattr(server, "_apply_payment_to_invoice", hold_first_application)
        try:
            await db.payments.insert_one({
                "id": "credit", "tenant_id": "tenant", "company_id": "company", "currency": "SRD",
                "status": "approved", "credit_remaining": 100.0,
            })
            await db.invoices.insert_many([
                {"id": invoice_id, "tenant_id": "tenant", "company_id": "company", "currency": "SRD",
                 "amount": 100.0, "paid_amount": 0.0, "status": "open"}
                for invoice_id in ("invoice-1", "invoice-2")
            ])
            first = asyncio.create_task(server._apply_tenant_credit_to_invoice("tenant", "invoice-1", "company"))
            await asyncio.wait_for(entered.wait(), timeout=10)
            try:
                with pytest.raises(HTTPException, match="Tegoed wordt verwerkt"):
                    await server._apply_tenant_credit_to_invoice("tenant", "invoice-2", "company")
                with pytest.raises(HTTPException, match="betaling wordt verwerkt"):
                    async with server._claim_invoice_changes("company", [], payment_ids=["credit"]):
                        pytest.fail("payment must remain locked")
            finally:
                release.set()
                first_result = await first
            assert first_result == 100
            invoices = await db.invoices.find({}).to_list(None)
            payment = await db.payments.find_one({"id": "credit"})
            assert sum(row["paid_amount"] for row in invoices) == 100
            assert payment["credit_remaining"] == 0
            assert len(payment["allocations"]) == 1
            assert "credit_application_claim" not in payment
            audit_actions = [event["action"] for event in payment["payment_audit"]]
            assert audit_actions == [
                "payment_credit_application_started",
                "payment_allocated",
                "payment_credit_applied",
            ]
            assert payment["payment_audit"][1]["details"]["applied"] == 100
            assert payment["payment_audit"][2]["details"]["remaining_after"] == 0
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_interrupted_credit_application_remains_locked_and_visible(monkeypatch):
    url = _test_url()

    async def scenario():
        import server

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_credit_test_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "_apply_payment_to_invoice", AsyncMock(side_effect=RuntimeError("interrupted")))
        try:
            await db.payments.insert_one({
                "id": "credit", "tenant_id": "tenant", "company_id": "company", "currency": "SRD",
                "status": "approved", "credit_remaining": 100.0,
            })
            await db.invoices.insert_one({
                "id": "invoice", "tenant_id": "tenant", "company_id": "company", "currency": "SRD",
                "amount": 100.0, "paid_amount": 0.0, "status": "open",
            })
            await db.rent_checkouts.insert_many([
                {"id": "checkout", "tenant_id": "tenant", "company_id": "company",
                 "status": "review", "provider_id": "provider-ref", "method": "mope",
                 "currency": "SRD", "amount_cents": 10000, "token_hash": "private-token-hash",
                 "payment": {"client_secret": "private-client-secret"}},
                {"id": "other", "tenant_id": "other", "company_id": "other", "status": "review"},
            ])
            with pytest.raises(HTTPException, match="vereist controle"):
                await server._apply_tenant_credit_to_invoice("tenant", "invoice", "company")
            payment = await db.payments.find_one({"id": "credit"})
            assert payment["credit_application_state"] == "review"
            assert payment["credit_application_claim"]
            assert [event["action"] for event in payment["payment_audit"]] == [
                "payment_credit_application_started",
                "payment_credit_application_review",
            ]
            result = await server.payment_review_needed(Response(), {"active_company_id": "company"})
            assert any(item["id"] == "credit" and "tegoed" in item["reason"] for item in result["items"])
            checkout = next(item for item in result["items"] if item["id"] == "checkout")
            assert checkout["provider_reference"] == "provider-ref"
            assert checkout["amount_cents"] == 10000 and checkout["currency"] == "SRD"
            assert "private" not in str(result) and "other" not in str(result)
            with pytest.raises(HTTPException, match="Tegoed wordt verwerkt"):
                await server._apply_tenant_credit_to_invoice("tenant", "invoice", "company")
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_cancelled_new_invoice_credit_remains_locked_and_immediately_visible(monkeypatch):
    url = _test_url()

    async def scenario():
        import server

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_credit_test_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "_sync_plan_installments_with_invoice", AsyncMock())
        original_apply = server._apply_payment_to_invoice
        applied = asyncio.Event()

        async def hold_after_allocation(*args, **kwargs):
            await original_apply(*args, **kwargs)
            applied.set()
            await asyncio.Event().wait()

        monkeypatch.setattr(server, "_apply_payment_to_invoice", hold_after_allocation)
        task = None
        try:
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.payments.insert_one({
                "id": "credit", "tenant_id": "tenant", "company_id": "company", "currency": "SRD",
                "status": "approved", "credit_remaining": 100.0,
            })
            invoice = {
                "id": "invoice", "tenant_id": "tenant", "company_id": "company", "currency": "SRD",
                "amount": 100.0, "paid_amount": 0.0, "status": "open",
            }
            task = asyncio.create_task(server._insert_invoice_with_credit(invoice))
            await asyncio.wait_for(applied.wait(), timeout=10)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task

            stored_invoice = await db.invoices.find_one({"id": "invoice"})
            payment = await db.payments.find_one({"id": "credit"})
            assert stored_invoice["paid_amount"] == 100
            assert stored_invoice["rent_invoice_change_state"] == "review"
            assert stored_invoice["rent_checkout_reservation"]
            assert payment["credit_remaining"] == 100
            assert payment["credit_application_state"] == "review"
            assert payment["credit_application_claim"]
            assert [event["action"] for event in payment["payment_audit"]] == [
                "payment_credit_application_started", "payment_allocated", "payment_credit_application_review",
            ]
            review = await server.payment_review_needed(Response(), {"active_company_id": "company"})
            assert {item["id"] for item in review["items"]} >= {"credit", "invoice"}
            with pytest.raises(HTTPException):
                async with server._claim_invoice_changes("company", ["invoice"]):
                    pytest.fail("invoice must remain locked")
            await db.invoices.insert_one({**invoice, "id": "other-invoice"})
            with pytest.raises(HTTPException, match="Tegoed wordt verwerkt"):
                await server._apply_tenant_credit_to_invoice("tenant", "other-invoice", "company")
            assert (await db.invoices.find_one({"id": "other-invoice"}))["paid_amount"] == 0
        finally:
            if task and not task.done():
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_payment_correction_blocks_credit_application_until_complete(monkeypatch):
    url = _test_url()

    async def scenario():
        import server

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_credit_test_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "_sync_plan_installments_with_invoice", AsyncMock())
        try:
            await db.payments.insert_one({
                "id": "credit", "tenant_id": "tenant", "company_id": "company", "currency": "SRD",
                "status": "approved", "credit_remaining": 100.0,
            })
            await db.invoices.insert_one({
                "id": "invoice", "tenant_id": "tenant", "company_id": "company", "currency": "SRD",
                "amount": 100.0, "paid_amount": 0.0, "status": "open",
            })
            async with server._claim_invoice_changes("company", [], payment_ids=["credit"]):
                with pytest.raises(HTTPException, match="Tegoed wordt verwerkt"):
                    await server._apply_tenant_credit_to_invoice("tenant", "invoice", "company")
                assert (await db.invoices.find_one({"id": "invoice"}))["paid_amount"] == 0
            assert await server._apply_tenant_credit_to_invoice("tenant", "invoice", "company") == 100
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())
