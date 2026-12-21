import asyncio
import copy
import math
import os
import re
import uuid
from datetime import timedelta
from types import SimpleNamespace
from typing import List, Literal, Optional
from unittest.mock import AsyncMock

import pytest
from bson.int64 import Int64
from fastapi import Depends, HTTPException, Response
from httpx import ASGITransport, AsyncClient
from motor.motor_asyncio import AsyncIOMotorClient
from pydantic import BaseModel, Field
from pymongo.errors import DuplicateKeyError

from models import PaymentIn
from payment_plans import _build_pay_core
import payment_audit
from test_rent_checkout import server_function
from routes import _deps, rent_checkout as checkout


@pytest.mark.parametrize("legacy", [False, True])
def test_unconfirmed_uni5pay_start_can_be_retried_with_mongodb(monkeypatch, legacy):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"rent_start_retry_{uuid.uuid4().hex}"
        db = client[name]
        token, now = "a" * 32, checkout._now()
        invoice = {
            "id": "invoice", "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
            "amount": 100, "paid_amount": 0, "status": "open", "invoice_number": "F001",
            "period_month": 1, "period_year": 2026, "rent_checkout_reservation": "old-attempt",
        }
        link = {
            "id": "checkout", "token_hash": checkout._hash(token), "status": "review",
            "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
            "invoice_ids": ["invoice"], "selected_invoice_ids": ["invoice"],
            "invoice_snapshot": [{**invoice, "remaining_amount": 100}],
            "amount_cents": 10000, "attempt_id": "old-attempt", "method": "uni5pay_link",
            "created_at": now, "attempted_at": now, "expires_at": now + timedelta(days=1),
        }
        if not legacy:
            link.update({"review_reason": "provider_start_unconfirmed", "provider_order_no": "old-order"})
        monkeypatch.setattr(_deps, "db", db)
        monkeypatch.setattr(_deps, "enrich_rent_invoices", AsyncMock(
            side_effect=lambda rows: [{**row, "remaining_amount": row["amount"] - row["paid_amount"]} for row in rows],
        ))
        monkeypatch.setattr(checkout, "_methods", AsyncMock(return_value=[{"id": "uni5pay_link", "label": "Uni5Pay+"}]))
        monkeypatch.setattr(checkout, "_origin", lambda: "https://app.example.test")
        monkeypatch.setattr(checkout.uni5pay, "_create_request", AsyncMock(return_value={
            "id": "provider-new", "payment_link": "https://payment.uni5pay.sr/new",
        }))
        try:
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.companies.insert_one({"id": "company", "name": "Test"})
            await db.invoices.insert_one(invoice)
            await db.rent_checkouts.insert_one(link)
            assert (await checkout.checkout(token, Response()))["can_start_new_payment"]
            outcomes = await asyncio.gather(
                checkout.new_payment(token, Response()), checkout.new_payment(token, Response()),
                return_exceptions=True,
            )
            assert any(isinstance(result, dict) and result["status"] == "open" for result in outcomes)
            stored = await db.rent_checkouts.find_one({"id": "checkout"}, {"_id": 0})
            assert len(stored["superseded_attempts"]) == 1
            assert stored["superseded_attempts"][0]["status"] == "review"
            history = await db.online_rent_review_history.find_one({
                "_id.claim_id": "checkout-attempt:old-attempt",
            })
            assert history["provider_reference"] == (None if legacy else "old-order")
            result = await checkout.start_payment(
                token, checkout.StartIn(method="uni5pay_link", invoice_ids=["invoice"]), Response(),
            )
            assert result["status"] == "pending"
            stored = await db.rent_checkouts.find_one({"id": "checkout"}, {"_id": 0})
            assert stored["provider_id"] == "provider-new"
            assert stored["superseded_attempts"][0]["attempt_id"] == "old-attempt"
            assert (await db.invoices.find_one({"id": "invoice"}))["rent_checkout_reservation"] == stored["attempt_id"]
            assert await db.payments.count_documents({}) == 0
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_pos_reserved_invoice_does_not_block_online_start_mongodb(monkeypatch):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"rent_pos_parallel_start_{uuid.uuid4().hex}"
        db = client[name]
        token, now = "b" * 32, checkout._now()
        monkeypatch.setattr(_deps, "db", db)
        monkeypatch.setattr(_deps, "enrich_rent_invoices", AsyncMock(
            side_effect=lambda rows: [{**row, "remaining_amount": row["amount"] - row["paid_amount"]} for row in rows],
        ))
        monkeypatch.setattr(checkout, "_methods", AsyncMock(return_value=[{"id": "mope", "label": "Mopé"}]))
        monkeypatch.setattr(checkout, "_origin", lambda: "https://app.example.test")
        monkeypatch.setattr(checkout, "_summary", AsyncMock(side_effect=lambda link: link))
        provider = AsyncMock(return_value={"payment_id": "provider-a", "url": "https://pay.example.test/a"})
        monkeypatch.setattr(checkout.mope, "_create_request", provider)
        try:
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.rent_checkouts.insert_one({
                "id": "checkout", "token_hash": checkout._hash(token), "status": "open",
                "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                "invoice_ids": ["invoice"], "invoice_snapshot": [], "amount_cents": 10000,
                "created_at": now, "expires_at": now + timedelta(days=1),
            })
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                "amount": 100, "paid_amount": 0, "status": "open",
                "rent_checkout_reservation": "pos-coordinated:active",
            })
            await db.pos_terminal_operations.insert_one({
                "_id": "pos-operation", "company_id": "company", "tenant_id": "tenant",
                "obligation_kind": "invoice", "obligation_id": "invoice",
                "state": "coordinated_not_dispatchable",
            })
            await db.companies.insert_one({"id": "company", "name": "Test"})
            result = await checkout.start_payment(
                token, checkout.StartIn(method="mope", invoice_ids=["invoice"]), Response(),
            )
            assert result["status"] == "pending"
            provider.assert_awaited_once()
            stored = await db.rent_checkouts.find_one({"id": "checkout"}, {"_id": 0})
            assert stored["pos_invoice_ids"] == ["invoice"]
            context = {
                "Optional": Optional, "List": List, "PaymentIn": PaymentIn, "db": db,
                "HTTPException": HTTPException, "asyncio": asyncio,
                "_next_receipt_number": AsyncMock(return_value="B001"),
                "new_id": lambda: uuid.uuid4().hex,
                "iso": lambda date: date.isoformat(),
                "now_utc": checkout._now,
                "_allocate_payment_to_invoices": AsyncMock(),
            }
            context["_create_payment_doc"] = server_function("_create_payment_doc", context)
            book = server_function("_book_rent_checkout", context)
            payment = await book(stored)
            assert payment["status"] == "allocation_review"
            assert payment["allocation_review_reason"] == "rent_invoice_reserved_by_other_payment"
            assert payment["amount"] == 100
            assert await db.payments.count_documents({"rent_checkout_id": stored["attempt_id"]}) == 1
            invoice = await db.invoices.find_one({"id": "invoice"}, {"_id": 0})
            assert invoice["rent_checkout_reservation"] == "pos-coordinated:active"
            assert invoice["paid_amount"] == 0
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("method,case", [
    ("mope", "poll"), ("uni5pay_link", "active"), ("uni5pay_link", "concurrent"), ("creditcard", "concurrent"),
    ("ideal", "concurrent"), ("mope", "duplicate"), ("mope", "incomplete"),
    ("mope", "wrong-provider"), ("mope", "locked"), ("mope", "changed-checkout"),
    ("mope", "unmarked-duplicate"), ("mope", "ambiguous"), ("mope", "release-error"),
    ("mope", "before-checkpoint"),
])
def test_interrupted_completed_booking_is_finished_only_with_matching_receipt(monkeypatch, method, case):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"rent_completed_booking_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(_deps, "db", db)
        link = {
            "id": "checkout", "company_id": "company", "tenant_id": "tenant", "status": "pending",
            "attempt_id": "attempt", "provider_id": "provider", "method": method, "currency": "SRD",
            "amount_cents": 10000, "invoice_ids": ["invoice"], "selected_invoice_ids": ["invoice"],
        }
        reference = {
            "mope": "mope_payment_request_id", "uni5pay_link": "uni5pay_transaction_id",
            "creditcard": "stripe_payment_intent_id", "ideal": "stripe_payment_intent_id",
        }[method]

        async def booking(_link):
            receipt = {
                "id": "payment", "company_id": "company", "tenant_id": "tenant",
                "rent_checkout_id": "attempt", "receipt_number": "receipt", "status": "approved",
                "currency": "SRD", "method": method, "category": "huur", "amount": 100,
                "invoice_ids": ["invoice"], "allocations": [{"invoice_id": "invoice", "amount": 100}],
                reference: "provider",
            }
            if case == "duplicate":
                receipt["allocations"][0]["amount"] = 60
                receipt.update({"duplicate_receipt_amount": 40, "duplicate_receipt_state": "review"})
            await db.payments.insert_one(receipt)
            if case == "before-checkpoint":
                raise asyncio.CancelledError
            return {"id": "payment", "receipt_number": "receipt"}

        monkeypatch.setattr(checkout, "_provider_tx", AsyncMock(return_value={
            "status": "paid", "amount_cents": 10000, "amount": 100, "original_amount": 100, "currency": "SRD",
        }))
        monkeypatch.setattr(checkout.mope, "consume_mope_payment", AsyncMock())
        monkeypatch.setattr(checkout.uni5pay, "consume_uni5pay_payment", AsyncMock())
        monkeypatch.setattr(_deps, "book_rent_checkout", AsyncMock(side_effect=booking))
        monkeypatch.setattr(checkout, "_publish_paid", AsyncMock())
        monkeypatch.setattr(checkout, "_check_review_providers", AsyncMock())
        finish = checkout._finish_online_booking
        entered, resume = asyncio.Event(), asyncio.Event()
        task = None
        try:
            await db.rent_checkouts.insert_one(link.copy())
            await db.invoices.insert_many([
                {"id": "invoice", "company_id": "company", "tenant_id": "tenant",
                 "rent_checkout_reservation": "attempt"},
                {"id": "invoice", "company_id": "other", "tenant_id": "tenant",
                 "rent_checkout_reservation": "attempt"},
            ])
            if method in {"creditcard", "ideal"}:
                await db.kiosk_stripe_payments.insert_one({
                    "payment_intent_id": "provider", "company_id": "company",
                    "tenant_id": "tenant", "consumed": False,
                })
            if case == "active":
                async def wait_for_background(current):
                    entered.set()
                    await asyncio.wait_for(resume.wait(), 10)
                    return await finish(current)
                monkeypatch.setattr(checkout, "_finish_online_booking", wait_for_background)
                task = asyncio.create_task(checkout._sync(link, force=True))
                await asyncio.wait_for(entered.wait(), 10)
            else:
                monkeypatch.setattr(checkout, "_finish_online_booking", AsyncMock(side_effect=asyncio.CancelledError))
                with pytest.raises(asyncio.CancelledError):
                    await checkout._sync(link, force=True)
            checkpoint = await db.rent_checkouts.find_one({"id": "checkout"}, {"_id": 0})
            if case == "before-checkpoint":
                assert "online_booking_completion" not in checkpoint
                await db.rent_checkouts.update_one(
                    {"id": "checkout"}, {"$set": {"attempted_at": checkout._now() - timedelta(minutes=11)}},
                )
                monkeypatch.setattr(checkout, "_finish_online_booking", finish)
                with monkeypatch.context() as poll_patch:
                    poll_patch.setattr(checkout.asyncio, "sleep", AsyncMock(side_effect=asyncio.CancelledError))
                    with pytest.raises(asyncio.CancelledError):
                        await checkout.poll_pending()
                assert (await db.rent_checkouts.find_one({"id": "checkout"}))["status"] == "review"
                assert (await db.invoices.find_one({"company_id": "company"}))["rent_checkout_reservation"] == "attempt"
                checkout._check_review_providers.assert_awaited_once()
                _deps.book_rent_checkout.assert_awaited_once()
                return
            assert checkpoint["online_booking_completion"]["payment_id"] == "payment"
            assert (await db.invoices.find_one({"company_id": "company"}))["rent_checkout_reservation"] == "attempt"
            monkeypatch.setattr(checkout, "_finish_online_booking", finish)
            if case == "incomplete":
                await db.payments.update_one({"id": "payment"}, {"$set": {"allocations": []}})
            elif case == "unmarked-duplicate":
                await db.payments.update_one({"id": "payment"}, {"$set": {
                    "allocations": [{"invoice_id": "invoice", "amount": 60}], "duplicate_receipt_amount": 40,
                }})
            elif case == "wrong-provider":
                await db.payments.update_one({"id": "payment"}, {"$set": {reference: "other"}})
            elif case == "locked":
                await db.payments.update_one({"id": "payment"}, {"$set": {"credit_application_claim": "other"}})
            elif case == "ambiguous":
                duplicate = await db.payments.find_one({"id": "payment"}, {"_id": 0})
                await db.payments.insert_one(duplicate)
            elif case == "changed-checkout":
                await db.rent_checkouts.update_one(
                    {"id": "checkout"}, {"$set": {"review_reason": "different_reason"}},
                )
            elif case == "release-error":
                original_release = checkout._release_attempt_reservations
                async def failed_release(*args, **kwargs):
                    await original_release(*args, **kwargs)
                    raise RuntimeError("release interrupted")
                monkeypatch.setattr(checkout, "_release_attempt_reservations", failed_release)
            if case in {"poll", "active"}:
                await db.rent_checkouts.update_one(
                    {"id": "checkout"}, {"$set": {"attempted_at": checkout._now() - timedelta(minutes=11)}},
                )
                with monkeypatch.context() as poll_patch:
                    poll_patch.setattr(checkout.asyncio, "sleep", AsyncMock(side_effect=asyncio.CancelledError))
                    with pytest.raises(asyncio.CancelledError):
                        await checkout.poll_pending()
                if task:
                    resume.set()
                    assert (await asyncio.wait_for(task, 10))["status"] == "paid"
            elif case == "concurrent":
                result = await asyncio.gather(finish(checkpoint), finish(copy.deepcopy(checkpoint)))
                assert sorted(result) == [False, True]
                assert not await finish(checkpoint)
            elif case == "duplicate":
                assert await finish(checkpoint)
            elif case == "changed-checkout":
                assert not await finish(checkpoint)
            elif case == "release-error":
                with pytest.raises(RuntimeError, match="release interrupted"):
                    await finish(checkpoint)
            else:
                with pytest.raises(RuntimeError, match="komt niet overeen"):
                    await finish(checkpoint)
            saved = await db.rent_checkouts.find_one({"id": "checkout"})
            invoice = await db.invoices.find_one({"company_id": "company"})
            payment = await db.payments.find_one({"id": "payment"})
            if case in {"poll", "active", "concurrent", "duplicate"}:
                assert saved["status"] == "paid" and saved["payment_id"] == "payment"
                assert "online_booking_completion" not in saved and "online_booking_run_id" not in saved
                assert "rent_checkout_reservation" not in invoice
                assert "rent_checkout_finalized_at" in payment
                if case == "duplicate":
                    assert payment["duplicate_receipt_state"] == "review"
            else:
                assert saved["status"] == "processing"
                assert invoice["rent_checkout_reservation"] == "attempt"
                assert "rent_checkout_finalized_at" not in payment
            assert (await db.invoices.find_one({"company_id": "other"}))["rent_checkout_reservation"] == "attempt"
            _deps.book_rent_checkout.assert_awaited_once()
            assert await db.payments.count_documents({"id": "payment"}) == (2 if case == "ambiguous" else 1)
        finally:
            resume.set()
            if task and not task.done():
                await asyncio.gather(task, return_exceptions=True)
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("pause_at", ["booking", "release"])
def test_slow_online_booking_finishes_after_real_background_review(monkeypatch, pause_at):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"rent_slow_booking_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(_deps, "db", db)
        link = {
            "id": "checkout", "company_id": "company", "tenant_id": "tenant", "status": "pending",
            "attempt_id": "attempt", "provider_id": "provider", "method": "mope", "currency": "SRD",
            "amount_cents": 10000, "invoice_ids": ["invoice"], "selected_invoice_ids": ["invoice"],
        }
        entered, resume = asyncio.Event(), asyncio.Event()
        original_release = checkout._release_invoices

        async def booking(_link):
            if pause_at == "booking":
                entered.set()
                await asyncio.wait_for(resume.wait(), 10)
            return {"id": "payment", "receipt_number": "receipt"}

        async def release(link_to_release):
            if pause_at == "release":
                entered.set()
                await asyncio.wait_for(resume.wait(), 10)
            await original_release(link_to_release)

        monkeypatch.setattr(checkout, "_provider_tx", AsyncMock(return_value={
            "status": "paid", "amount_cents": 10000, "currency": "SRD",
        }))
        monkeypatch.setattr(checkout.mope, "consume_mope_payment", AsyncMock())
        monkeypatch.setattr(_deps, "book_rent_checkout", AsyncMock(side_effect=booking))
        monkeypatch.setattr(checkout, "_release_invoices", release)
        monkeypatch.setattr(checkout, "_check_review_providers", AsyncMock())
        monkeypatch.setattr(checkout, "_publish_paid", AsyncMock())
        monkeypatch.setattr(checkout, "transactions_available", AsyncMock(return_value=False))
        task = None
        try:
            await db.rent_checkouts.insert_one(link.copy())
            await db.invoices.insert_many([
                {"id": "invoice", "company_id": "company", "tenant_id": "tenant",
                 "rent_checkout_reservation": "attempt"},
                {"id": "invoice", "company_id": "other", "tenant_id": "tenant",
                 "rent_checkout_reservation": "attempt"},
            ])
            task = asyncio.create_task(checkout._sync(link, force=True))
            await asyncio.wait_for(entered.wait(), 10)
            await db.rent_checkouts.update_one(
                {"id": "checkout"}, {"$set": {"attempted_at": checkout._now() - timedelta(minutes=11)}},
            )
            with monkeypatch.context() as poll_patch:
                poll_patch.setattr(checkout.asyncio, "sleep", AsyncMock(side_effect=asyncio.CancelledError))
                with pytest.raises(asyncio.CancelledError):
                    await checkout.poll_pending()
            review = await db.rent_checkouts.find_one({"id": "checkout"})
            assert review["status"] == "review"
            assert review["review_reason"] == "online_booking_processing"
            assert (await checkout._sync(link, force=True))["status"] == "review"
            resume.set()
            assert (await asyncio.wait_for(task, 10))["status"] == "paid"
            saved = await db.rent_checkouts.find_one({"id": "checkout"})
            assert saved["status"] == "paid" and saved["payment_id"] == "payment"
            assert "online_booking_run_id" not in saved and "review_reason" not in saved
            assert "rent_checkout_reservation" not in await db.invoices.find_one({"company_id": "company"})
            assert (await db.invoices.find_one({"company_id": "other"}))["rent_checkout_reservation"] == "attempt"
            _deps.book_rent_checkout.assert_awaited_once()
        finally:
            resume.set()
            if task and not task.done():
                await asyncio.gather(task, return_exceptions=True)
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_direct_online_start_can_overlap_cash_claim(monkeypatch):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_cash_online_race_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(_deps, "db", db)
        try:
            await db.tenants.insert_many([
                {"id": f"tenant-{i}", "company_id": "company"} for i in range(10)
            ] + [{"id": "tenant-0", "company_id": "other"}])

            for i in range(10):
                tenant_id = f"tenant-{i}"
                release = asyncio.Event()
                entered_cash, entered_online = asyncio.Event(), asyncio.Event()
                body = PaymentIn(tenant_id=tenant_id, amount=40, method="contant", currency="SRD",
                                 acknowledge_online_payment_risk=True)

                async def cash():
                    try:
                        async with checkout.cash_payment_claims(body, "company"):
                            entered_cash.set()
                            await asyncio.wait_for(release.wait(), 10)
                        return "cash"
                    except HTTPException as error:
                        assert error.status_code == 409
                        return None

                async def online():
                    async def start(mark):
                        mark()
                        entered_online.set()
                        await asyncio.wait_for(release.wait(), 10)
                        return "online"
                    try:
                        return await checkout._start_direct_provider("company", tenant_id, "uni5pay", start)
                    except HTTPException as error:
                        assert error.status_code == 409
                        return None

                tasks = [asyncio.create_task(cash()), asyncio.create_task(online())]
                try:
                    await asyncio.wait_for(asyncio.gather(entered_cash.wait(), entered_online.wait()), 10)
                finally:
                    release.set()
                    results = await asyncio.gather(*tasks, return_exceptions=True)
                assert sorted(results) == ["cash", "online"]
                tenant = await db.tenants.find_one({"id": tenant_id, "company_id": "company"})
                assert "cash_rent_claim_id" not in tenant and "online_rent_claim_id" not in tenant

            async with checkout._online_rent_start_claim({"tenant_id": "tenant-0", "company_id": "company"}):
                other = PaymentIn(tenant_id="tenant-0", amount=40, method="contant", currency="SRD")
                async with checkout.cash_payment_claims(other, "other"):
                    pass
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_pos_review_metadata_is_scoped_and_handles_mongodb_int64():
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_pos_review_test_{uuid.uuid4().hex}"
        db = client[name]
        try:
            await db.invoices.insert_many([
                {"id": "invoice", "company_id": "company", "tenant_id": "tenant", "invoice_number": "F-1"},
                {"id": "invoice", "company_id": "other", "tenant_id": "other-tenant", "invoice_number": "OTHER"},
                {"id": "duplicate", "company_id": "company", "tenant_id": "tenant", "invoice_number": "F-2"},
                {"id": "duplicate", "company_id": "company", "tenant_id": "tenant-2", "invoice_number": "F-3"},
            ])
            await db.pos_terminal_operations.insert_many([
                {"_id": "operation", "company_id": "company", "mode": "live", "state": "review",
                 "obligation_kind": "invoice", "obligation_id": "invoice", "amount_cents": Int64(3000000001),
                 "currency": "SRD", "transaction_id": "secret-transaction"},
                {"_id": "duplicate", "company_id": "company", "mode": "live", "state": "review",
                 "obligation_kind": "invoice", "obligation_id": "duplicate"},
                {"_id": "other", "company_id": "other", "mode": "live", "state": "review"},
            ])
            context = {
                "db": db, "HTTPException": HTTPException, "Response": Response, "Depends": Depends,
                "get_current_user": lambda: None, "company_id_of": server_function("company_id_of", {"Optional": Optional}),
                "iso": lambda date: date.isoformat(), "now_utc": checkout._now, "timedelta": timedelta,
            }
            overview = server_function("payment_review_needed", context)
            result = await overview(Response(), {"active_company_id": "company", "role": "admin"})
            pos = {row["id"]: row for row in result["items"] if row["kind"] == "pos-opdracht"}
            assert set(pos) == {"operation", "duplicate"}
            assert pos["operation"]["amount_cents"] == 3000000001
            assert pos["operation"]["possible_invoice_number"] == "F-1"
            assert pos["operation"]["possible_tenant_id"] == "tenant"
            assert "possible_invoice_number" not in pos["duplicate"]
            assert "possible_tenant_id" not in pos["duplicate"]
            assert "secret-transaction" not in str(result) and "other-tenant" not in str(result)
            staff = await overview(Response(), {"active_company_id": "company", "role": "admin", "staff": True})
            assert not any(row["kind"] == "pos-opdracht" for row in staff["items"])
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_legacy_pos_serializes_with_cash_and_online_starts(monkeypatch):
    import pos_payment_dispatch as dispatch

    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"pos_cash_online_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(_deps, "db", db)
        tenants = ["legacy-first", "selected-first", "cancelled", "other", *[f"{mode}-{index}"
                   for mode in ("cash", "selected", "online") for index in range(4)]]
        try:
            await db.pos_live_connectors.insert_one({
                "_id": "connector", "company_id": "company", "mode": "live",
                "status": "active", "device_hash": "a" * 64,
            })
            await db.tenants.insert_many([{"id": tenant, "company_id": "company"} for tenant in tenants])
            await db.invoices.insert_many([
                {"id": tenant, "company_id": "company", "tenant_id": tenant, "status": "open",
                 "currency": "SRD", "amount": 100, "paid_amount": 0}
                for tenant in tenants
            ])
            await db.invoices.insert_one({
                "id": "legacy-first-other", "company_id": "company", "tenant_id": "legacy-first",
                "status": "open", "currency": "SRD", "amount": 100, "paid_amount": 0,
            })

            async def reserve(tenant):
                return await dispatch.reserve(
                    db, company_id="company", obligation_kind="other", obligation_id=tenant,
                    connector_id="connector", amount_cents=10000, currency="SRD",
                )

            def cash(tenant, selected=False, invoice_id=None):
                return PaymentIn(tenant_id=tenant, amount=20, currency="SRD", method="contant",
                                 invoice_ids=[invoice_id or tenant] if selected else [])

            async def claim(tenant, mode, finished=None):
                if mode in ("cash", "selected"):
                    async with checkout.cash_payment_claims(cash(tenant, mode == "selected"), "company"):
                        if finished is not None:
                            await asyncio.wait_for(finished.wait(), 10)
                else:
                    async with checkout._online_rent_start_claim({"tenant_id": tenant, "company_id": "company"}):
                        if finished is not None:
                            await asyncio.wait_for(finished.wait(), 10)

            await reserve("legacy-first")
            for mode in ("cash", "selected", "online"):
                with pytest.raises(HTTPException) as error:
                    await claim("legacy-first", mode)
                assert error.value.status_code == 409
            assert "cash_rent_claim_id" not in await db.tenants.find_one({"id": "legacy-first"})
            assert "online_rent_claim_id" not in await db.tenants.find_one({"id": "legacy-first"})
            with pytest.raises(HTTPException) as error:
                async with checkout.cash_payment_claims(cash("legacy-first", True, "legacy-first-other"), "company"):
                    pytest.fail("A legacy POS operation must block another selected invoice of the same tenant")
            assert error.value.status_code == 409
            assert "rent_checkout_reservation" not in await db.invoices.find_one({"id": "legacy-first-other"})
            async with checkout.cash_payment_claims(cash("selected-first", True), "company"):
                with pytest.raises(HTTPException) as error:
                    await reserve("selected-first")
                assert error.value.status_code == 409
            assert "cash_rent_claim_id" not in await db.tenants.find_one({"id": "selected-first"})
            await claim("other", "cash")
            await claim("other", "selected")
            await claim("other", "online")

            await dispatch.reserve_coordinated_invoice(
                db, company_id="company", tenant_id="cancelled", invoice_id="cancelled", connector_id="connector",
            )
            await dispatch.cancel_coordinated_invoice(
                db, company_id="company", tenant_id="cancelled", invoice_id="cancelled", actor_id="admin",
            )
            for mode in ("cash", "selected", "online"):
                await claim("cancelled", mode)

            async def reject_cancelled():
                for mode in ("cash", "selected", "online"):
                    with pytest.raises(HTTPException) as error:
                        await claim("cancelled", mode)
                    assert error.value.status_code == 409
                tenant = await db.tenants.find_one({"id": "cancelled", "company_id": "company"})
                assert "cash_rent_claim_id" not in tenant and "online_rent_claim_id" not in tenant

            guard = await db.pos_obligation_guards.find_one({"company_id": "company", "obligation_id": "cancelled"})
            await db.pos_obligation_guards.delete_one({"_id": guard["_id"]})
            await reject_cancelled()
            await db.pos_obligation_guards.insert_one(guard)
            replacement = "0" * 32 if guard["generation"] != "0" * 32 else "1" * 32
            await db.pos_obligation_guards.update_one({"_id": guard["_id"]}, {"$set": {"generation": replacement}})
            await reject_cancelled()
            await db.pos_obligation_guards.update_one({"_id": guard["_id"]}, {"$set": {"generation": "invalid"}})
            await reject_cancelled()
            await db.pos_obligation_guards.update_one({"_id": guard["_id"]}, {"$set": {"generation": guard["generation"]}})
            await db.pos_obligation_guards.update_one({"_id": guard["_id"]}, {"$set": {"company_id": "other-company"}})
            await reject_cancelled()
            await db.pos_obligation_guards.update_one({"_id": guard["_id"]}, {"$set": {"company_id": "company"}})
            operation = await db.pos_terminal_operations.find_one({"company_id": "company", "obligation_id": "cancelled"})
            await db.invoices.update_one(
                {"company_id": "company", "id": "cancelled"},
                {"$set": {"rent_checkout_reservation": operation["cancelled_invoice_reservation"]}},
            )
            await reject_cancelled()
            await db.invoices.update_one(
                {"company_id": "company", "id": "cancelled"}, {"$unset": {"rent_checkout_reservation": ""}},
            )
            duplicate_invoice = await db.invoices.insert_one({
                "id": "cancelled", "company_id": "company", "tenant_id": "cancelled",
                "status": "open", "currency": "SRD", "amount": 100, "paid_amount": 0,
            })
            await reject_cancelled()
            await db.invoices.delete_one({"_id": duplicate_invoice.inserted_id})
            duplicate_tenant = await db.tenants.insert_one({"id": "cancelled", "company_id": "company"})
            await reject_cancelled()
            await db.tenants.delete_one({"_id": duplicate_tenant.inserted_id})
            cancelled = await db.pos_terminal_operations.find_one({
                "company_id": "company", "obligation_id": "cancelled",
            })
            await db.pos_terminal_operations.delete_one({"_id": cancelled["_id"]})
            await db.pos_terminal_operations.insert_one({**cancelled, "_id": "incorrect-operation-id"})
            await reject_cancelled()
            await db.pos_terminal_operations.delete_one({"_id": "incorrect-operation-id"})
            await db.pos_terminal_operations.insert_one(cancelled)
            for mode in ("cash", "selected", "online"):
                await claim("cancelled", mode)
            await db.pos_terminal_operations.update_one(
                {"company_id": "company", "obligation_id": "cancelled"}, {"$unset": {"cancelled_by": ""}},
            )
            await reject_cancelled()

            await db.pos_terminal_operations.insert_one({
                "company_id": "other-company", "tenant_id": "other", "obligation_id": "other", "state": "review",
            })
            await claim("other", "cash")
            await claim("other", "selected")
            await claim("other", "online")

            for mode in ("cash", "selected", "online"):
                for index in range(4):
                    tenant = f"{mode}-{index}"
                    pos_finished = asyncio.Event()

                    async def pos_attempt():
                        try:
                            await reserve(tenant)
                            return True
                        except HTTPException as error:
                            assert error.status_code == 409
                            return False
                        finally:
                            pos_finished.set()

                    async def payment_attempt():
                        try:
                            await claim(tenant, mode, pos_finished)
                            return True
                        except HTTPException as error:
                            assert error.status_code == 409
                            return False

                    pos_won, payment_won = await asyncio.wait_for(
                        asyncio.gather(pos_attempt(), payment_attempt()), 15,
                    )
                    assert pos_won != payment_won
                    assert await db.pos_terminal_operations.count_documents({
                        "company_id": "company", "obligation_id": tenant,
                    }) == int(pos_won)
            assert await db.payments.count_documents({}) == 0
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_coordinated_pos_reservation_serializes_cash_and_online_claims(monkeypatch):
    import pos_payment_dispatch as dispatch

    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_coordinated_pos_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(_deps, "db", db)
        ids = ["pos-first", "foreign-only", "legacy", "history", "duplicate", "other",
               *[f"{mode}-{index}" for mode in ("selected", "unselected", "online") for index in range(3)]]
        try:
            await db.pos_live_connectors.insert_many([
                {"_id": connector_id, "company_id": company_id, "mode": "live",
                 "status": "active", "device_hash": "a" * 64}
                for connector_id, company_id in (("connector", "company"), ("connector-other", "other-company"))
            ])
            await db.tenants.insert_many([{"id": item, "company_id": "company"} for item in ids])
            await db.invoices.insert_many([
                {"id": item, "company_id": "company", "tenant_id": item,
                 "status": "open", "currency": "SRD", "amount": 100, "paid_amount": 25}
                for item in ids
            ])
            await db.tenants.insert_one({"id": "pos-first", "company_id": "other-company"})
            await db.invoices.insert_one({
                "id": "pos-first", "company_id": "other-company", "tenant_id": "pos-first",
                "status": "open", "currency": "SRD", "amount": 200, "paid_amount": 0,
            })
            await db.tenants.insert_one({"id": "foreign-only", "company_id": "other-company"})
            await db.invoices.insert_one({
                "id": "foreign-only", "company_id": "other-company", "tenant_id": "foreign-only",
                "status": "open", "currency": "SRD", "amount": 200, "paid_amount": 0,
            })

            async def reserve(invoice, company="company"):
                return await dispatch.reserve_coordinated_invoice(
                    db, company_id=company, tenant_id=invoice, invoice_id=invoice,
                    connector_id="connector" if company == "company" else "connector-other",
                )

            def cash(invoice, selected):
                return PaymentIn(
                    tenant_id=invoice, amount=20, currency="SRD", method="contant",
                    invoice_ids=[invoice] if selected else [], acknowledge_online_payment_risk=True,
                )

            reserved = await asyncio.gather(*(reserve("pos-first") for _ in range(3)))
            pos = reserved[0]
            assert all(item == pos for item in reserved)
            assert pos["state"] == "coordinated_not_dispatchable" and pos["amount_cents"] == 7500
            assert await reserve("pos-first") == pos
            with pytest.raises(HTTPException):
                await dispatch.reserve_coordinated_invoice(
                    db, company_id="company", tenant_id="pos-first", invoice_id="pos-first", connector_id="different",
                )
            assert (await reserve("pos-first", "other-company"))["amount_cents"] == 20000
            for selected in (True, False):
                with pytest.raises(HTTPException) as error:
                    async with checkout.cash_payment_claims(cash("pos-first", selected), "company"):
                        pytest.fail("Cash must not override a POS invoice lock")
                assert error.value.status_code == 409
            with pytest.raises(HTTPException) as error:
                async with checkout._online_rent_start_claim({"tenant_id": "pos-first", "company_id": "company"}):
                    pytest.fail("An online start must not override a POS invoice lock")
            assert error.value.status_code == 409
            identity = {field: pos[field] for field in (
                "company_id", "obligation_kind", "obligation_id", "connector_id", "transaction_id",
            )}
            with pytest.raises(HTTPException) as error:
                await dispatch.dispatch(db, **identity)
            assert error.value.status_code == 409
            invoice = await db.invoices.find_one({"id": "pos-first", "company_id": "company"})
            lock = invoice["rent_checkout_reservation"]
            await db.invoices.update_one(
                {"_id": invoice["_id"]}, {"$unset": {"rent_checkout_reservation": ""}},
            )
            with pytest.raises(HTTPException):
                await reserve("pos-first")
            for selected in (True, False):
                with pytest.raises(HTTPException):
                    async with checkout.cash_payment_claims(cash("pos-first", selected), "company"):
                        pytest.fail("A missing invoice lock must not hide an existing POS operation")
            with pytest.raises(HTTPException):
                async with checkout._online_rent_start_claim({"tenant_id": "pos-first", "company_id": "company"}):
                    pytest.fail("A missing invoice lock must not hide an existing POS operation")
            await db.pos_terminal_operations.update_one(
                {"company_id": "company", "obligation_id": "pos-first"}, {"$set": {"state": "review"}},
            )
            with pytest.raises(HTTPException):
                async with checkout.cash_payment_claims(cash("pos-first", True), "company"):
                    pytest.fail("A changed operation state must not hide its POS reservation")
            await db.pos_terminal_operations.update_one(
                {"company_id": "company", "obligation_id": "pos-first"},
                {"$set": {"state": "coordinated_not_dispatchable"}},
            )
            await db.invoices.update_one(
                {"_id": invoice["_id"]}, {"$set": {"rent_checkout_reservation": lock, "paid_amount": 30}},
            )
            with pytest.raises(HTTPException):
                await reserve("pos-first")
            await db.invoices.update_one({"_id": invoice["_id"]}, {"$set": {"paid_amount": 25}})
            assert await reserve("pos-first") == pos
            await reserve("foreign-only", "other-company")
            async with checkout.cash_payment_claims(cash("foreign-only", True), "company"):
                pass
            async with checkout._online_rent_start_claim({"tenant_id": "foreign-only", "company_id": "company"}):
                pass

            await db.rent_checkouts.insert_one({
                "company_id": "company", "tenant_id": "history", "status": "open", "superseded_pending": True,
            })
            with pytest.raises(HTTPException):
                await reserve("history")
            assert "rent_checkout_reservation" not in await db.invoices.find_one({"id": "history"})
            await db.invoices.insert_one({
                "id": "duplicate", "company_id": "company", "tenant_id": "duplicate",
                "status": "open", "currency": "SRD", "amount": 100, "paid_amount": 0,
            })
            with pytest.raises(HTTPException):
                await reserve("duplicate")
            assert await db.invoices.count_documents({"id": "duplicate", "rent_checkout_reservation": {"$exists": True}}) == 0
            await db.tenants.insert_one({"id": "other", "company_id": "company"})
            with pytest.raises(HTTPException):
                await reserve("other")
            assert "rent_checkout_reservation" not in await db.invoices.find_one({"id": "other"})

            await dispatch.reserve(db, company_id="company", obligation_kind="invoice", obligation_id="legacy",
                                   connector_id="connector", amount_cents=7500, currency="SRD")
            with pytest.raises(HTTPException):
                await reserve("legacy")
            assert "rent_checkout_reservation" not in await db.invoices.find_one({"id": "legacy"})

            for mode in ("selected", "unselected", "online"):
                for index in range(3):
                    invoice = f"{mode}-{index}"
                    pos_finished = asyncio.Event()

                    async def pos_attempt():
                        try:
                            await reserve(invoice)
                            return True
                        except HTTPException as error:
                            assert error.status_code == 409
                            return False
                        finally:
                            pos_finished.set()

                    async def competing_attempt():
                        try:
                            if mode == "online":
                                async with checkout._online_rent_start_claim({"tenant_id": invoice, "company_id": "company"}):
                                    await asyncio.wait_for(pos_finished.wait(), 10)
                            else:
                                async with checkout.cash_payment_claims(cash(invoice, mode == "selected"), "company"):
                                    await asyncio.wait_for(pos_finished.wait(), 10)
                            return True
                        except HTTPException as error:
                            assert error.status_code == 409
                            return False

                    pos_won, other_won = await asyncio.wait_for(
                        asyncio.gather(pos_attempt(), competing_attempt()), 15,
                    )
                    assert pos_won != other_won
                    assert await db.pos_terminal_operations.count_documents({
                        "company_id": "company", "obligation_id": invoice,
                    }) == int(pos_won)

            await db.pos_terminal_operations.delete_one({
                "company_id": "company", "obligation_id": "pos-first",
            })
            with pytest.raises(HTTPException):
                await dispatch.reserve(db, company_id="company", obligation_kind="invoice", obligation_id="pos-first",
                                       connector_id="connector", amount_cents=7500, currency="SRD")
            assert await db.payments.count_documents({}) == 0
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_coordinated_pos_cancellation_is_guarded_atomic_and_keeps_a_tombstone(monkeypatch):
    import pos_connector_registry
    import pos_payment_dispatch as dispatch

    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        monkeypatch.setenv("MONGO_URL", url)
        monkeypatch.setenv("DB_NAME", "test_unused_pos_review")
        monkeypatch.setenv("JWT_SECRET", "test-only-pos-review-secret")
        import server

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_pos_cancel_test_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(_deps, "db", db)
        monkeypatch.setattr(server, "db", db)
        args = {"company_id": "company", "tenant_id": "tenant", "invoice_id": "invoice"}
        try:
            await db.pos_live_connectors.insert_one({
                "_id": "connector", "company_id": "company", "mode": "live",
                "status": "active", "device_hash": "a" * 64,
            })
            await db.tenants.insert_many([
                {"id": "tenant", "company_id": "company"},
                {"id": "tenant", "company_id": "other"},
            ])
            await db.invoices.insert_many([
                {"id": "invoice", "company_id": company, "tenant_id": "tenant",
                 "status": "open", "currency": "SRD", "amount": 100, "paid_amount": 25}
                for company in ("company", "other")
            ])
            operation = await dispatch.reserve_coordinated_invoice(db, **args, connector_id="connector")
            record = await db.pos_terminal_operations.find_one({"company_id": "company"})
            invoice = await db.invoices.find_one({"id": "invoice", "company_id": "company"})
            reservation = invoice["rent_checkout_reservation"]
            original_guard = await db.pos_obligation_guards.find_one({"company_id": "company"})
            diagnostic = await dispatch.inspect_invoice_coordination(db, company_id="company", invoice_id="invoice")
            assert diagnostic["coordination_lock"] == "held" and diagnostic["coordination_tenant_matches"] is True
            assert diagnostic["dispatch_allowed"] is False and diagnostic["release_allowed"] is False
            assert reservation not in str(diagnostic) and operation["transaction_id"] not in str(diagnostic)

            async def assert_diagnostic_references(expected_lock):
                for field in ("transaction_id", "connector_id"):
                    original = (await db.pos_terminal_operations.find_one({"_id": record["_id"]}))[field]
                    for mutation in ({"$unset": {field: ""}}, {"$set": {field: []}}):
                        await db.pos_terminal_operations.update_one({"_id": record["_id"]}, mutation)
                        before = await db.pos_terminal_operations.find_one({"_id": record["_id"]})
                        result = await dispatch.inspect_invoice_coordination(
                            db, company_id="company", invoice_id="invoice",
                        )
                        assert result["coordination_lock"] == "invalid_operation"
                        assert result["dispatch_allowed"] is False and result["release_allowed"] is False
                        assert await db.pos_terminal_operations.find_one({"_id": record["_id"]}) == before
                        await db.pos_terminal_operations.update_one({"_id": record["_id"]}, {"$set": {field: original}})
                result = await dispatch.inspect_invoice_coordination(db, company_id="company", invoice_id="invoice")
                assert result["coordination_lock"] == expected_lock

            await assert_diagnostic_references("held")
            route = server_function("pos_invoice_review_diagnostic", {
                "db": db, "HTTPException": HTTPException, "Response": Response, "Depends": Depends, "re": re,
                "get_current_user": lambda: None, "company_id_of": lambda user: user.get("active_company_id"),
                "pos_connector_registry": pos_connector_registry, "pos_payment_dispatch": dispatch,
            })
            response = Response()
            routed = await route(record["_id"], response, {"role": "admin", "active_company_id": "company"})
            assert routed == diagnostic and response.headers["Cache-Control"] == "no-store"
            for user in ({"role": "admin", "active_company_id": "other"},
                         {"role": "admin", "active_company_id": "company", "staff": True}):
                with pytest.raises(HTTPException):
                    await route(record["_id"], Response(), user)
            path = f"/api/payments/pos-operations/{record['_id']}/diagnostic"
            async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as api:
                assert (await api.get(path)).status_code == 401
                user = {"role": "admin", "active_company_id": "company"}
                monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user, lambda: user)
                response = await api.get(path)
                assert response.status_code == 200 and response.json() == diagnostic
                assert response.headers["cache-control"] == "no-store"
                assert reservation not in response.text and operation["transaction_id"] not in response.text
                user["active_company_id"] = "other"
                assert (await api.get(path)).status_code == 404
                user.update({"active_company_id": "company", "staff": True})
                assert (await api.get(path)).status_code == 403
                monkeypatch.delitem(server.app.dependency_overrides, server.get_current_user)

            async def cancel(**changes):
                return await dispatch.cancel_coordinated_invoice(db, **{**args, "actor_id": "admin", **changes})

            async def assert_blocked():
                with pytest.raises(HTTPException) as error:
                    await cancel()
                assert error.value.status_code == 409
                assert (await db.invoices.find_one({"_id": invoice["_id"]})).get("rent_checkout_reservation") == reservation
                assert (await db.pos_terminal_operations.find_one({"_id": record["_id"]}))["state"] == "coordinated_not_dispatchable"

            with pytest.raises(HTTPException):
                await cancel(company_id="other")
            with pytest.raises(HTTPException):
                await cancel(tenant_id="other")
            with pytest.raises(HTTPException):
                await cancel(actor_id="")

            for field, value in (("cash_rent_claim_id", "claim"), ("online_rent_claim_id", "claim")):
                await db.tenants.update_one({"id": "tenant", "company_id": "company"}, {"$set": {field: value}})
                await assert_blocked()
                await db.tenants.update_one({"id": "tenant", "company_id": "company"}, {"$unset": {field: ""}})
            for collection, conflict in (
                (db.rent_checkouts, {"status": "expired", "superseded_pending": True, "tenant_id": "tenant"}),
                (db.payments, {"status": "allocation_review", "tenant_id": "tenant"}),
                (db.pos_terminal_operations, {"obligation_id": "invoice", "state": "review"}),
                (db.pos_invoice_preparations, {"invoice_id": "invoice", "state": "prepared_not_dispatchable"}),
            ):
                inserted = await collection.insert_one({"company_id": "company", **conflict})
                await assert_blocked()
                await collection.delete_one({"_id": inserted.inserted_id})
            for field, value in (("dispatched_at", None), ("terminal_report", "unverified_terminal_pending"),
                                 ("cancelled_at", "inconsistent")):
                await db.pos_terminal_operations.update_one({"_id": record["_id"]}, {"$set": {field: value}})
                await assert_blocked()
                await db.pos_terminal_operations.update_one({"_id": record["_id"]}, {"$unset": {field: ""}})
            await db.invoices.update_one({"_id": invoice["_id"]}, {"$set": {"paid_amount": 30}})
            await assert_blocked()
            await db.invoices.update_one({"_id": invoice["_id"]}, {"$set": {"paid_amount": 25}})
            await db.invoices.update_one({"_id": invoice["_id"]}, {"$set": {"rent_checkout_reservation": []}})
            diagnostic = await dispatch.inspect_invoice_coordination(db, company_id="company", invoice_id="invoice")
            assert diagnostic["coordination_lock"] == "invalid_invoice_lock"
            with pytest.raises(HTTPException):
                await cancel()
            await db.invoices.update_one({"_id": invoice["_id"]}, {"$unset": {"rent_checkout_reservation": ""}})
            diagnostic = await dispatch.inspect_invoice_coordination(db, company_id="company", invoice_id="invoice")
            assert diagnostic["coordination_lock"] == "missing" and diagnostic["release_allowed"] is False
            with pytest.raises(HTTPException):
                await cancel()
            assert (await db.pos_terminal_operations.find_one({"_id": record["_id"]}))["state"] == "coordinated_not_dispatchable"
            await db.invoices.update_one({"_id": invoice["_id"]}, {"$set": {"rent_checkout_reservation": reservation}})
            duplicate = await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant",
                "status": "open", "amount": 100, "paid_amount": 25,
            })
            await assert_blocked()
            await db.invoices.delete_one({"_id": duplicate.inserted_id})
            await db.pos_obligation_guards.delete_one({"_id": original_guard["_id"]})
            await assert_blocked()
            await db.pos_obligation_guards.insert_one(original_guard)

            identity = {field: operation[field] for field in (
                "company_id", "obligation_kind", "obligation_id", "connector_id", "transaction_id",
            )}

            async def reject_dispatch():
                with pytest.raises(HTTPException) as error:
                    await dispatch.dispatch(db, **identity)
                assert error.value.status_code == 409

            results = await asyncio.gather(cancel(), cancel(actor_id="second-admin"), reject_dispatch())
            assert results[0] == results[1]
            assert results[0]["state"] == "cancelled_not_dispatchable"
            cancelled = await db.pos_terminal_operations.find_one({"_id": record["_id"]})
            assert cancelled["cancelled_by"] in ("admin", "second-admin")
            assert cancelled["cancelled_invoice_reservation"] == reservation and "invoice_reservation" not in cancelled
            assert "rent_checkout_reservation" not in await db.invoices.find_one({"_id": invoice["_id"]})
            diagnostic = await dispatch.inspect_invoice_coordination(db, company_id="company", invoice_id="invoice")
            assert diagnostic["coordination_lock"] == "released" and diagnostic["release_allowed"] is False
            await assert_diagnostic_references("released")
            assert "rent_checkout_reservation" not in await db.invoices.find_one({"id": "invoice", "company_id": "other"})
            assert await cancel() == results[0]
            await db.pos_terminal_operations.update_one({"_id": record["_id"]}, {"$set": {"cancelled_at": "bad-date"}})
            with pytest.raises(HTTPException):
                await cancel()
            await db.pos_terminal_operations.update_one(
                {"_id": record["_id"]}, {"$set": {"cancelled_at": results[0]["cancelled_at"]}},
            )
            with pytest.raises(HTTPException):
                await dispatch.reserve_coordinated_invoice(db, **args, connector_id="connector")
            with pytest.raises(HTTPException):
                await dispatch.reserve(db, company_id="company", obligation_kind="invoice", obligation_id="invoice",
                                       connector_id="connector", amount_cents=7500, currency="SRD")
            await reject_dispatch()

            cash = PaymentIn(tenant_id="tenant", amount=20, currency="SRD", method="contant", invoice_ids=["invoice"])
            async with checkout.cash_payment_claims(cash, "company"):
                pass
            async with checkout._online_rent_start_claim({"tenant_id": "tenant", "company_id": "company"}):
                pass
            assert await db.payments.count_documents({}) == 0

            await db.pos_terminal_operations.update_one({"_id": record["_id"]}, {"$set": {"state": "queued"}})
            await reject_dispatch()
            await db.pos_terminal_operations.update_one(
                {"_id": record["_id"]}, {"$set": {"state": "cancelled_not_dispatchable"}},
            )
            await db.invoices.update_one({"_id": invoice["_id"]}, {"$set": {"rent_checkout_reservation": reservation}})
            diagnostic = await dispatch.inspect_invoice_coordination(db, company_id="company", invoice_id="invoice")
            assert diagnostic["coordination_lock"] == "unexpectedly_held" and diagnostic["release_allowed"] is False
            with pytest.raises(HTTPException):
                await cancel()
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_coordinated_cancellation_never_allows_payment_before_release(monkeypatch):
    import pos_payment_dispatch as dispatch

    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_pos_cancel_race_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(_deps, "db", db)
        try:
            await db.pos_live_connectors.insert_one({
                "_id": "connector", "company_id": "company", "mode": "live",
                "status": "active", "device_hash": "a" * 64,
            })
            for mode in ("selected", "unselected", "online"):
                for index in range(3):
                    invoice_id = f"{mode}-{index}"
                    args = {"company_id": "company", "tenant_id": invoice_id, "invoice_id": invoice_id}
                    await db.tenants.insert_one({"id": invoice_id, "company_id": "company"})
                    await db.invoices.insert_one({
                        "id": invoice_id, "company_id": "company", "tenant_id": invoice_id,
                        "status": "open", "currency": "SRD", "amount": 100, "paid_amount": 0,
                    })
                    await dispatch.reserve_coordinated_invoice(db, **args, connector_id="connector")

                    async def cancel():
                        try:
                            await dispatch.cancel_coordinated_invoice(db, **args, actor_id="admin")
                            return True
                        except HTTPException as error:
                            assert error.status_code == 409
                            return False

                    async def competing():
                        try:
                            if mode == "online":
                                async with checkout._online_rent_start_claim({
                                    "company_id": "company", "tenant_id": invoice_id,
                                }):
                                    operation = await db.pos_terminal_operations.find_one({"obligation_id": invoice_id})
                                    assert operation["state"] == "cancelled_not_dispatchable"
                            else:
                                body = PaymentIn(
                                    tenant_id=invoice_id, amount=20, currency="SRD", method="contant",
                                    invoice_ids=[invoice_id] if mode == "selected" else [],
                                )
                                async with checkout.cash_payment_claims(body, "company"):
                                    operation = await db.pos_terminal_operations.find_one({"obligation_id": invoice_id})
                                    assert operation["state"] == "cancelled_not_dispatchable"
                            return True
                        except HTTPException as error:
                            assert error.status_code == 409
                            return False

                    cancelled, paid = await asyncio.wait_for(asyncio.gather(cancel(), competing()), 15)
                    if paid:
                        assert cancelled
                    operation = await db.pos_terminal_operations.find_one({"obligation_id": invoice_id})
                    invoice = await db.invoices.find_one({"id": invoice_id})
                    if cancelled:
                        assert operation["state"] == "cancelled_not_dispatchable"
                        assert "rent_checkout_reservation" not in invoice
                    else:
                        assert operation["state"] == "coordinated_not_dispatchable"
                        assert invoice["rent_checkout_reservation"].startswith("pos-coordinated:")
            assert await db.payments.count_documents({}) == 0
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_selected_cash_and_pos_invoice_preparation_share_a_lock(monkeypatch):
    import pos_invoice_preparation

    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_cash_pos_test_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(_deps, "db", db)
        try:
            await db.tenants.insert_one({"id": "tenant", "company_id": "company", "name": "Test"})
            await db.companies.insert_one({"id": "company", "name": "Test"})
            await db.invoices.insert_many([
                {"id": invoice_id, "company_id": "company", "tenant_id": "tenant", "status": "open",
                 "currency": "SRD", "amount": 100, "paid_amount": 0}
                for invoice_id in ("cash-first", "pos-first", "concurrent")
            ])
            context = {
                "db": db, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
                "Optional": Optional, "List": List, "asyncio": asyncio, "DuplicateKeyError": DuplicateKeyError,
                "_next_receipt_number": AsyncMock(return_value="B001"), "new_id": lambda: uuid.uuid4().hex,
                "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
                "_notify_tenant_payment": AsyncMock(), "_reconcile_power_after_payment": AsyncMock(),
            }
            for function in ("_redistribute_pending_installments", "_sync_plan_installments_with_invoice",
                             "_apply_payment_to_invoice", "_allocate_payment_to_invoices", "_create_payment_doc"):
                server_function(function, context)
            body = PaymentIn(tenant_id="tenant", amount=40, currency="SRD", method="contant",
                             invoice_ids=["cash-first"])
            async with checkout.cash_payment_claims(body, "company") as reservations:
                with pytest.raises(HTTPException) as error:
                    await pos_invoice_preparation.prepare_invoice(
                        db, company_id="company", tenant_id="tenant", invoice_id="cash-first", request_id="first",
                    )
                assert error.value.status_code == 409
                await context["_create_payment_doc"](body, company_id="company", cash_reservations=reservations)
            prepared = await pos_invoice_preparation.prepare_invoice(
                db, company_id="company", tenant_id="tenant", invoice_id="cash-first", request_id="first",
            )
            assert prepared["amount_cents"] == 6000

            await pos_invoice_preparation.prepare_invoice(
                db, company_id="company", tenant_id="tenant", invoice_id="pos-first", request_id="second",
            )
            pos_body = PaymentIn(tenant_id="tenant", amount=40, currency="SRD", method="contant",
                                 invoice_ids=["pos-first"], acknowledge_online_payment_risk=True)
            with pytest.raises(HTTPException) as error:
                async with checkout.cash_payment_claims(pos_body, "company"):
                    pytest.fail("Cash must not override a POS invoice preparation")
            assert error.value.status_code == 409
            assert await db.payments.count_documents({"status": "approved"}) == 1

            pos_finished = asyncio.Event()

            async def concurrent_pos():
                try:
                    await pos_invoice_preparation.prepare_invoice(
                        db, company_id="company", tenant_id="tenant", invoice_id="concurrent", request_id="race",
                    )
                    return True
                except HTTPException as error:
                    assert error.status_code == 409
                    return False
                finally:
                    pos_finished.set()

            async def concurrent_cash():
                race_body = PaymentIn(tenant_id="tenant", amount=40, currency="SRD", method="contant",
                                      invoice_ids=["concurrent"])
                try:
                    async with checkout.cash_payment_claims(race_body, "company") as reservations:
                        await asyncio.wait_for(pos_finished.wait(), 10)
                        await context["_create_payment_doc"](
                            race_body, company_id="company", cash_reservations=reservations,
                        )
                    return True
                except HTTPException as error:
                    assert error.status_code == 409
                    return False

            pos_won, cash_won = await asyncio.wait_for(
                asyncio.gather(concurrent_pos(), concurrent_cash()), 15,
            )
            assert pos_won != cash_won
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("method", ["bank", "pin"])
def test_manual_rent_registration_and_pos_preparation_are_serialized(monkeypatch, method):
    import pos_invoice_preparation

    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_manual_pos_test_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(_deps, "db", db)
        try:
            tenants = ("manual-first", "pos-first", "lost-lock", "orphan-lock", "uncertain", "concurrent", "foreign")
            await db.tenants.insert_many([{"id": name, "company_id": "company"} for name in tenants])
            await db.invoices.insert_many([
                {"id": name, "company_id": "company", "tenant_id": name, "status": "open",
                 "currency": "SRD", "amount": 100, "paid_amount": 0}
                for name in tenants
            ])
            await db.tenants.insert_one({"id": "foreign", "company_id": "other"})
            await db.invoices.insert_one({
                "id": "foreign", "company_id": "other", "tenant_id": "foreign",
                "status": "open", "currency": "SRD", "amount": 100, "paid_amount": 0,
            })

            def body(tenant):
                return PaymentIn(tenant_id=tenant, amount=40, currency="SRD", method=method, category="huur")

            async def prepare(tenant, company="company"):
                return await pos_invoice_preparation.prepare_invoice(
                    db, company_id=company, tenant_id=tenant, invoice_id=tenant, request_id=tenant,
                )

            async with checkout.cash_payment_claims(body("manual-first"), "company"):
                with pytest.raises(HTTPException) as error:
                    await prepare("manual-first")
                assert error.value.status_code == 409
                await db.payments.insert_one({
                    "id": "pending", "company_id": "company", "tenant_id": "manual-first",
                    "status": "pending_approval",
                })
            with pytest.raises(HTTPException):
                await prepare("manual-first")

            await prepare("pos-first")
            with pytest.raises(HTTPException) as error:
                async with checkout.cash_payment_claims(body("pos-first"), "company"):
                    pytest.fail("Manual registration cannot override the POS reservation")
            assert error.value.status_code == 409
            assert "cash_rent_claim_id" not in await db.tenants.find_one({"id": "pos-first"})
            await prepare("lost-lock")
            await db.invoices.update_one({"id": "lost-lock"}, {"$unset": {"rent_checkout_reservation": ""}})
            await db.invoices.update_one({"id": "orphan-lock"},
                                         {"$set": {"rent_checkout_reservation": "pos-preparation:orphan"}})
            for tenant_id in ("lost-lock", "orphan-lock"):
                with pytest.raises(HTTPException) as error:
                    async with checkout.cash_payment_claims(body(tenant_id), "company"):
                        pytest.fail("An inconsistent POS reservation requires review")
                assert error.value.status_code == 409
            await prepare("foreign", "other")
            async with checkout.cash_payment_claims(body("foreign"), "company"):
                pass

            with pytest.raises(RuntimeError, match="uncertain"):
                async with checkout.cash_payment_claims(body("uncertain"), "company"):
                    raise RuntimeError("uncertain")
            tenant = await db.tenants.find_one({"id": "uncertain"})
            assert tenant["cash_rent_claim_state"] == "review"
            assert tenant["cash_rent_claim_method"] == method
            review_context = {
                "db": db, "HTTPException": HTTPException, "Response": Response, "Depends": Depends,
                "get_current_user": lambda: None, "company_id_of": lambda user: user["company_id"],
                "iso": lambda date: date.isoformat(), "now_utc": checkout._now, "timedelta": timedelta,
            }
            overview = server_function("payment_review_needed", review_context)
            review = await overview(Response(), {"company_id": "company", "role": "admin"})
            assert any(row["id"] == "uncertain" and row["kind"] == "handmatige-huurbetaling"
                       and "Handmatige" in row["reason"] for row in review["items"])
            with pytest.raises(HTTPException):
                await prepare("uncertain")

            finished = asyncio.Event()

            async def pos():
                try:
                    await prepare("concurrent")
                    return True
                except HTTPException as error:
                    assert error.status_code == 409
                    return False
                finally:
                    finished.set()

            async def manual():
                try:
                    async with checkout.cash_payment_claims(body("concurrent"), "company"):
                        await asyncio.wait_for(finished.wait(), 10)
                        await db.payments.insert_one({
                            "company_id": "company", "tenant_id": "concurrent", "status": "pending_approval",
                        })
                    return True
                except HTTPException as error:
                    assert error.status_code == 409
                    return False

            pos_won, manual_won = await asyncio.wait_for(asyncio.gather(pos(), manual()), 15)
            assert pos_won != manual_won
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_unselected_cash_and_pos_invoice_preparation_are_serialized(monkeypatch):
    import pos_invoice_preparation

    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_cash_pos_tenant_test_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(_deps, "db", db)
        try:
            await db.tenants.insert_many([
                {"id": tenant_id, "company_id": "company", "name": "Test"}
                for tenant_id in ("cash-first", "pos-first", "uncertain", "concurrent", "isolated", "preflight")
            ])
            await db.tenants.insert_one({"id": "cash-first", "company_id": "other-company", "name": "Other"})
            await db.companies.insert_one({"id": "company", "name": "Test"})
            await db.invoices.insert_many([
                {"id": tenant_id, "company_id": "company", "tenant_id": tenant_id, "status": "open",
                 "currency": "SRD", "amount": 100, "paid_amount": 0, "period_month": 1, "period_year": 2026}
                for tenant_id in ("cash-first", "pos-first", "uncertain", "concurrent", "isolated", "preflight")
            ])
            await db.invoices.insert_one({
                "id": "cash-first", "company_id": "other-company", "tenant_id": "cash-first",
                "status": "open", "currency": "SRD", "amount": 100, "paid_amount": 0,
            })
            context = {
                "db": db, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
                "Optional": Optional, "List": List, "asyncio": asyncio, "DuplicateKeyError": DuplicateKeyError,
                "_next_receipt_number": AsyncMock(return_value="B001"), "new_id": lambda: uuid.uuid4().hex,
                "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
                "_notify_tenant_payment": AsyncMock(), "_reconcile_power_after_payment": AsyncMock(),
            }
            for function in ("_redistribute_pending_installments", "_sync_plan_installments_with_invoice",
                             "_apply_payment_to_invoice", "_allocate_payment_to_invoices", "_create_payment_doc"):
                server_function(function, context)

            def cash_body(tenant_id):
                return PaymentIn(tenant_id=tenant_id, amount=40, currency="SRD", method="contant",
                                 period_month=1, period_year=2026)

            async def prepare(tenant_id):
                return await pos_invoice_preparation.prepare_invoice(
                    db, company_id="company", tenant_id=tenant_id, invoice_id=tenant_id, request_id=tenant_id,
                )

            body = cash_body("cash-first")
            async with checkout.cash_payment_claims(body, "company") as reservations:
                with pytest.raises(HTTPException) as error:
                    await prepare("cash-first")
                assert error.value.status_code == 409
                assert (await pos_invoice_preparation.prepare_invoice(
                    db, company_id="other-company", tenant_id="cash-first",
                    invoice_id="cash-first", request_id="other-company",
                ))["amount_cents"] == 10000
                assert (await prepare("isolated"))["amount_cents"] == 10000
                await context["_create_payment_doc"](body, company_id="company", cash_reservations=reservations)
            assert (await prepare("cash-first"))["amount_cents"] == 6000

            await prepare("pos-first")
            with pytest.raises(HTTPException) as error:
                async with checkout.cash_payment_claims(cash_body("pos-first"), "company"):
                    pytest.fail("Cash must not override a POS reservation")
            assert error.value.status_code == 409
            assert "cash_rent_claim_id" not in await db.tenants.find_one({"id": "pos-first"})

            with pytest.raises(RuntimeError, match="booking uncertain"):
                async with checkout.cash_payment_claims(cash_body("uncertain"), "company"):
                    raise RuntimeError("booking uncertain")
            assert (await db.tenants.find_one({"id": "uncertain"}))["cash_rent_claim_state"] == "review"
            with pytest.raises(HTTPException) as error:
                await prepare("uncertain")
            assert error.value.status_code == 409
            review_context = {
                "db": db, "HTTPException": HTTPException, "Response": Response, "Depends": Depends,
                "get_current_user": lambda: None, "company_id_of": lambda user: user["company_id"],
                "iso": lambda date: date.isoformat(), "now_utc": checkout._now, "timedelta": timedelta,
            }
            overview = server_function("payment_review_needed", review_context)
            review = await overview(Response(), {"company_id": "company", "role": "admin"})
            assert any(row["id"] == "uncertain" and row["kind"] == "contante-huurbetaling"
                       for row in review["items"])
            assert any(row["reference"] == "Factuur pos-first" and row["kind"] == "pos-voorbereiding"
                       for row in review["items"])
            other_preparation = await db.pos_invoice_preparations.find_one({"company_id": "other-company"})
            assert str(other_preparation["_id"]) not in {row["id"] for row in review["items"]}
            staff_review = await overview(Response(), {"company_id": "company", "role": "admin", "staff": True})
            assert not any(row["kind"] == "pos-voorbereiding" for row in staff_review["items"])
            await pos_invoice_preparation.cancel_unissued_preparation(
                db, company_id="company", tenant_id="pos-first", invoice_id="pos-first",
                request_id="pos-first", actor_id="admin",
            )
            after_cancel = await overview(Response(), {"company_id": "company", "role": "admin"})
            assert not any(row["reference"] == "Factuur pos-first" and row["kind"] == "pos-voorbereiding"
                           for row in after_cancel["items"])

            request_id = "already-recorded-cash-request"
            await db.payments.insert_one({"id": "recorded", "company_id": "company", "cash_request_id": request_id})
            with pytest.raises(HTTPException) as error:
                async with checkout.cash_payment_claims(
                    PaymentIn(tenant_id="preflight", amount=40, method="contant", currency="SRD",
                              cash_request_id=request_id), "company",
                ):
                    pytest.fail("A previously recorded cash request must be rejected")
            assert error.value.status_code == 409
            assert "cash_rent_claim_id" not in await db.tenants.find_one({"id": "preflight"})

            pos_finished = asyncio.Event()

            async def concurrent_pos():
                try:
                    await prepare("concurrent")
                    return True
                except HTTPException as error:
                    assert error.status_code == 409
                    return False
                finally:
                    pos_finished.set()

            async def concurrent_cash():
                body = cash_body("concurrent")
                try:
                    async with checkout.cash_payment_claims(body, "company") as reservations:
                        await asyncio.wait_for(pos_finished.wait(), 10)
                        await context["_create_payment_doc"](body, company_id="company", cash_reservations=reservations)
                    return True
                except HTTPException as error:
                    assert error.status_code == 409
                    return False

            pos_won, cash_won = await asyncio.wait_for(
                asyncio.gather(concurrent_pos(), concurrent_cash()), 15,
            )
            assert pos_won != cash_won
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("route", ["uni-kiosk", "uni-tenant", "mope-kiosk", "mope-tenant", "stripe-kiosk"])
def test_direct_provider_starts_do_not_block_on_pos_or_other_starts(monkeypatch, route):
    import pos_invoice_preparation

    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_direct_pos_{uuid.uuid4().hex}"
        db = client[name]
        entered, release, pos_finished = asyncio.Event(), asyncio.Event(), asyncio.Event()
        calls = []
        mode = {"value": "success"}
        monkeypatch.setattr(_deps, "db", db)
        if route.startswith("uni"):
            module, method, collection = checkout.uni5pay, "_create_request", db.kiosk_uni5pay_payments
        elif route.startswith("mope"):
            module, method, collection = checkout.mope, "_create_request", db.kiosk_mope_payments
        else:
            module, method, collection = checkout.cards, "_create_intent", db.kiosk_stripe_payments

        async def provider(*args, before_provider_request, **kwargs):
            if mode["value"] == "preflight":
                raise HTTPException(400, "Invalid configuration")
            before_provider_request()
            calls.append(mode["value"])
            if mode["value"] == "waiting":
                entered.set()
                await asyncio.wait_for(release.wait(), 10)
            if mode["value"] == "race":
                await asyncio.wait_for(pos_finished.wait(), 10)
            if mode["value"] == "cancelled":
                entered.set()
                await asyncio.Event().wait()
            if mode["value"] == "uncertain":
                raise RuntimeError("unconfirmed provider response")
            tenant_id = args[2] if route.startswith("uni") else args[1] if route.startswith("mope") else args[0].tenant_id
            await collection.insert_one({"company_id": "company", "tenant_id": tenant_id, "status": "pending"})
            return {"status": "pending"}

        monkeypatch.setattr(module, method, provider)
        try:
            for company, tenant in (("company", "tenant"), ("company", "pos-first"), ("company", "race"),
                                    ("company", "cancelled"), ("other", "tenant")):
                await db.tenants.insert_one({"company_id": company, "id": tenant})
                await db.invoices.insert_one({
                    "company_id": company, "tenant_id": tenant, "id": f"{tenant}-invoice",
                    "status": "open", "amount": 100, "paid_amount": 0, "currency": "SRD",
                })

            async def prepare(tenant, company="company"):
                return await pos_invoice_preparation.prepare_invoice(
                    db, company_id=company, tenant_id=tenant, invoice_id=f"{tenant}-invoice", request_id=tenant,
                )

            async def start(tenant="tenant"):
                if route.startswith("uni"):
                    body = module.PaymentRequestIn(amount=10, tenant_id=tenant, method="link")
                    return await (module.kiosk_request(body, {"company_id": "company"}) if route == "uni-kiosk"
                                  else module.tenant_request(body, {"company_id": "company", "id": tenant}))
                if route.startswith("mope"):
                    body = module.MopeRequestIn(amount=10, tenant_id=tenant)
                    return await (module.kiosk_mope_request(body, {"company_id": "company"}) if route == "mope-kiosk"
                                  else module.tenant_mope_request(body, {"company_id": "company", "id": tenant}))
                body = module.KioskIntentIn(tenant_id=tenant, amount=10, method="card")
                return await module.kiosk_stripe_intent(body, {"company_id": "company"})

            await prepare("pos-first")
            assert (await start("pos-first"))["status"] == "pending"
            assert "online_rent_claim_id" not in await db.tenants.find_one({"company_id": "company", "id": "pos-first"})

            mode["value"] = "preflight"
            with pytest.raises(HTTPException) as error:
                await start()
            assert error.value.status_code == 400
            assert "online_rent_claim_id" not in await db.tenants.find_one({"company_id": "company", "id": "tenant"})

            mode["value"] = "waiting"
            pending = asyncio.create_task(start())
            await asyncio.wait_for(entered.wait(), 10)
            assert (await prepare("tenant"))["state"] == "prepared_not_dispatchable"
            assert (await prepare("tenant", "other"))["state"] == "prepared_not_dispatchable"
            second = asyncio.create_task(start())
            for _ in range(100):
                if calls.count("waiting") == 2:
                    break
                await asyncio.sleep(0.01)
            assert calls.count("waiting") == 2
            release.set()
            assert (await pending)["status"] == "pending"
            assert (await second)["status"] == "pending"
            released = await db.tenants.find_one({"company_id": "company", "id": "tenant"})
            assert "online_rent_claim_id" not in released and "online_rent_claim_provider" not in released

            mode["value"] = "uncertain"
            with pytest.raises(HTTPException) as error:
                await start()
            assert error.value.status_code == 502 and "niet bevestigd" in error.value.detail
            uncertain = await db.tenants.find_one({"company_id": "company", "id": "tenant"})
            assert "online_rent_claim_id" not in uncertain
            mode["value"] = "success"
            assert (await start())["status"] == "pending"

            mode["value"] = "race"

            async def competing_pos():
                try:
                    await prepare("race")
                    return True
                except HTTPException as error:
                    assert error.status_code == 409
                    return False
                finally:
                    pos_finished.set()

            async def competing_provider():
                try:
                    await start("race")
                    return True
                except HTTPException as error:
                    assert error.status_code == 409
                    return False

            pos_won, provider_won = await asyncio.wait_for(
                asyncio.gather(competing_pos(), competing_provider()), 15,
            )
            assert pos_won and provider_won
            assert "race" in calls

            mode["value"] = "cancelled"
            entered.clear()
            pending = asyncio.create_task(start("cancelled"))
            await asyncio.wait_for(entered.wait(), 10)
            pending.cancel()
            with pytest.raises(asyncio.CancelledError):
                await pending
            tenant = await db.tenants.find_one({"company_id": "company", "id": "cancelled"})
            assert "online_rent_claim_id" not in tenant
            assert (await prepare("cancelled"))["state"] == "prepared_not_dispatchable"
            assert await db.payments.count_documents({}) == 0
        finally:
            release.set()
            pos_finished.set()
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_online_rent_start_is_not_blocked_by_pos_preparation_for_another_invoice(monkeypatch):
    import pos_invoice_preparation

    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_online_pos_test_{uuid.uuid4().hex}"
        db = client[name]
        now = checkout._now()
        entered = asyncio.Event()
        release = asyncio.Event()
        cancel_entered = asyncio.Event()
        cancel_release = asyncio.Event()
        pos_finished = asyncio.Event()
        provider_calls = []
        monkeypatch.setattr(_deps, "db", db)
        monkeypatch.setattr(_deps, "enrich_rent_invoices", AsyncMock(side_effect=lambda rows: rows))
        monkeypatch.setattr(checkout, "_methods", AsyncMock(return_value=[{"id": "mope"}]))
        monkeypatch.setattr(checkout, "_origin", lambda: "https://example.test")
        monkeypatch.setattr(checkout, "_summary", AsyncMock(side_effect=lambda link: link))

        async def provider(company_id, tenant_id, *args, **kwargs):
            provider_calls.append(tenant_id)
            if tenant_id == "online-first":
                entered.set()
                await asyncio.wait_for(release.wait(), 10)
            if tenant_id == "race":
                await asyncio.wait_for(pos_finished.wait(), 10)
            if tenant_id == "cancelled":
                cancel_entered.set()
                await asyncio.wait_for(cancel_release.wait(), 10)
            if tenant_id == "uncertain":
                raise RuntimeError("unconfirmed provider response")
            return {"payment_id": f"provider-{tenant_id}", "url": "https://example.test/payment"}

        monkeypatch.setattr(checkout.mope, "_create_request", AsyncMock(side_effect=provider))
        try:
            tenants = ("pos-first", "online-first", "race", "uncertain", "cancelled", "preflight", "independent")
            await db.tenants.insert_many([{"id": tid, "company_id": "company"} for tid in tenants])
            await db.tenants.insert_one({"id": "online-first", "company_id": "other-company"})
            await db.invoices.insert_many([
                {"id": f"{tid}-{suffix}", "company_id": "company", "tenant_id": tid,
                 "currency": "SRD", "status": "open", "amount": 100, "paid_amount": 0}
                for tid in tenants for suffix in ("online", "pos")
            ])
            await db.invoices.insert_one({
                "id": "online-first-pos", "company_id": "other-company", "tenant_id": "online-first",
                "currency": "SRD", "status": "open", "amount": 100, "paid_amount": 0,
            })
            links = {tid: {
                "id": f"link-{tid}", "status": "open", "company_id": "company", "tenant_id": tid,
                "currency": "SRD", "invoice_ids": [f"{tid}-online"], "invoice_snapshot": [],
                "amount_cents": 10000, "created_at": now, "expires_at": now + timedelta(days=1),
            } for tid in tenants}
            await db.rent_checkouts.insert_many(list(links.values()))

            async def prepare(tid):
                return await pos_invoice_preparation.prepare_invoice(
                    db, company_id="company", tenant_id=tid, invoice_id=f"{tid}-pos", request_id=tid,
                )

            async def start(tid):
                return await checkout._start_payment_for_link(
                    "token", checkout.StartIn(method="mope"), links[tid],
                )

            await prepare("pos-first")
            assert (await start("pos-first"))["status"] == "pending"
            assert "pos-first" in provider_calls
            assert (await db.invoices.find_one({
                "company_id": "company", "id": "pos-first-pos",
            }))["rent_checkout_reservation"].startswith("pos-preparation:")
            assert "online_rent_claim_id" not in await db.tenants.find_one({"id": "pos-first"})

            online = asyncio.create_task(start("online-first"))
            await asyncio.wait_for(entered.wait(), 10)
            with pytest.raises(HTTPException) as error:
                await prepare("online-first")
            assert error.value.status_code == 409
            assert (await prepare("independent"))["amount_cents"] == 10000
            assert (await pos_invoice_preparation.prepare_invoice(
                db, company_id="other-company", tenant_id="online-first",
                invoice_id="online-first-pos", request_id="other-company",
            ))["amount_cents"] == 10000
            release.set()
            assert (await online)["status"] == "pending"
            assert "online_rent_claim_id" not in await db.tenants.find_one({"id": "online-first"})
            with pytest.raises(HTTPException) as error:
                await prepare("online-first")
            assert error.value.status_code == 409

            async def competing_pos():
                try:
                    await prepare("race")
                    return True
                except HTTPException as error:
                    assert error.status_code == 409
                    return False
                finally:
                    pos_finished.set()

            async def competing_online():
                try:
                    await start("race")
                    return True
                except HTTPException as error:
                    assert error.status_code == 409
                    return False

            _, online_won = await asyncio.wait_for(
                asyncio.gather(competing_pos(), competing_online()), 15,
            )
            assert online_won and "race" in provider_calls

            with pytest.raises(HTTPException) as error:
                await start("uncertain")
            assert error.value.status_code == 502
            tenant = await db.tenants.find_one({"id": "uncertain"})
            assert tenant["online_rent_claim_state"] == "review"
            assert tenant["online_rent_claim_provider"] == "mope"
            with pytest.raises(HTTPException):
                await prepare("uncertain")
            assert (await start("uncertain"))["status"] == "review"
            assert provider_calls.count("uncertain") == 1

            cancelled = asyncio.create_task(start("cancelled"))
            await asyncio.wait_for(cancel_entered.wait(), 10)
            cancelled.cancel()
            with pytest.raises(asyncio.CancelledError):
                await cancelled
            assert (await db.tenants.find_one({"id": "cancelled"}))["online_rent_claim_state"] == "review"
            with pytest.raises(HTTPException):
                await prepare("cancelled")

            with pytest.raises(HTTPException):
                await checkout._start_payment_for_link(
                    "token", checkout.StartIn(method="creditcard"), links["preflight"],
                )
            assert "online_rent_claim_id" not in await db.tenants.find_one({"id": "preflight"})

            review_context = {
                "db": db, "HTTPException": HTTPException, "Response": Response, "Depends": Depends,
                "get_current_user": lambda: None, "company_id_of": lambda user: user["company_id"],
                "iso": lambda date: date.isoformat(), "now_utc": checkout._now, "timedelta": timedelta,
            }
            overview = server_function("payment_review_needed", review_context)
            review = await overview(Response(), {"company_id": "company"})
            assert any(row["id"] == "link-uncertain" and row["kind"] == "betaallink"
                       for row in review["items"])
        finally:
            release.set()
            cancel_release.set()
            pos_finished.set()
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("kind", ["termijnen", "restschuld"])
def test_online_plan_or_debt_start_is_serialized_with_pos(monkeypatch, kind):
    import pos_invoice_preparation

    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_online_pos_kind_test_{uuid.uuid4().hex}"
        db = client[name]
        now = checkout._now()
        entered, release, pos_finished = asyncio.Event(), asyncio.Event(), asyncio.Event()
        calls = []

        async def provider(company_id, tenant_id, *args, **kwargs):
            calls.append(tenant_id)
            if tenant_id == "online-first":
                entered.set()
                await asyncio.wait_for(release.wait(), 10)
            elif tenant_id == "race":
                await asyncio.wait_for(pos_finished.wait(), 10)
            elif tenant_id == "uncertain":
                raise TimeoutError("unconfirmed provider response")
            return {"payment_id": f"provider-{tenant_id}", "url": "https://example.test/payment"}

        monkeypatch.setattr(_deps, "db", db)
        monkeypatch.setattr(_deps, "enrich_rent_invoices", AsyncMock(side_effect=lambda rows: rows))
        monkeypatch.setattr(_deps, "plan_payment_core", _build_pay_core(db, {
            "new_id": lambda: uuid.uuid4().hex, "iso": lambda date: date.isoformat(),
            "now_utc": checkout._now, "next_receipt_number": AsyncMock(return_value="B001"),
        }))
        monkeypatch.setattr(checkout, "_methods", AsyncMock(return_value=[{"id": "mope"}]))
        monkeypatch.setattr(checkout, "_origin", lambda: "https://example.test")
        monkeypatch.setattr(checkout, "_summary", AsyncMock(side_effect=lambda link: link))
        monkeypatch.setattr(checkout.mope, "_create_request", AsyncMock(side_effect=provider))
        try:
            tenants = ("pos-first", "online-first", "race", "uncertain", "preflight")
            tenant_docs = [{"id": tid, "company_id": "company"} for tid in tenants]
            if kind == "restschuld":
                for tenant in tenant_docs:
                    tenant.update({"status": "archived", "move_out_deposit_id": "departure",
                                   "outstanding_after_move_out": 100, "currency_at_move_out": "SRD"})
            await db.tenants.insert_many(tenant_docs)
            await db.invoices.insert_many([
                {"id": f"{tid}-{suffix}", "company_id": "company", "tenant_id": tid,
                 "currency": "SRD", "status": "open", "amount": 100, "paid_amount": 0}
                for tid in tenants for suffix in ("online", "pos")
            ])
            if kind == "termijnen":
                await db.payment_plans.insert_many([
                    {"id": f"plan-{tid}", "company_id": "company", "tenant_id": tid,
                     "status": "active", "currency": "SRD", "invoice_ids": [f"{tid}-online"]}
                    for tid in tenants
                ])
                await db.payment_plan_installments.insert_many([
                    {"id": f"due-{tid}", "plan_id": f"plan-{tid}", "sequence": 1,
                     "amount": 40, "status": "pending", "due_date": "2000-01-01"}
                    for tid in tenants
                ])
            links = {tid: {
                "id": f"link-{tid}", "status": "open", "company_id": "company", "tenant_id": tid,
                "kind": kind, "currency": "SRD", "invoice_ids": [], "invoice_snapshot": [],
                "installment_ids": [f"due-{tid}"], "move_out_deposit_id": "departure",
                "amount_cents": 4000, "created_at": now, "expires_at": now + timedelta(days=1),
            } for tid in tenants}
            await db.rent_checkouts.insert_many(list(links.values()))

            async def prepare(tid):
                return await pos_invoice_preparation.prepare_invoice(
                    db, company_id="company", tenant_id=tid, invoice_id=f"{tid}-pos", request_id=tid,
                )

            async def start(tid, method="mope"):
                return await checkout._start_payment_for_link(
                    "token", checkout.StartIn(method=method), links[tid],
                )

            await prepare("pos-first")
            with pytest.raises(HTTPException) as error:
                await start("pos-first")
            assert error.value.status_code == 409
            assert "pos-first" not in calls
            assert "online_rent_claim_id" not in await db.tenants.find_one({"id": "pos-first"})

            online = asyncio.create_task(start("online-first"))
            await asyncio.wait_for(entered.wait(), 10)
            with pytest.raises(HTTPException) as error:
                await prepare("online-first")
            assert error.value.status_code == 409
            release.set()
            assert (await online)["status"] == "pending"
            assert "online_rent_claim_id" not in await db.tenants.find_one({"id": "online-first"})
            with pytest.raises(HTTPException):
                await prepare("online-first")

            async def competing_pos():
                try:
                    await prepare("race")
                    return True
                except HTTPException as error:
                    assert error.status_code == 409
                    return False
                finally:
                    pos_finished.set()

            async def competing_online():
                try:
                    await start("race")
                    return True
                except HTTPException as error:
                    assert error.status_code == 409
                    return False

            pos_won, online_won = await asyncio.wait_for(
                asyncio.gather(competing_pos(), competing_online()), 15,
            )
            assert pos_won != online_won
            assert ("race" in calls) == online_won

            with pytest.raises(HTTPException) as error:
                await start("uncertain")
            assert error.value.status_code == 502
            assert (await db.tenants.find_one({"id": "uncertain"}))["online_rent_claim_state"] == "review"
            with pytest.raises(HTTPException):
                await prepare("uncertain")
            assert (await start("uncertain"))["status"] == "review"
            assert calls.count("uncertain") == 1

            with pytest.raises(HTTPException):
                await start("preflight", method="creditcard")
            assert "online_rent_claim_id" not in await db.tenants.find_one({"id": "preflight"})
        finally:
            release.set()
            pos_finished.set()
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("case", [
    "scoped-start", "fresh-retry", "private-pending", "currency", "owner-revoked",
    "source-revoked", "source-expired", "source-paid", "revoke-during-start", "parallel-start",
    "late-original-receipt", "late-retry-receipt", "receipt-after-retransfer", "review-settled",
    "stale-start", "stale-history", "missing-target", "cycle-target", "different-tenant",
    "provider-error", "creation-error", "tracking-error", "null-revocation", "duplicate-receipt-review",
    "unavailable-old-first", "unavailable-new-first", "unavailable-current-retry",
    "finality-old-first", "finality-new-first", "finality-already-paid",
    "legacy-finality-old-first", "legacy-finality-new-first", "legacy-finality-already-paid",
    "legacy-finality-other-initiator", "legacy-finality-foreign-invoice",
    "legacy-finality-other-reason", "legacy-finality-settled", "legacy-finality-currency",
    "legacy-finality-double-retry", "legacy-finality-revoked", "legacy-finality-expired",
])
def test_transferred_legacy_link_preserves_capability_scope(monkeypatch, case):
    url = os.environ.get("TEST_MONGO_URL")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, serverSelectionTimeoutMS=5000)
        name = f"surirent_checkout_test_{uuid.uuid4().hex}"
        db = client[name]
        now = checkout._now()
        token, personal_token = "c" * 32, "b" * 32
        entered, release = asyncio.Event(), asyncio.Event()
        try:
            await db.payments.create_index("rent_checkout_id", unique=True, sparse=True)
            await db.rent_checkouts.create_index("id", unique=True)
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.companies.insert_one({"id": "company", "name": "Test"})
            await db.invoices.insert_many([
                {"id": "a", "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                 "amount": 60.0, "paid_amount": 0.0, "status": "open", "invoice_number": "F001",
                 "period_month": 1, "period_year": 2026, "rent_checkout_reservation": "old-attempt"},
                {"id": "secret", "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                 "amount": 40.0, "paid_amount": 0.0, "status": "open", "invoice_number": "PRIVATE-F002",
                 "period_month": 1, "period_year": 2026},
                {"id": "usd", "company_id": "company", "tenant_id": "tenant", "currency": "USD",
                 "amount": 25.0, "paid_amount": 0.0, "status": "open", "invoice_number": "PRIVATE-USD",
                 "period_month": 1, "period_year": 2026},
            ])
            old = {
                "id": "old", "token_hash": checkout._hash(token), "status": "transferred",
                "transfer_target": "personal", "company_id": "company", "tenant_id": "tenant",
                "currency": "SRD", "invoice_ids": ["a"], "selected_invoice_ids": ["a"],
                "invoice_snapshot": [{"id": "a", "invoice_number": "F001", "period_month": 1,
                                      "period_year": 2026, "remaining_amount": 60}],
                "amount_cents": 6000, "attempt_id": "old-attempt", "provider_id": "old-provider",
                "method": "uni5pay_link", "created_at": now - timedelta(days=1),
                "expires_at": now - timedelta(seconds=1) if case == "source-expired" else now + timedelta(days=3),
            }
            if case == "source-revoked":
                old["revoked_at"] = now
            if case == "legacy-finality-revoked":
                old["revoked_at"] = now
            if case == "legacy-finality-expired":
                old["expires_at"] = now - timedelta(seconds=1)
            if case == "null-revocation":
                old["revoked_at"] = None
            if case == "missing-target":
                old["transfer_target"] = "missing"
            if case == "cycle-target":
                old["transfer_target"] = "old"
            personal = {
                "id": "personal", "token_hash": checkout._hash(personal_token), "status": "open",
                "permanent_link": True, "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                "invoice_ids": ["a", "secret"], "invoice_snapshot": [], "amount_cents": 10000,
                "created_at": now, "expires_at": now + timedelta(days=7), "superseded_pending": True,
                "superseded_attempts": [{
                    "provider_id": "old-provider", "attempt_id": "old-attempt", "reservation_id": "old-attempt",
                    "method": "uni5pay_link", "currency": "SRD", "amount_cents": 6000,
                    "selected_invoice_ids": ["a"], "status": "pending", "source_checkout_id": "old",
                }],
            }
            if case == "owner-revoked":
                personal.pop("permanent_link")
                personal["revoked_at"] = now
            if case == "different-tenant":
                personal["tenant_id"] = "other-tenant"
            if case == "currency":
                personal.update({"currency": "USD", "invoice_ids": ["usd"], "amount_cents": 2500})
            if case in {"private-pending", "duplicate-receipt-review"}:
                personal.update({"status": "pending", "provider_id": "private-provider", "attempt_id": "private-attempt",
                                 "method": "uni5pay_link", "amount_cents": 10000,
                                 "selected_invoice_ids": ["a", "secret"],
                                 "invoice_snapshot": [{"id": "secret", "invoice_number": "PRIVATE-F002"}],
                                 "payment": {"url": "https://payment.uni5pay.sr/private-provider"}})
                await db.invoices.update_one({"id": "a"}, {"$set": {"rent_checkout_reservation": "private-attempt"}})
                await db.invoices.update_one({"id": "secret"}, {"$set": {"rent_checkout_reservation": "private-attempt"}})
            if case == "review-settled":
                personal["status"] = "review"
                await db.invoices.update_one({"id": "a"}, {"$set": {"paid_amount": 60.0, "status": "paid"}})
            if case.startswith("finality-"):
                personal.update({
                    "status": "review", "review_reason": "uni5pay_finality_unconfirmed",
                    "provider_id": "old-provider", "attempt_id": "old-attempt", "method": "uni5pay_link",
                    "amount_cents": 6000, "selected_invoice_ids": ["a"],
                    "invoice_snapshot": old["invoice_snapshot"],
                })
                personal.pop("superseded_pending")
                personal.pop("superseded_attempts")
            if case.startswith("legacy-finality-"):
                personal.update({
                    "status": "review", "review_reason": "uni5pay_finality_unconfirmed",
                    "provider_id": "old-provider", "attempt_id": "old-attempt", "method": "uni5pay_link",
                    "amount_cents": 6000, "selected_invoice_ids": ["a"],
                    "invoice_snapshot": old["invoice_snapshot"], "legacy_initiator": "old",
                })
                personal.pop("superseded_pending")
                personal.pop("superseded_attempts")
                if case == "legacy-finality-other-initiator":
                    personal["legacy_initiator"] = "another-link"
                if case == "legacy-finality-foreign-invoice":
                    personal["selected_invoice_ids"] = ["a", "secret"]
                if case == "legacy-finality-other-reason":
                    personal["review_reason"] = "cash_payment_unconfirmed"
                if case == "legacy-finality-currency":
                    personal["currency"] = "USD"
                if case == "legacy-finality-settled":
                    await db.invoices.update_one({"id": "a"}, {"$set": {"paid_amount": 60.0, "status": "paid"}})
            await db.rent_checkouts.insert_many([old, personal])
            monkeypatch.setattr(_deps, "db", db)
            monkeypatch.setattr(_deps, "company_id_of", lambda user: user.get("company_id"))
            monkeypatch.setattr(_deps, "enrich_rent_invoices", AsyncMock(side_effect=lambda rows: rows))
            monkeypatch.setattr(_deps, "broadcast_company_event", AsyncMock())
            monkeypatch.setattr(checkout, "_methods", AsyncMock(return_value=[{"id": "uni5pay_link", "label": "Uni5Pay+"}]))
            monkeypatch.setattr(checkout, "_origin", lambda: "https://app.example.test")
            monkeypatch.setattr(checkout.uni5pay, "consume_uni5pay_payment", AsyncMock())
            statuses = {"old-provider": "paid" if case == "source-paid" else "pending",
                        "new-provider": "pending", "newer-provider": "pending", "private-provider": "pending"}
            unavailable = {"old": case.startswith("unavailable-")}
            unavailable["current"] = False
            providers = iter(["new-provider", "newer-provider"])

            async def create_provider(*args, **kwargs):
                if case == "creation-error":
                    raise HTTPException(502, "Provider niet bereikbaar")
                provider_id = next(providers)
                if case == "revoke-during-start":
                    entered.set()
                    await release.wait()
                return {"id": provider_id, "payment_link": f"https://payment.uni5pay.sr/{provider_id}"}

            async def provider(link, attempt=None):
                item = attempt or link
                if case == "provider-error":
                    raise HTTPException(502, "Provider niet bereikbaar")
                if unavailable["old"] and item["provider_id"] == "old-provider":
                    raise checkout.uni5pay.provider.ProviderUnavailable(502, "Provider tijdelijk niet bereikbaar")
                if unavailable["current"] and item["provider_id"] == "new-provider":
                    raise checkout.uni5pay.provider.ProviderUnavailable(502, "Provider tijdelijk niet bereikbaar")
                return {"status": statuses[item["provider_id"]], "original_amount": str(item["amount_cents"] / 100),
                        "currency": item["currency"]}

            monkeypatch.setattr(checkout.uni5pay, "_create_request", AsyncMock(side_effect=create_provider))
            monkeypatch.setattr(checkout, "_provider_tx", AsyncMock(side_effect=provider))
            monkeypatch.setattr(checkout, "_superseded_provider_tx", AsyncMock(side_effect=provider))
            context = {
                "db": db, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
                "Optional": Optional, "List": List, "asyncio": asyncio, "payment_audit": payment_audit,
                "_next_receipt_number": AsyncMock(side_effect=lambda: uuid.uuid4().hex),
                "new_id": lambda: uuid.uuid4().hex, "iso": lambda date: date.isoformat(),
                "now_utc": checkout._now, "_notify_tenant_payment": AsyncMock(),
                "_reconcile_power_after_payment": AsyncMock(), "_sync_plan_installments_with_invoice": AsyncMock(),
            }
            for function in ("_apply_payment_to_invoice", "_allocate_payment_to_invoices",
                             "_create_payment_doc", "_book_rent_checkout"):
                server_function(function, context)
            monkeypatch.setattr(_deps, "book_rent_checkout", context["_book_rent_checkout"])
            body = checkout.StartIn(method="uni5pay_link", invoice_ids=["a"])
            if case.startswith("legacy-finality-"):
                if case in {"legacy-finality-revoked", "legacy-finality-expired"}:
                    with pytest.raises(HTTPException) as unavailable_link:
                        await checkout.new_payment(token, Response())
                    assert unavailable_link.value.status_code == 410
                    owner = await db.rent_checkouts.find_one({"id": "personal"})
                    assert owner["provider_id"] == "old-provider" and not owner.get("superseded_attempts")
                    return
                summary = await checkout.checkout(token, Response())
                assert summary["status"] == "review"
                assert "PRIVATE" not in str(summary) and "secret" not in str(summary)
                eligible = case in {"legacy-finality-old-first", "legacy-finality-new-first",
                                    "legacy-finality-already-paid", "legacy-finality-double-retry"}
                assert bool(summary.get("can_start_new_payment")) is eligible
                if not eligible:
                    if case == "legacy-finality-settled":
                        with pytest.raises(HTTPException) as settled:
                            await checkout.new_payment(token, Response())
                        assert settled.value.status_code == 409
                    else:
                        result = await checkout.new_payment(token, Response())
                        assert result["status"] == "review" and not result.get("can_start_new_payment")
                    owner = await db.rent_checkouts.find_one({"id": "personal"})
                    assert owner["provider_id"] == "old-provider" and not owner.get("superseded_attempts")
                    return
                if case == "legacy-finality-double-retry":
                    outcomes = await asyncio.gather(checkout.new_payment(token, Response()),
                                                    checkout.new_payment(token, Response()), return_exceptions=True)
                    assert any(isinstance(item, dict) and item["status"] == "open" for item in outcomes)
                    owner = await db.rent_checkouts.find_one({"id": "personal"})
                    assert len(owner["superseded_attempts"]) == 1
                    checkout.uni5pay._create_request.assert_not_awaited()
                    return
                assert (await checkout.new_payment(token, Response()))["status"] == "open"
                owner = await db.rent_checkouts.find_one({"id": "personal"})
                assert owner["superseded_attempts"][0]["source_checkout_id"] == "old"
                assert owner["superseded_attempts"][0]["provider_id"] == "old-provider"
                if case == "legacy-finality-already-paid":
                    statuses["old-provider"] = "paid"
                    result = await checkout.start_payment(token, body, Response())
                    assert "PRIVATE" not in str(result) and "secret" not in str(result)
                    checkout.uni5pay._create_request.assert_not_awaited()
                    assert await db.payments.count_documents({"uni5pay_transaction_id": "old-provider"}) == 1
                    assert (await db.invoices.find_one({"id": "a"}))["paid_amount"] == 60
                    return
                result = await checkout.start_payment(token, body, Response())
                assert result["status"] == "pending" and "PRIVATE" not in str(result) and "secret" not in str(result)
                statuses["old-provider"] = statuses["new-provider"] = "paid"
                owner = await db.rent_checkouts.find_one({"id": "personal"}, {"_id": 0})
                if case == "legacy-finality-old-first":
                    await checkout._sync_superseded(owner)
                    await checkout._sync(await db.rent_checkouts.find_one({"id": "personal"}, {"_id": 0}), force=True)
                else:
                    await checkout._sync(owner, force=True)
                    await checkout._sync_superseded(await db.rent_checkouts.find_one({"id": "personal"}, {"_id": 0}))
                payments = await db.payments.find({"company_id": "company", "tenant_id": "tenant"}).to_list(None)
                assert len(payments) == 2 and len({payment["rent_checkout_id"] for payment in payments}) == 2
                if case == "legacy-finality-old-first":
                    assert any(payment.get("status") == "allocation_review"
                               and payment.get("allocation_review_reason") == "rent_invoice_reserved_by_other_payment"
                               for payment in payments)
                    assert any(payment.get("status") == "approved" for payment in payments)
                    assert sum(payment.get("duplicate_receipt_amount", 0) for payment in payments) == 0
                else:
                    assert sum(payment.get("duplicate_receipt_amount", 0) for payment in payments) == 60
                    assert any(payment.get("duplicate_receipt_state") == "review" for payment in payments)
                assert (await db.invoices.find_one({"id": "a"}))["paid_amount"] == 60
                assert (await db.invoices.find_one({"id": "secret"}))["paid_amount"] == 0
                return
            if case.startswith("finality-"):
                summary = await checkout.checkout(personal_token, Response())
                assert summary["status"] == "review" and summary["can_start_new_payment"]
                result = await checkout.new_payment(personal_token, Response())
                assert result["status"] == "open"
                owner = await db.rent_checkouts.find_one({"id": "personal"})
                assert owner["superseded_attempts"][0]["provider_id"] == "old-provider"
                assert owner["superseded_attempts"][0]["review_reason"] == "uni5pay_finality_unconfirmed"
                if case == "finality-already-paid":
                    statuses["old-provider"] = "paid"
                    await checkout.start_payment(personal_token, body, Response())
                    checkout.uni5pay._create_request.assert_not_awaited()
                    assert await db.payments.count_documents({"uni5pay_transaction_id": "old-provider"}) == 1
                    assert (await db.invoices.find_one({"id": "a"}))["paid_amount"] == 60
                    return
                assert (await checkout.start_payment(personal_token, body, Response()))["status"] == "pending"
                statuses["old-provider"] = statuses["new-provider"] = "paid"
                owner = await db.rent_checkouts.find_one({"id": "personal"}, {"_id": 0})
                if case == "finality-old-first":
                    await checkout._sync_superseded(owner)
                    await checkout._sync(await db.rent_checkouts.find_one({"id": "personal"}, {"_id": 0}), force=True)
                else:
                    await checkout._sync(owner, force=True)
                    await checkout._sync_superseded(await db.rent_checkouts.find_one({"id": "personal"}, {"_id": 0}))
                payments = await db.payments.find({"company_id": "company", "tenant_id": "tenant"}).to_list(None)
                assert len(payments) == 2 and len({payment["rent_checkout_id"] for payment in payments}) == 2
                if case == "finality-old-first":
                    assert any(payment.get("status") == "allocation_review"
                               and payment.get("allocation_review_reason") == "rent_invoice_reserved_by_other_payment"
                               for payment in payments)
                    assert any(payment.get("status") == "approved" for payment in payments)
                    assert sum(payment.get("duplicate_receipt_amount", 0) for payment in payments) == 0
                else:
                    assert sum(payment.get("duplicate_receipt_amount", 0) for payment in payments) == 60
                    assert any(payment.get("duplicate_receipt_state") == "review" for payment in payments)
                assert (await db.invoices.find_one({"id": "a"}))["paid_amount"] == 60
                return
            if case in {"source-revoked", "source-expired"}:
                with pytest.raises(HTTPException) as error:
                    await checkout.checkout(token, Response())
                assert error.value.status_code == 410
                return
            if case in {"missing-target", "cycle-target", "different-tenant", "provider-error"}:
                with pytest.raises(HTTPException):
                    await checkout.checkout(token, Response())
                checkout.uni5pay._create_request.assert_not_awaited()
                return
            summary = await checkout.checkout(token, Response())
            assert "PRIVATE" not in str(summary) and "secret" not in str(summary)
            if case == "review-settled":
                assert summary["status"] == "review"
                return
            if case == "source-paid":
                assert summary["status"] == "paid"
                assert summary["receipt_number"]
                assert (await db.invoices.find_one({"id": "a"}))["paid_amount"] == 60
                return
            if case == "null-revocation":
                await checkout.admin_revoke_checkout_link("old", {"company_id": "company", "role": "admin"})
                with pytest.raises(HTTPException) as revoked:
                    await checkout.checkout(token, Response())
                assert revoked.value.status_code == 410
                return
            if case == "duplicate-receipt-review":
                statuses["private-provider"] = "paid"
                source = await db.rent_checkouts.find_one({"id": "old"}, {"_id": 0})
                await checkout._legacy_target(source, force=True)
                statuses["old-provider"] = "paid"
                target = await checkout._legacy_target(source, force=True)
                assert (await checkout._legacy_summary(source, target))["status"] == "review"
                return
            if case == "private-pending":
                assert summary["status"] == "processing" and not summary.get("payment")
                assert (await checkout.start_payment(token, body, Response()))["status"] == "processing"
                assert (await checkout.new_payment(token, Response()))["status"] == "processing"
                checkout.uni5pay._create_request.assert_not_awaited()
                return
            if case in {"stale-start", "stale-history"}:
                stale = await db.rent_checkouts.find_one({"id": "personal"}, {"_id": 0})
                await db.rent_checkouts.update_one({"id": "personal"}, {"$push": {"superseded_attempts": {
                    "provider_id": "another-provider", "attempt_id": "another-attempt",
                    "reservation_id": "another-attempt", "currency": "SRD", "amount_cents": 4000,
                    "selected_invoice_ids": ["secret"], "status": "pending", "method": "uni5pay_link",
                }}})
                if case == "stale-history":
                    statuses["old-provider"] = "paid"
                    await checkout._sync_superseded(stale)
                    assert await db.payments.count_documents({}) == 0
                else:
                    monkeypatch.setattr(checkout, "_sync_superseded", AsyncMock(side_effect=lambda link, **kwargs: link))
                    await checkout._start_payment_for_link(personal_token, body, stale)
                    checkout.uni5pay._create_request.assert_not_awaited()
                owner = await db.rent_checkouts.find_one({"id": "personal"})
                assert owner["status"] == "open" and len(owner["superseded_attempts"]) == 2
                return
            assert summary["status"] == "open" and summary["amount"] == 60
            with pytest.raises(HTTPException) as invalid:
                await checkout.start_payment(token, checkout.StartIn(method="uni5pay_link", invoice_ids=["secret"]), Response())
            assert invalid.value.status_code == 400
            if case in {"creation-error", "tracking-error"}:
                if case == "tracking-error":
                    collection_type = type(db.rent_checkouts)
                    original_update = collection_type.update_one

                    async def fail_tracking(collection, query, update, *args, **kwargs):
                        if "legacy_attempt_ids" in update.get("$addToSet", {}):
                            raise RuntimeError("unconfirmed tracking write")
                        return await original_update(collection, query, update, *args, **kwargs)

                    monkeypatch.setattr(collection_type, "update_one", fail_tracking)
                with pytest.raises(HTTPException) as error:
                    await checkout.start_payment(token, body, Response())
                assert error.value.status_code == 502
                assert (await db.rent_checkouts.find_one({"id": "personal"}))["status"] == "review"
                assert (await checkout.checkout(token, Response()))["status"] == "review"
                if case == "tracking-error":
                    checkout.uni5pay._create_request.assert_not_awaited()
                return
            if case == "revoke-during-start":
                pending = asyncio.create_task(checkout.start_payment(token, body, Response()))
                await asyncio.wait_for(entered.wait(), 10)
                with pytest.raises(HTTPException) as busy:
                    await checkout.admin_revoke_checkout_link("old", {"company_id": "company", "role": "admin"})
                assert busy.value.status_code == 409
                release.set()
                result = await pending
                await checkout.admin_revoke_checkout_link("old", {"company_id": "company", "role": "admin"})
                with pytest.raises(HTTPException) as revoked:
                    await checkout.checkout(token, Response())
                assert revoked.value.status_code == 410
            elif case == "parallel-start":
                outcomes = await asyncio.gather(checkout.start_payment(token, body, Response()),
                                                checkout.start_payment(token, body, Response()),
                                                return_exceptions=True)
                assert any(isinstance(item, dict) and item["status"] == "pending" for item in outcomes)
                result = next(item for item in outcomes if isinstance(item, dict) and item["status"] == "pending")
                checkout.uni5pay._create_request.assert_awaited_once()
            else:
                result = await checkout.start_payment(token, body, Response())
            assert result["status"] == "pending" and result["amount"] == 60
            assert result["payment"]["url"].endswith("new-provider")
            assert checkout.uni5pay._create_request.await_args.kwargs["return_url"] == f"https://app.example.test/huur/{token}"
            assert "PRIVATE" not in str(result) and "secret" not in str(result)
            owner = await db.rent_checkouts.find_one({"id": "personal"})
            assert owner["legacy_initiator"] == "old" and owner["currency"] == "SRD"
            assert owner["selected_invoice_ids"] == ["a"]
            assert owner["attempt_id"] in (await db.rent_checkouts.find_one({"id": "old"}))["legacy_attempt_ids"]
            if case.startswith("unavailable-"):
                assert owner["superseded_pending"] and owner["superseded_attempts"][0]["provider_id"] == "old-provider"
            if case in {"unavailable-old-first", "unavailable-new-first"}:
                unavailable["old"] = False
                statuses["old-provider"] = statuses["new-provider"] = "paid"
                if case == "unavailable-old-first":
                    await checkout._sync_superseded(owner)
                    await checkout._sync(await db.rent_checkouts.find_one({"id": "personal"}, {"_id": 0}), force=True)
                else:
                    await checkout._sync(owner, force=True)
                    await checkout._sync_superseded(await db.rent_checkouts.find_one({"id": "personal"}, {"_id": 0}))
                payments = await db.payments.find({"company_id": "company", "tenant_id": "tenant"}).to_list(None)
                assert len(payments) == 2 and len({payment["rent_checkout_id"] for payment in payments}) == 2
                if case == "unavailable-old-first":
                    assert any(payment.get("status") == "allocation_review"
                               and payment.get("allocation_review_reason") == "rent_invoice_reserved_by_other_payment"
                               for payment in payments)
                    assert any(payment.get("status") == "approved" for payment in payments)
                    assert sum(payment.get("duplicate_receipt_amount", 0) for payment in payments) == 0
                else:
                    assert sum(payment.get("duplicate_receipt_amount", 0) for payment in payments) == 60
                    assert any(payment.get("duplicate_receipt_state") == "review" for payment in payments)
                assert (await db.invoices.find_one({"id": "a"}))["paid_amount"] == 60
                assert (await db.invoices.find_one({"id": "secret"}))["paid_amount"] == 0
                assert "secret" not in str(await checkout.checkout(token, Response()))
            if case == "unavailable-current-retry":
                unavailable["old"] = False
                unavailable["current"] = True
                assert (await checkout.new_payment(token, Response()))["status"] == "open"
                retry = await checkout.start_payment(token, body, Response())
                assert retry["status"] == "pending" and retry["payment"]["url"].endswith("newer-provider")
                owner = await db.rent_checkouts.find_one({"id": "personal"})
                assert {item["provider_id"] for item in owner["superseded_attempts"]} == {"old-provider", "new-provider"}
                assert owner["provider_id"] == "newer-provider"
                assert "secret" not in str(retry)
            if case == "fresh-retry":
                assert (await checkout.new_payment(token, Response()))["status"] == "open"
                result = await checkout.start_payment(token, body, Response())
                assert result["payment"]["url"].endswith("newer-provider")
                assert checkout.uni5pay._create_request.await_count == 2
            if case in {"late-original-receipt", "late-retry-receipt", "receipt-after-retransfer"}:
                if case != "late-original-receipt":
                    assert (await checkout.new_payment(token, Response()))["status"] == "open"
                    await checkout.start_payment(token, body, Response())
                statuses["old-provider" if case == "late-original-receipt" else "new-provider"] = "paid"
                if case == "receipt-after-retransfer":
                    source = await db.rent_checkouts.find_one({"id": "old"}, {"_id": 0})
                    await checkout._legacy_target(source, force=True)
                    await db.rent_checkouts.update_one(
                        {"id": "personal"},
                        {"$pull": {"superseded_attempts": {"provider_id": "new-provider"}}},
                    )
                source = await db.rent_checkouts.find_one({"id": "old"}, {"_id": 0})
                target = await checkout._legacy_target(source, force=True)
                receipt = await checkout._legacy_summary(source, target)
                if case in {"late-original-receipt", "late-retry-receipt", "receipt-after-retransfer"}:
                    assert receipt["status"] == "pending"
                    provider_id = "old-provider" if case == "late-original-receipt" else "new-provider"
                    payment = await db.payments.find_one({"uni5pay_transaction_id": provider_id})
                    assert payment["status"] == "allocation_review"
                    assert payment["allocation_review_reason"] == "rent_invoice_reserved_by_other_payment"
                    invoice = await db.invoices.find_one({"id": "a"})
                    owner = await db.rent_checkouts.find_one({"id": "personal"})
                    assert invoice["paid_amount"] == 0
                    assert invoice["rent_checkout_reservation"] == owner["attempt_id"]
                else:
                    assert receipt["status"] == "paid" and receipt["receipt_number"]
                    assert (await checkout.continue_checkout(token, Response()))["status"] == "settled"
                    assert (await checkout.checkout(token, Response()))["status"] == "settled"
        finally:
            release.set()
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("scenario_name", [
    "old-first", "new-first", "concurrent", "old-paid-before-start", "active",
    "null-revocation", "revoked", "provider-error", "cash", "interrupted",
    "legacy-id", "other-tenant", "old-inflight", "double-start", "multiple-prior",
    "prior-only", "inconsistent-history", "other-current-provider", "multi-cash", "history-inflight",
    "other-currency", "unconfirmed-failure", "open-untracked", "confirmed-failure", "paid-unpublished",
    "retransfer", "retransfer-legacy-initiator", "active-cash", "active-concurrent",
    "active-inflight", "active-retransfer", "active-old-retry",
    "active-old-paid", "active-provider-error", "active-interrupted", "active-double-start",
    "active-revoke-transfer",
])
def test_transfer_expired_legacy_uni5pay_with_real_mongodb(monkeypatch, scenario_name):
    url = os.environ.get("TEST_MONGO_URL")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, serverSelectionTimeoutMS=5000)
        name = f"surirent_checkout_test_{uuid.uuid4().hex}"
        db = client[name]
        now = checkout._now()
        token = "b" * 32
        try:
            await db.payments.create_index("rent_checkout_id", unique=True, sparse=True)
            await db.rent_checkouts.create_index("id", unique=True)
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.companies.insert_one({"id": "company", "name": "Test"})
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                "amount": 100.0, "paid_amount": 0.0, "status": "open", "invoice_number": "F001",
                "period_month": 1, "period_year": 2026, "rent_checkout_reservation": "old-attempt",
            })
            old = {
                "id": "old", "token_hash": checkout._hash("c" * 32), "status": "pending",
                "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                "invoice_ids": ["invoice"], "selected_invoice_ids": ["invoice"], "invoice_snapshot": [],
                "amount_cents": 10000, "attempt_id": "old-attempt", "provider_id": "old-provider",
                "method": "uni5pay_link", "created_at": now - timedelta(days=10),
                "expires_at": now + timedelta(days=1) if scenario_name.startswith("active")
                or scenario_name in {"null-revocation", "revoked"}
                else now - timedelta(days=1),
            }
            if scenario_name == "revoked":
                old["revoked_at"] = now
            if scenario_name == "null-revocation":
                old["revoked_at"] = None
            if scenario_name == "legacy-id":
                old.pop("attempt_id")
                await db.invoices.update_one({"id": "invoice"}, {"$set": {"rent_checkout_reservation": "old"}})
            if scenario_name == "other-tenant":
                old["tenant_id"] = "another-tenant"
            if scenario_name in {"multiple-prior", "prior-only", "inconsistent-history", "other-current-provider",
                                 "multi-cash", "history-inflight", "other-currency", "unconfirmed-failure",
                                 "open-untracked", "confirmed-failure", "paid-unpublished"}:
                multiple = scenario_name in {"multiple-prior", "multi-cash", "other-currency"}
                prior_id = "older-provider" if multiple else "old-provider"
                prior_reservation = "older-attempt" if multiple else "old-attempt"
                old["superseded_attempts"] = [{
                    "provider_id": prior_id, "method": "uni5pay_link", "amount_cents": 10000,
                    "currency": "SRD", "reservation_id": prior_reservation, "attempt_id": prior_reservation,
                    "selected_invoice_ids": ["invoice"], "status": "pending",
                }]
                old["superseded_pending"] = scenario_name != "inconsistent-history"
            if scenario_name == "other-currency":
                await db.invoices.insert_one({
                    "id": "usd", "company_id": "company", "tenant_id": "tenant", "currency": "USD",
                    "amount": 25.0, "paid_amount": 0.0, "status": "open", "invoice_number": "F002",
                    "period_month": 1, "period_year": 2026, "rent_checkout_reservation": "older-attempt",
                })
                old["superseded_attempts"][0].update({
                    "currency": "USD", "amount_cents": 2500, "selected_invoice_ids": ["usd"],
                })
            if scenario_name in {"prior-only", "history-inflight"}:
                old["status"] = "open"
                old.pop("provider_id")
            if scenario_name == "open-untracked":
                old.update({"status": "open", "provider_id": "untracked-provider"})
            if scenario_name == "unconfirmed-failure":
                old["status"] = "failed"
            if scenario_name == "confirmed-failure":
                old.update({"status": "failed", "method": "creditcard", "provider_id": "cancelled-stripe",
                            "failure_confirmed": True})
            if scenario_name == "paid-unpublished":
                old["status"] = "paid"
            if scenario_name == "other-current-provider":
                old["method"] = "mope"
            await db.rent_checkouts.insert_many([old, {
                "id": "personal", "token_hash": checkout._hash(token), "status": "open", "permanent_link": True,
                "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                "invoice_ids": ["invoice"], "invoice_snapshot": [], "amount_cents": 10000,
                "created_at": now, "expires_at": now + timedelta(days=7),
            }])
            monkeypatch.setattr(_deps, "db", db)
            monkeypatch.setattr(_deps, "company_id_of", lambda user: user.get("company_id"))
            monkeypatch.setattr(_deps, "enrich_rent_invoices", AsyncMock(side_effect=lambda rows: rows))
            monkeypatch.setattr(_deps, "broadcast_company_event", AsyncMock())
            monkeypatch.setattr(checkout, "_methods", AsyncMock(return_value=[{"id": "uni5pay_link", "label": "Uni5Pay+"}]))
            monkeypatch.setattr(checkout, "_origin", lambda: "https://app.example.test")
            monkeypatch.setattr(checkout.uni5pay, "consume_uni5pay_payment", AsyncMock())
            provider_ids = iter(["new-provider", "next-provider"])

            async def create_provider(*args, **kwargs):
                provider_id = next(provider_ids)
                return {"id": provider_id, "payment_link": f"https://payment.uni5pay.sr/{provider_id}"}

            monkeypatch.setattr(checkout.uni5pay, "_create_request", AsyncMock(side_effect=create_provider))
            statuses = {"old-provider": "paid" if scenario_name in {"old-paid-before-start", "active-old-paid"} else "pending",
                        "new-provider": "pending", "older-provider": "pending", "next-provider": "pending"}
            fail_once = scenario_name in {"provider-error", "active-provider-error"}
            provider_entered, release_provider = asyncio.Event(), asyncio.Event()

            async def provider(link, attempt=None):
                nonlocal fail_once
                payment = attempt or link
                if scenario_name in {"old-inflight", "active-inflight"} and attempt is None and payment["provider_id"] == "old-provider":
                    provider_entered.set()
                    await release_provider.wait()
                if scenario_name == "history-inflight" and attempt and link["id"] == "old":
                    provider_entered.set()
                    await release_provider.wait()
                if fail_once and payment["provider_id"] == "old-provider":
                    fail_once = False
                    raise HTTPException(502, "Provider niet bereikbaar")
                return {"status": statuses[payment["provider_id"]],
                        "original_amount": str(payment["amount_cents"] / 100), "currency": payment["currency"]}

            monkeypatch.setattr(checkout, "_provider_tx", AsyncMock(side_effect=provider))
            monkeypatch.setattr(checkout, "_superseded_provider_tx", AsyncMock(side_effect=provider))
            context = {
                "db": db, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
                "Optional": Optional, "List": List, "asyncio": asyncio, "payment_audit": payment_audit,
                "_next_receipt_number": AsyncMock(side_effect=lambda: uuid.uuid4().hex),
                "new_id": lambda: uuid.uuid4().hex, "iso": lambda date: date.isoformat(),
                "now_utc": checkout._now, "_notify_tenant_payment": AsyncMock(),
                "_reconcile_power_after_payment": AsyncMock(),
                "_sync_plan_installments_with_invoice": AsyncMock(),
            }
            for function in ("_apply_payment_to_invoice", "_allocate_payment_to_invoices",
                             "_create_payment_doc", "_book_rent_checkout"):
                server_function(function, context)
            monkeypatch.setattr(_deps, "book_rent_checkout", context["_book_rent_checkout"])
            assert (await checkout.checkout(token, Response()))["previous_external_payment"]
            body = checkout.StartIn(method="uni5pay_link")
            if scenario_name in {"interrupted", "active-interrupted"}:
                collection_type = type(db.rent_checkouts)
                original_update = collection_type.update_one

                async def fail_retirement(collection, query, update, *args, **kwargs):
                    if update.get("$set", {}).get("status") == "transferred":
                        raise RuntimeError("interrupted transfer")
                    return await original_update(collection, query, update, *args, **kwargs)

                monkeypatch.setattr(collection_type, "update_one", fail_retirement)
            if scenario_name in {"provider-error", "active-provider-error", "interrupted", "active-interrupted", "other-tenant",
                                 "inconsistent-history", "other-current-provider", "unconfirmed-failure",
                                 "open-untracked", "paid-unpublished"}:
                with pytest.raises(HTTPException):
                    await checkout.start_payment(token, body, Response())
                old_after = await db.rent_checkouts.find_one({"id": "old"})
                personal = await db.rent_checkouts.find_one({"id": "personal"})
                if scenario_name in {"other-tenant",
                                     "inconsistent-history", "other-current-provider", "unconfirmed-failure",
                                     "open-untracked", "paid-unpublished"}:
                    assert old_after["status"] == old["status"] and personal["status"] == "open"
                elif scenario_name in {"provider-error", "active-provider-error"}:
                    assert old_after["status"] == "transferred" and personal["status"] == "open"
                    assert personal["superseded_pending"]
                else:
                    assert old_after["status"] == personal["status"] == "review"
                    statuses["old-provider"] = "paid"
                    await checkout._check_review_providers(personal)
                    assert (await db.rent_checkouts.find_one({"id": "personal"}))["review_paid_provider_ids"] == ["old-provider"]
                checkout.uni5pay._create_request.assert_not_awaited()
                if scenario_name not in {"provider-error", "active-provider-error"}:
                    return
            inflight = None
            if scenario_name in {"old-inflight", "active-inflight", "history-inflight"}:
                old_link = await db.rent_checkouts.find_one({"id": "old"}, {"_id": 0})
                inflight = asyncio.create_task(checkout._sync(old_link, force=True) if scenario_name in {"old-inflight", "active-inflight"}
                                               else checkout._sync_superseded(old_link))
                await asyncio.wait_for(provider_entered.wait(), 10)
            if scenario_name == "active-revoke-transfer":
                transfer_started, release_transfer = asyncio.Event(), asyncio.Event()
                collection_type = type(db.rent_checkouts)
                original_update = collection_type.update_one

                async def pause_transfer(collection, query, update, *args, **kwargs):
                    result = await original_update(collection, query, update, *args, **kwargs)
                    if query.get("id") == "old" and update.get("$set", {}).get("status") == "transferring":
                        transfer_started.set()
                        await release_transfer.wait()
                    return result

                monkeypatch.setattr(collection_type, "update_one", pause_transfer)
                start = asyncio.create_task(checkout.start_payment(token, body, Response()))
                await asyncio.wait_for(transfer_started.wait(), 10)
                try:
                    with pytest.raises(HTTPException) as busy:
                        await checkout.admin_revoke_checkout_link("old", {"company_id": "company", "role": "admin"})
                    assert busy.value.status_code == 409
                finally:
                    release_transfer.set()
                result = await start
                await checkout.admin_revoke_checkout_link("old", {"company_id": "company", "role": "admin"})
                with pytest.raises(HTTPException) as revoked:
                    await checkout.checkout("c" * 32, Response())
                assert revoked.value.status_code == 410
            elif scenario_name in {"double-start", "active-double-start"}:
                results = await asyncio.gather(
                    checkout.start_payment(token, body, Response()),
                    checkout.start_payment(token, body, Response()), return_exceptions=True,
                )
                assert any(isinstance(result, dict) and result["status"] == "pending" for result in results)
                checkout.uni5pay._create_request.assert_awaited_once()
                result = next(result for result in results if isinstance(result, dict) and result["status"] == "pending")
            else:
                result = await checkout.start_payment(token, body, Response())
            old_after = await db.rent_checkouts.find_one({"id": "old"})
            assert old_after["status"] == "transferred"
            personal = await db.rent_checkouts.find_one({"id": "personal"}, {"_id": 0})
            assert personal["superseded_attempts"][0]["source_checkout_id"] == "old"
            if scenario_name in {"multiple-prior", "multi-cash", "other-currency"}:
                assert {item["provider_id"] for item in personal["superseded_attempts"]} == {
                    "older-provider", "old-provider",
                }
            if scenario_name in {"multiple-prior", "prior-only", "multi-cash", "history-inflight", "other-currency"}:
                assert not old_after["superseded_pending"]
            if scenario_name in {"old-paid-before-start", "active-old-paid"}:
                assert result["status"] in {"open", "settled"}
                assert (await db.invoices.find_one({"id": "invoice"}))["paid_amount"] == 100
                checkout.uni5pay._create_request.assert_not_awaited()
                return
            assert result["status"] == "pending"
            if (scenario_name.startswith("active") and scenario_name != "active-revoke-transfer") or scenario_name == "null-revocation":
                old_summary = await checkout.checkout("c" * 32, Response())
                assert old_summary["status"] == "processing" and not old_summary.get("payment")
                assert (await checkout.new_payment("c" * 32, Response()))["status"] == "processing"
            if scenario_name == "active-old-retry":
                assert (await checkout.new_payment(token, Response()))["status"] == "open"
                old_result = await checkout.start_payment(
                    "c" * 32, checkout.StartIn(method="uni5pay_link", invoice_ids=["invoice"]), Response(),
                )
                assert old_result["status"] == "pending"
                assert old_result["payment"]["url"].endswith("next-provider")
                assert checkout.uni5pay._create_request.await_args.kwargs["return_url"] == (
                    "https://app.example.test/huur/" + "c" * 32
                )
                statuses["old-provider"] = statuses["new-provider"] = statuses["next-provider"] = "paid"
                for _ in range(4):
                    personal = await db.rent_checkouts.find_one({"id": "personal"}, {"_id": 0})
                    await checkout._sync_superseded(personal)
                    personal = await db.rent_checkouts.find_one({"id": "personal"}, {"_id": 0})
                    await checkout._sync(personal, force=True)
                payments = await db.payments.find({"method": "uni5pay_link"}).to_list(None)
                assert len(payments) == len({payment["rent_checkout_id"] for payment in payments}) == 3
                duplicate_amount = sum(payment.get("duplicate_receipt_amount", 0) for payment in payments)
                assert duplicate_amount in {100, 200}
                if duplicate_amount == 100:
                    assert any(payment.get("status") == "allocation_review"
                               and payment.get("allocation_review_reason") == "rent_invoice_reserved_by_other_payment"
                               for payment in payments)
                assert all(payment.get("duplicate_receipt_state") == "review"
                           for payment in payments if payment.get("duplicate_receipt_amount"))
                assert (await db.invoices.find_one({"id": "invoice"}))["paid_amount"] == 100
                return
            if scenario_name in {"retransfer", "retransfer-legacy-initiator", "active-retransfer"}:
                if scenario_name == "retransfer-legacy-initiator":
                    await db.rent_checkouts.update_one(
                        {"id": "personal"}, {"$set": {"legacy_initiator": "old"}},
                    )
                await db.rent_checkouts.update_one(
                    {"id": "personal"}, {"$set": {"revoked_at": now}, "$unset": {"permanent_link": ""}},
                )
                next_token = "d" * 32
                await db.rent_checkouts.insert_one({
                    "id": "next", "token_hash": checkout._hash(next_token), "status": "open", "permanent_link": True,
                    "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                    "invoice_ids": ["invoice"], "invoice_snapshot": [], "amount_cents": 10000,
                    "created_at": now, "expires_at": now + timedelta(days=7),
                })
                assert (await checkout.start_payment(next_token, body, Response()))["status"] == "pending"
                intermediate = await db.rent_checkouts.find_one({"id": "personal"})
                assert intermediate["status"] == "transferred" and not intermediate["superseded_pending"]
                if scenario_name == "active-retransfer":
                    chained = await checkout.checkout("c" * 32, Response())
                    assert chained["status"] == "processing" and not chained.get("payment")
                latest = await db.rent_checkouts.find_one({"id": "next"}, {"_id": 0})
                assert {item["provider_id"]: item["source_checkout_id"]
                        for item in latest["superseded_attempts"]} == {
                            "old-provider": "old", "new-provider": (
                                "old" if scenario_name == "retransfer-legacy-initiator" else "personal"
                            ),
                        }
                statuses["old-provider"] = statuses["new-provider"] = statuses["next-provider"] = "paid"
                await checkout._sync(latest, force=True)
                for _ in range(3):
                    latest = await db.rent_checkouts.find_one({"id": "next"}, {"_id": 0})
                    await checkout._sync_superseded(latest)
                payments = await db.payments.find({"method": "uni5pay_link"}).to_list(None)
                assert len(payments) == len({payment["rent_checkout_id"] for payment in payments}) == 3
                assert (await db.invoices.find_one({"id": "invoice"}))["paid_amount"] == 100
                assert sum(payment.get("duplicate_receipt_amount", 0) for payment in payments) == 200
                return
            if inflight:
                statuses["old-provider"] = "paid"
                release_provider.set()
                assert (await inflight)["status"] == "transferred"
            if scenario_name in {"cash", "active-cash", "multi-cash"}:
                cash = PaymentIn(tenant_id="tenant", amount=40, method="contant", currency="SRD",
                                 invoice_ids=["invoice"], acknowledge_online_payment_risk=True,
                                 cash_request_id="cash-request-0001")
                async with checkout.cash_payment_claims(cash, "company") as reservations:
                    await context["_create_payment_doc"](cash, company_id="company", cash_reservations=reservations)
            statuses["old-provider"] = statuses["new-provider"] = statuses["older-provider"] = "paid"
            personal = await db.rent_checkouts.find_one({"id": "personal"}, {"_id": 0})
            if scenario_name in {"concurrent", "active-concurrent"}:
                await asyncio.gather(checkout._sync(personal, force=True), checkout._sync_superseded(copy.deepcopy(personal)))
            elif scenario_name == "old-first":
                await checkout._sync_superseded(personal)
            else:
                await checkout._sync(personal, force=True)
            for _ in range(3):
                personal = await db.rent_checkouts.find_one({"id": "personal"}, {"_id": 0})
                await checkout._sync(personal, force=True)
                personal = await db.rent_checkouts.find_one({"id": "personal"}, {"_id": 0})
                await checkout._sync_superseded(personal)
            payments = await db.payments.find({"method": "uni5pay_link"}).to_list(None)
            expected_count = 3 if scenario_name in {"multiple-prior", "multi-cash", "other-currency"} else 2
            assert len(payments) == expected_count
            assert len({payment["rent_checkout_id"] for payment in payments}) == expected_count
            assert (await db.invoices.find_one({"id": "invoice"}))["paid_amount"] == 100
            if scenario_name == "other-currency":
                assert (await db.invoices.find_one({"id": "usd"}))["paid_amount"] == 25
                assert {payment["currency"] for payment in payments} == {"USD", "SRD"}
            if scenario_name == "old-first":
                assert any(payment.get("status") == "allocation_review"
                           and payment.get("allocation_review_reason") == "rent_invoice_reserved_by_other_payment"
                           for payment in payments)
                assert any(payment.get("status") == "approved" for payment in payments)
                assert sum(payment.get("duplicate_receipt_amount", 0) for payment in payments) == 0
            elif scenario_name in {"concurrent", "active-concurrent"}:
                duplicate_amount = sum(payment.get("duplicate_receipt_amount", 0) for payment in payments)
                assert duplicate_amount in {0, 100}
                if duplicate_amount == 0:
                    assert any(payment.get("status") == "allocation_review"
                               and payment.get("allocation_review_reason") == "rent_invoice_reserved_by_other_payment"
                               for payment in payments)
                else:
                    assert any(payment.get("duplicate_receipt_state") == "review"
                               for payment in payments if payment.get("duplicate_receipt_amount"))
            else:
                assert sum(payment.get("duplicate_receipt_amount", 0) for payment in payments) == (
                    140 if scenario_name in {"cash", "active-cash"} else 240 if scenario_name == "multi-cash"
                    else 200 if scenario_name == "multiple-prior" else 100
                )
                assert all(payment.get("duplicate_receipt_state") == "review"
                           for payment in payments if payment.get("duplicate_receipt_amount"))
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_permanent_link_index_and_legacy_migration_with_real_mongodb(monkeypatch):
    url = os.environ.get("TEST_MONGO_URL")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, serverSelectionTimeoutMS=5000)
        name = f"surirent_checkout_test_{uuid.uuid4().hex}"
        db = client[name]
        now = checkout._now()
        try:
            monkeypatch.setattr(_deps, "db", db)
            await checkout.ensure_permanent_link_index(db)
            index = (await db.rent_checkouts.index_information())["one_permanent_rent_link_per_tenant"]
            assert index["unique"] and index["partialFilterExpression"] == {"permanent_link": True}
            await db.tenants.insert_many([
                {"id": tenant, "company_id": company, "status": status}
                for company, tenant, status in [
                    ("company", "valid", "active"), ("other", "valid", "active"),
                    ("company", "expired", "active"), ("company", "uncertain", "active"),
                    ("company", "archived", "archived"),
                ]
            ])

            def link(identifier, tenant, *, company="company", age=0, expires=1, sms="accepted"):
                return {"id": identifier, "token_hash": checkout._hash(identifier), "status": "open",
                        "company_id": company, "tenant_id": tenant, "currency": "SRD",
                        "invoice_ids": ["invoice"], "created_at": now - timedelta(minutes=age),
                        "expires_at": now + timedelta(days=expires), "sms_status": sms}

            await db.rent_checkouts.insert_many([
                link("old", "valid", age=2),
                {**link("latest", "valid", age=1), "token_hash": checkout._hash("b" * 32)},
                link("other-company", "valid", company="other"),
                link("expired", "expired", expires=-1),
                link("previous-uncertain", "uncertain", age=2),
                link("uncertain", "uncertain", age=1, sms="unconfirmed"),
                link("archived", "archived"),
            ])
            await asyncio.gather(checkout.migrate_valid_legacy_links(), checkout.migrate_valid_legacy_links())
            await checkout.migrate_valid_legacy_links()
            permanent = await db.rent_checkouts.find({"permanent_link": True}).to_list(None)
            assert {row["id"] for row in permanent} == {"latest", "other-company"}
            with pytest.raises(DuplicateKeyError):
                await db.rent_checkouts.insert_one({**link("duplicate", "valid"), "permanent_link": True})
            assert not (await db.rent_checkouts.find_one({"id": "expired"})).get("permanent_link")
            await db.rent_checkouts.update_one({"id": "latest"}, {"$set": {"superseded_pending": True}})
            await db.invoices.insert_one({"id": "invoice", "company_id": "company", "tenant_id": "valid",
                                          "rent_checkout_reservation": "latest"})
            latest = await db.rent_checkouts.find_one({"id": "latest"})
            stale = {**latest, "expires_at": now - timedelta(seconds=1)}
            stale.pop("permanent_link")
            await checkout._expire_superseded_reservations(stale)
            assert (await db.rent_checkouts.find_one({"id": "latest"}))["permanent_link"] is True
            assert (await db.invoices.find_one({"id": "invoice"}))["rent_checkout_reservation"] == "latest"
            await db.rent_checkouts.update_one({"id": "latest"}, {"$set": {"expires_at": now - timedelta(days=1)}})
            assert (await checkout._load("b" * 32))["id"] == "latest"
            from settings_service import decrypt
            assert decrypt((await db.rent_checkouts.find_one({"id": "latest"}))["access_token_encrypted"]) == "b" * 32
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_delayed_sms_after_timeout_and_revocation_with_real_mongodb(monkeypatch):
    url = os.environ.get("TEST_MONGO_URL")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, serverSelectionTimeoutMS=5000)
        name = f"surirent_checkout_test_{uuid.uuid4().hex}"
        db = client[name]
        entered, release = asyncio.Event(), asyncio.Event()
        try:
            monkeypatch.setattr(_deps, "db", db)
            monkeypatch.setattr(_deps, "new_id", lambda: uuid.uuid4().hex)
            monkeypatch.setattr(_deps, "company_id_of", lambda user: user["company_id"])
            monkeypatch.setattr(_deps, "get_company_section", AsyncMock(return_value={"enabled": True, "budgetsms_sender": "Rental"}))
            monkeypatch.setattr(checkout, "_origin", lambda: "https://app.example.test")
            await checkout.ensure_permanent_link_index(db)

            async def send_sms(*args, **kwargs):
                if not entered.is_set():
                    entered.set()
                    await release.wait()
                return {"channel": "sms"}

            sender = AsyncMock(side_effect=send_sms)
            monkeypatch.setattr(_deps, "send_company_sms", sender)
            link = {"company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                    "amount_cents": 10000, "invoice_ids": ["invoice"]}
            tenant = {"phone": "+5978888888"}
            first = asyncio.create_task(checkout._deliver_checkout_sms(link, tenant))
            await asyncio.wait_for(entered.wait(), 10)
            current = await db.rent_checkouts.find_one({"permanent_link": True})
            with pytest.raises(HTTPException) as error:
                await checkout._deliver_checkout_sms(link, tenant)
            assert error.value.status_code == 409 and sender.await_count == 1
            with pytest.raises(HTTPException) as error:
                await checkout.admin_revoke_checkout_link(current["id"], {"company_id": "company", "role": "admin"})
            assert error.value.status_code == 409
            await db.rent_checkouts.update_one({"id": current["id"], "sms_status": "sending"},
                                               {"$set": {"sms_status": "unconfirmed"}})
            await checkout.admin_revoke_checkout_link(current["id"], {"company_id": "company", "role": "admin"})
            await checkout._deliver_checkout_sms(link, tenant)
            release.set()
            with pytest.raises(HTTPException) as error:
                await first
            assert error.value.status_code == 502
            old = await db.rent_checkouts.find_one({"id": current["id"]})
            assert old["sms_status"] == "unconfirmed" and old.get("revoked_at")
            assert await db.rent_checkouts.count_documents({"permanent_link": True}) == 1
            assert sender.await_count == 2
        finally:
            release.set()
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("existing", [False, True])
def test_concurrent_sms_reuses_one_link_with_real_mongodb(monkeypatch, existing):
    url = os.environ.get("TEST_MONGO_URL")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, serverSelectionTimeoutMS=5000)
        name = f"surirent_checkout_test_{uuid.uuid4().hex}"
        db = client[name]
        entered, release = asyncio.Event(), asyncio.Event()
        try:
            monkeypatch.setattr(_deps, "db", db)
            monkeypatch.setattr(_deps, "new_id", lambda: uuid.uuid4().hex)
            monkeypatch.setattr(_deps, "get_company_section", AsyncMock(return_value={"enabled": True, "budgetsms_sender": "Rental"}))
            monkeypatch.setattr(checkout, "_origin", lambda: "https://app.example.test")
            await checkout.ensure_permanent_link_index(db)
            if existing:
                from settings_service import encrypt
                now = checkout._now()
                token = "b" * 32
                await db.rent_checkouts.insert_one({
                    "id": "existing", "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                    "token_hash": checkout._hash(token), "access_token_encrypted": encrypt(token),
                    "status": "open", "sms_status": "accepted", "created_at": now,
                    "expires_at": now + timedelta(days=1), "invoice_ids": ["invoice"],
                })

            async def send_sms(*args, **kwargs):
                entered.set()
                await release.wait()
                return {"channel": "sms"}

            sender = AsyncMock(side_effect=send_sms)
            monkeypatch.setattr(_deps, "send_company_sms", sender)
            link = {"company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                    "amount_cents": 10000, "invoice_ids": ["invoice"]}
            tenant = {"phone": "+5978888888"}
            tasks = [asyncio.create_task(checkout._deliver_checkout_sms(link, tenant)) for _ in range(2)]
            await asyncio.wait_for(entered.wait(), 10)
            done, _ = await asyncio.wait(tasks, timeout=10, return_when=asyncio.FIRST_COMPLETED)
            assert len(done) == 1
            with pytest.raises(HTTPException) as error:
                next(iter(done)).result()
            assert error.value.status_code == 409 and sender.await_count == 1
            release.set()
            await asyncio.gather(*tasks, return_exceptions=True)
            assert await db.rent_checkouts.count_documents({"permanent_link": True}) == 1
            assert await db.rent_checkouts.count_documents({}) == 1
        finally:
            release.set()
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("order", ["old-first", "new-first", "concurrent", "cash-before-old", "switch-race"])
def test_currency_switch_tracks_late_uni5pay_with_real_mongodb(monkeypatch, order):
    url = os.environ.get("TEST_MONGO_URL")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, serverSelectionTimeoutMS=5000)
        name = f"surirent_checkout_test_{uuid.uuid4().hex}"
        db = client[name]
        now = checkout._now()
        token = "b" * 32
        entered, release = asyncio.Event(), asyncio.Event()
        try:
            await db.payments.create_index("rent_checkout_id", unique=True, sparse=True)
            await db.rent_checkouts.create_index("id", unique=True)
            await db.rent_checkouts.create_index("token_hash", unique=True)
            await checkout.ensure_permanent_link_index(db)
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.companies.insert_one({"id": "company", "name": "Test"})
            await db.invoices.insert_many([
                {"id": "srd", "company_id": "company", "tenant_id": "tenant",
                 "currency": "SRD", "amount": 100.0, "paid_amount": 0.0, "status": "open"},
                {"id": "usd", "company_id": "company", "tenant_id": "tenant",
                 "currency": "USD", "amount": 25.0, "paid_amount": 0.0, "status": "open"},
            ])
            await db.rent_checkouts.insert_one({
                "id": "link", "token_hash": checkout._hash(token), "status": "open",
                "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                "invoice_ids": ["srd"], "invoice_snapshot": [], "amount_cents": 10000,
                "created_at": now, "expires_at": now + timedelta(days=7),
                "permanent_link": True, "sms_status": "accepted",
            })
            monkeypatch.setattr(_deps, "db", db)
            monkeypatch.setattr(_deps, "enrich_rent_invoices", AsyncMock(side_effect=lambda rows: rows))
            monkeypatch.setattr(_deps, "broadcast_company_event", AsyncMock())
            monkeypatch.setattr(checkout, "_origin", lambda: "https://app.example.test")
            monkeypatch.setattr(checkout, "_methods", AsyncMock(side_effect=lambda company, currency: [
                {"id": "uni5pay_link", "label": "Uni5Pay"} if currency == "SRD" else {"id": "mope", "label": "Mope"}
            ]))
            monkeypatch.setattr(checkout.uni5pay, "_create_request", AsyncMock(return_value={
                "id": "old-provider", "payment_link": "https://payment.uni5pay.sr/test",
            }))
            monkeypatch.setattr(checkout.mope, "_create_request", AsyncMock(return_value={
                "payment_id": "new-provider", "url": "https://pay.example.test",
            }))
            monkeypatch.setattr(checkout.uni5pay, "consume_uni5pay_payment", AsyncMock())
            monkeypatch.setattr(checkout.mope, "consume_mope_payment", AsyncMock())
            statuses = {"old-provider": "pending", "new-provider": "pending"}

            async def current_provider(link):
                if link["method"] == "uni5pay_link":
                    return {"status": statuses["old-provider"], "original_amount": "100", "currency": "SRD"}
                return {"status": statuses["new-provider"], "amount_cents": 2500, "currency": "USD"}

            async def old_provider(link, attempt):
                if order == "switch-race":
                    entered.set()
                    await release.wait()
                return {"status": statuses["old-provider"], "original_amount": "100", "currency": "SRD"}

            monkeypatch.setattr(checkout, "_provider_tx", AsyncMock(side_effect=current_provider))
            monkeypatch.setattr(checkout, "_superseded_provider_tx", AsyncMock(side_effect=old_provider))
            context = {
                "db": db, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
                "Optional": Optional, "List": List, "asyncio": asyncio, "payment_audit": payment_audit,
                "_next_receipt_number": AsyncMock(side_effect=lambda: uuid.uuid4().hex),
                "new_id": lambda: uuid.uuid4().hex, "iso": lambda date: date.isoformat(),
                "now_utc": checkout._now, "_notify_tenant_payment": AsyncMock(),
                "_reconcile_power_after_payment": AsyncMock(), "_sync_plan_installments_with_invoice": AsyncMock(),
            }
            for function in ("_apply_payment_to_invoice", "_allocate_payment_to_invoices",
                             "_create_payment_doc", "_book_rent_checkout"):
                server_function(function, context)
            monkeypatch.setattr(_deps, "book_rent_checkout", context["_book_rent_checkout"])
            await checkout.start_payment(token, checkout.StartIn(method="uni5pay_link", invoice_ids=["srd"]), Response())
            await checkout.new_payment(token, Response())
            if order == "switch-race":
                statuses["old-provider"] = "paid"
                late = asyncio.create_task(checkout._sync_superseded(
                    await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0})))
                await asyncio.wait_for(entered.wait(), 10)
            switched = await checkout.select_currency(token, checkout.CurrencyIn(currency="USD"), Response())
            assert switched["currency"] == "USD"
            if order == "switch-race":
                release.set()
                assert (await late)["currency"] == "USD"
                checkout.uni5pay.consume_uni5pay_payment.assert_not_awaited()
            started = await checkout.start_payment(token, checkout.StartIn(method="mope", invoice_ids=["usd"]), Response())
            if order == "switch-race":
                assert started["status"] == "open" and started["currency"] == "USD"
                checkout.mope._create_request.assert_not_awaited()
                await checkout.start_payment(token, checkout.StartIn(method="mope", invoice_ids=["usd"]), Response())
            if order == "cash-before-old":
                cash = PaymentIn(tenant_id="tenant", amount=40, method="contant", currency="SRD",
                                 invoice_ids=["srd"], acknowledge_online_payment_risk=True,
                                 cash_request_id="cash-request-0001")
                async with checkout.cash_payment_claims(cash, "company") as reservations:
                    await context["_create_payment_doc"](cash, company_id="company", cash_reservations=reservations)
            statuses.update({"old-provider": "paid", "new-provider": "paid"})
            link = await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0})
            if order in {"old-first", "cash-before-old"}:
                await checkout._sync_superseded(link)
                await checkout._sync(await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0}), force=True)
            elif order == "new-first":
                await checkout._sync(link, force=True)
                await checkout._sync_superseded(await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0}))
            else:
                await asyncio.gather(checkout._sync(link, force=True), checkout._sync_superseded(copy.deepcopy(link)))
                for _ in range(3):
                    link = await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0})
                    await checkout._sync(link, force=True)
                    await checkout._sync_superseded(await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0}))
            link = await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0})
            assert link["status"] == "paid" and not link["superseded_pending"]
            assert (await db.invoices.find_one({"id": "srd"}))["paid_amount"] == 100
            assert (await db.invoices.find_one({"id": "usd"}))["paid_amount"] == 25
            payments = await db.payments.find({"method": {"$in": ["uni5pay_link", "mope"]}}).to_list(None)
            assert {(payment["currency"], payment["amount"]) for payment in payments} == {("SRD", 100), ("USD", 25)}
            assert sum(payment.get("duplicate_receipt_amount", 0) for payment in payments) == (
                40 if order == "cash-before-old" else 0
            )
        finally:
            release.set()
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_currency_switch_racing_payment_start_never_mixes_amounts(monkeypatch):
    url = os.environ.get("TEST_MONGO_URL")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, serverSelectionTimeoutMS=5000)
        name = f"surirent_checkout_test_{uuid.uuid4().hex}"
        db = client[name]
        now = checkout._now()
        token = "b" * 32
        entered, release = asyncio.Event(), asyncio.Event()
        try:
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.companies.insert_one({"id": "company", "name": "Test"})
            await db.invoices.insert_many([
                {"id": "srd", "company_id": "company", "tenant_id": "tenant",
                 "currency": "SRD", "amount": 100.0, "paid_amount": 0.0, "status": "open"},
                {"id": "usd", "company_id": "company", "tenant_id": "tenant",
                 "currency": "USD", "amount": 25.0, "paid_amount": 0.0, "status": "open"},
            ])
            await db.rent_checkouts.insert_one({
                "id": "link", "token_hash": checkout._hash(token), "status": "open",
                "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                "invoice_ids": ["srd"], "invoice_snapshot": [], "amount_cents": 10000,
                "created_at": now, "expires_at": now + timedelta(days=7), "permanent_link": True,
            })
            monkeypatch.setattr(_deps, "db", db)
            monkeypatch.setattr(_deps, "enrich_rent_invoices", AsyncMock(side_effect=lambda rows: rows))

            async def methods(company, currency):
                if asyncio.current_task().get_name() == "stale-payment":
                    entered.set()
                    await release.wait()
                return [{"id": "mope", "label": "Mope"}]

            monkeypatch.setattr(checkout, "_methods", methods)
            provider = AsyncMock()
            monkeypatch.setattr(checkout.mope, "_create_request", provider)
            stale = asyncio.create_task(
                checkout.start_payment(token, checkout.StartIn(method="mope", invoice_ids=["srd"]), Response()),
                name="stale-payment",
            )
            await asyncio.wait_for(entered.wait(), 10)
            switched = await checkout.select_currency(token, checkout.CurrencyIn(currency="USD"), Response())
            assert switched["currency"] == "USD"
            release.set()
            result = await stale
            assert result["currency"] == "USD" and result["status"] == "open"
            provider.assert_not_awaited()
            assert not (await db.invoices.find_one({"id": "srd"})).get("rent_checkout_reservation")
            assert not (await db.invoices.find_one({"id": "usd"})).get("rent_checkout_reservation")
        finally:
            release.set()
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("order", ["old-before-new", "paid-before-start", "old-first", "new-first",
                                  "concurrent", "full-cash", "inflight-before-cash", "double-start",
                                  "legacy-new-first", "different-checkout", "same-balance-old-first",
                                  "same-balance-new-first", "same-balance-concurrent", "unavailable-old-first",
                                  "unavailable-mope-old-first", "unavailable-mope-new-first",
                                  "initial-unavailable-old-first", "initial-unavailable-new-first"])
def test_replaced_uni5pay_attempts_with_real_mongodb(monkeypatch, order):
    url = os.environ.get("TEST_MONGO_URL")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, serverSelectionTimeoutMS=5000)
        name = f"surirent_checkout_test_{uuid.uuid4().hex}"
        db = client[name]
        now = checkout._now()
        token = "b" * 32
        try:
            await db.payments.create_index("rent_checkout_id", unique=True, sparse=True)
            await db.rent_checkouts.create_index("id", unique=True)
            await db.rent_checkouts.create_index("token_hash", unique=True)
            await db.tenants.insert_one({"id": "tenant", "company_id": "company", "apartment_id": "apartment"})
            await db.companies.insert_one({"id": "company", "name": "Test"})
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant",
                "currency": "SRD", "amount": 100.0, "paid_amount": 0.0, "status": "open",
                "invoice_number": "F001", "period_month": 1, "period_year": 2026,
            })
            await db.rent_checkouts.insert_one({
                "id": "link", "token_hash": checkout._hash(token), "status": "open",
                "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                "invoice_ids": ["invoice"], "invoice_snapshot": [], "amount_cents": 10000,
                "created_at": now, "expires_at": now + timedelta(days=7),
            })
            monkeypatch.setattr(_deps, "db", db)
            monkeypatch.setattr(_deps, "enrich_rent_invoices", AsyncMock(side_effect=lambda rows: rows))
            monkeypatch.setattr(_deps, "broadcast_company_event", AsyncMock())
            monkeypatch.setattr(checkout, "_methods", AsyncMock(return_value=[
                {"id": "uni5pay_link", "label": "Uni5Pay+"}, {"id": "mope", "label": "Mopé"},
            ]))
            monkeypatch.setattr(checkout, "_origin", lambda: "https://app.example.test")
            monkeypatch.setattr(checkout.uni5pay, "consume_uni5pay_payment", AsyncMock())
            monkeypatch.setattr(checkout.mope, "consume_mope_payment", AsyncMock())
            provider_ids = iter(["old-provider", "new-provider"])
            statuses = {"old-provider": "pending", "new-provider": "pending"}
            unavailable = {"old": order.startswith(("unavailable-", "initial-unavailable-"))}
            provider_entered, release_provider = asyncio.Event(), asyncio.Event()

            async def create_provider(*args, **kwargs):
                provider_id = next(provider_ids)
                return {"id": provider_id, "payment_link": f"https://payment.uni5pay.sr/{provider_id}"}

            async def current_provider(link):
                if order == "inflight-before-cash" and link["provider_id"] == "old-provider":
                    provider_entered.set()
                    await release_provider.wait()
                if order.startswith("initial-unavailable-") and unavailable["old"] and link["provider_id"] == "old-provider":
                    raise checkout.uni5pay.provider.ProviderUnavailable(502, "Provider tijdelijk niet bereikbaar")
                return {"status": statuses[link["provider_id"]], "original_amount": str(link["amount_cents"] / 100),
                        "amount_cents": link["amount_cents"], "currency": "SRD"}

            async def old_provider(link, attempt):
                if unavailable["old"]:
                    raise checkout.uni5pay.provider.ProviderUnavailable(502, "Provider tijdelijk niet bereikbaar")
                return {"status": statuses[attempt["provider_id"]], "original_amount": str(attempt["amount_cents"] / 100),
                        "currency": "SRD"}

            monkeypatch.setattr(checkout.uni5pay, "_create_request", AsyncMock(side_effect=create_provider))
            monkeypatch.setattr(checkout.mope, "_create_request", AsyncMock(return_value={
                "payment_id": "new-provider", "url": "https://pay.example.test/new",
            }))
            monkeypatch.setattr(checkout, "_provider_tx", AsyncMock(side_effect=current_provider))
            monkeypatch.setattr(checkout, "_superseded_provider_tx", AsyncMock(side_effect=old_provider))
            context = {
                "db": db, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
                "Optional": Optional, "List": List, "asyncio": asyncio, "payment_audit": payment_audit,
                "_next_receipt_number": AsyncMock(side_effect=lambda: uuid.uuid4().hex),
                "new_id": lambda: uuid.uuid4().hex, "iso": lambda date: date.isoformat(),
                "now_utc": checkout._now, "_notify_tenant_payment": AsyncMock(),
                "_reconcile_power_after_payment": AsyncMock(),
                "_sync_plan_installments_with_invoice": AsyncMock(),
            }
            for function in ("_apply_payment_to_invoice", "_allocate_payment_to_invoices",
                             "_create_payment_doc", "_book_rent_checkout"):
                server_function(function, context)
            monkeypatch.setattr(_deps, "book_rent_checkout", context["_book_rent_checkout"])
            await checkout.start_payment(token, checkout.StartIn(method="uni5pay_link"), Response())
            if order == "legacy-new-first":
                await db.rent_checkouts.update_one({"id": "link"}, {"$unset": {"attempt_id": ""}})
                await db.invoices.update_one({"id": "invoice"}, {"$set": {"rent_checkout_reservation": "link"}})
            inflight = None
            if order == "inflight-before-cash":
                statuses["old-provider"] = "paid"
                initial = await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0})
                inflight = asyncio.create_task(checkout._sync(initial, force=True))
                await asyncio.wait_for(provider_entered.wait(), 10)
            cash_amount = 0 if order.startswith(("same-balance-", "initial-unavailable-")) else (100 if order == "full-cash" else 40)
            if cash_amount:
                body = PaymentIn(tenant_id="tenant", amount=cash_amount, method="contant", currency="SRD",
                                 invoice_ids=["invoice"], acknowledge_online_payment_risk=True,
                                 cash_request_id="cash-request-0001")
                async with checkout.cash_payment_claims(body, "company") as reservations:
                    await context["_create_payment_doc"](body, company_id="company", cash_reservations=reservations)
            else:
                result = await checkout.new_payment(token, Response())
                assert result["status"] == "open" and result["amount"] == 100
            link = await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0})
            assert link["status"] == "open" and link["superseded_pending"]
            assert link["superseded_attempts"][0]["provider_id"] == "old-provider"
            if inflight:
                release_provider.set()
                assert (await inflight)["status"] == "open"
            if order == "different-checkout":
                await db.rent_checkouts.update_one({"id": "link"}, {"$set": {"expires_at": now - timedelta(seconds=1)}})
                link = await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0})
                await checkout._expire_superseded_reservations(link)
                await db.invoices.update_one({"id": "invoice"}, {"$set": {"rent_checkout_reservation": "other-attempt"}})
                statuses["old-provider"] = "paid"
                link = await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0})
                with pytest.raises(HTTPException) as error:
                    await checkout._sync_superseded(link)
                assert error.value.status_code == 502
                link = await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0})
                assert link["status"] == "review"
                await checkout._check_review_providers(link)
                link = await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0})
                assert link["review_paid_provider_ids"] == ["old-provider"]
                assert (await db.invoices.find_one({"id": "invoice"}))["rent_checkout_reservation"] == "other-attempt"
                checkout.uni5pay.consume_uni5pay_payment.assert_not_awaited()
                assert await db.payments.count_documents({"method": "uni5pay_link"}) == 0
                return
            if order in {"old-before-new", "paid-before-start", "full-cash", "inflight-before-cash"}:
                statuses["old-provider"] = "paid"
                if order == "paid-before-start":
                    result = await checkout.start_payment(
                        token, checkout.StartIn(method="uni5pay_link"), Response(),
                    )
                    assert result["status"] == "settled"
                    assert checkout.uni5pay._create_request.await_count == 1
                else:
                    await checkout._sync_superseded(link)
                assert (await checkout.checkout(token, Response()))["status"] == "settled"
            else:
                await checkout.start_payment(token, checkout.StartIn(method="uni5pay_link"), Response())
                link = await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0})
                assert link["provider_id"] == "new-provider" and link["amount_cents"] == (100 - cash_amount) * 100
                unavailable["old"] = False
                statuses["old-provider"] = "paid"
                statuses["new-provider"] = "paid"
                if order in {"old-first", "same-balance-old-first", "unavailable-old-first", "unavailable-mope-old-first", "initial-unavailable-old-first"}:
                    await checkout._sync_superseded(link)
                    await checkout._sync(await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0}), force=True)
                elif order in {"new-first", "legacy-new-first", "same-balance-new-first", "unavailable-mope-new-first", "initial-unavailable-new-first"}:
                    await checkout._sync(link, force=True)
                    await checkout._sync_superseded(await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0}))
                else:
                    await asyncio.gather(checkout._sync(link, force=True), checkout._sync_superseded(copy.deepcopy(link)))
                    for _ in range(3):
                        link = await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0})
                        await checkout._sync(link, force=True)
                        link = await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0})
                        await checkout._sync_superseded(link)
            link = await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0})
            assert link["superseded_attempts"][0]["status"] == "paid"
            assert not link["superseded_pending"]
            payments = await db.payments.find({"method": {"$in": ["uni5pay_link", "mope"]}}).to_list(None)
            assert len(payments) == (1 if order in {"old-before-new", "paid-before-start", "full-cash", "inflight-before-cash"} else 2)
            assert len({payment["rent_checkout_id"] for payment in payments}) == len(payments)
            assert (await db.invoices.find_one({"id": "invoice"}))["paid_amount"] == 100
            duplicate_amount = sum(payment.get("duplicate_receipt_amount", 0) for payment in payments)
            if order in {"old-first", "same-balance-old-first", "unavailable-old-first",
                         "unavailable-mope-old-first", "initial-unavailable-old-first"}:
                assert duplicate_amount == 0
                assert any(payment.get("status") == "allocation_review"
                           and payment.get("allocation_review_reason") == "rent_invoice_reserved_by_other_payment"
                           for payment in payments)
            elif order in {"concurrent", "double-start", "same-balance-concurrent"}:
                assert duplicate_amount in {0, 100}
                if duplicate_amount == 0:
                    assert any(payment.get("status") == "allocation_review"
                               and payment.get("allocation_review_reason") == "rent_invoice_reserved_by_other_payment"
                               for payment in payments)
            else:
                assert duplicate_amount == (
                    40 if order in {"old-before-new", "paid-before-start", "inflight-before-cash"} else 100
                )
            allocated = sum(allocation["amount"] for payment in payments for allocation in payment.get("allocations", []))
            assert allocated == 100 - cash_amount
            assert all(payment.get("duplicate_receipt_state") == "review"
                       for payment in payments if payment.get("duplicate_receipt_amount"))
            assert all(not payment.get("credit_remaining") for payment in payments)
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_latest_link_finds_new_invoice_and_preserves_old_link_scope_with_real_mongodb(monkeypatch):
    url = os.environ.get("TEST_MONGO_URL")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, serverSelectionTimeoutMS=5000)
        name = f"surirent_checkout_test_{uuid.uuid4().hex}"
        db = client[name]
        now = checkout._now()
        try:
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.companies.insert_one({"id": "company", "name": "Test"})
            await db.invoices.insert_many([
                {"id": invoice_id, "company_id": company, "tenant_id": tenant, "currency": currency,
                 "amount": amount, "paid_amount": 0, "status": "open"}
                for invoice_id, company, tenant, currency, amount in [
                    ("original", "company", "tenant", "SRD", 10),
                    ("new", "company", "tenant", "SRD", 20),
                    ("other-tenant", "company", "other", "SRD", 30),
                    ("other-currency", "company", "tenant", "USD", 40),
                ]
            ])
            common = {
                "status": "open", "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                "invoice_ids": ["original"], "invoice_snapshot": [], "amount_cents": 1000,
                "expires_at": now + timedelta(days=7), "sms_status": "accepted",
            }
            await db.rent_checkouts.insert_many([
                {**common, "id": "old", "token_hash": checkout._hash("a" * 32),
                 "created_at": now - timedelta(seconds=1)},
                {**common, "id": "latest", "token_hash": checkout._hash("b" * 32), "created_at": now},
            ])
            monkeypatch.setattr(_deps, "db", db)
            monkeypatch.setattr(_deps, "enrich_rent_invoices", AsyncMock(side_effect=lambda rows: rows))
            monkeypatch.setattr(checkout, "_methods", AsyncMock(return_value=[{"id": "mope"}]))
            monkeypatch.setattr(checkout, "_origin", lambda: "https://app.example.test")
            provider = AsyncMock(return_value={"payment_id": "provider", "url": "https://pay.example.test"})
            monkeypatch.setattr(checkout.mope, "_create_request", provider)

            old = await checkout.checkout("a" * 32, Response())
            latest = await checkout.checkout("b" * 32, Response())
            assert [row["id"] for row in old["invoices"]] == ["original"]
            assert {row["id"] for row in latest["invoices"]} == {"original", "new"}
            started = await checkout.start_payment(
                "b" * 32, checkout.StartIn(method="mope", invoice_ids=["new"]), Response(),
            )
            assert started["status"] == "pending" and started["amount"] == 20
            assert (await db.invoices.find_one({"id": "new"})).get("rent_checkout_reservation")
            assert not (await db.invoices.find_one({"id": "original"})).get("rent_checkout_reservation")
            provider.assert_awaited_once()
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_revoking_during_payment_preparation_prevents_provider_creation_with_real_mongodb(monkeypatch):
    url = os.environ.get("TEST_MONGO_URL")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, serverSelectionTimeoutMS=5000)
        name = f"surirent_checkout_test_{uuid.uuid4().hex}"
        db = client[name]
        token = "b" * 32
        now = checkout._now()
        try:
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant",
                "currency": "SRD", "amount": 100, "paid_amount": 0, "status": "open",
            })
            await db.rent_checkouts.insert_one({
                "id": "link", "token_hash": checkout._hash(token), "status": "open",
                "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                "invoice_ids": ["invoice"], "invoice_snapshot": [], "amount_cents": 10000,
                "created_at": now, "expires_at": now + timedelta(days=7),
            })
            monkeypatch.setattr(_deps, "db", db)
            monkeypatch.setattr(_deps, "company_id_of", lambda user: user.get("company_id"))
            monkeypatch.setattr(checkout, "_methods", AsyncMock(return_value=[{"id": "mope"}]))
            entered, release = asyncio.Event(), asyncio.Event()

            async def enrich(rows):
                entered.set()
                await release.wait()
                return rows

            monkeypatch.setattr(_deps, "enrich_rent_invoices", AsyncMock(side_effect=enrich))
            provider = AsyncMock()
            monkeypatch.setattr(checkout.mope, "_create_request", provider)
            pending = asyncio.create_task(checkout.start_payment(token, checkout.StartIn(method="mope"), Response()))
            try:
                await asyncio.wait_for(entered.wait(), 10)
                await checkout.admin_revoke_checkout_link("link", {"company_id": "company", "role": "admin"})
            finally:
                release.set()
            with pytest.raises(HTTPException) as error:
                await pending
            assert error.value.status_code == 410
            provider.assert_not_awaited()
            assert not (await db.invoices.find_one({"id": "invoice"})).get("rent_checkout_reservation")
            assert (await db.rent_checkouts.find_one({"id": "link"}))["revoked_at"]
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_review_continues_verifying_a_nonfinal_uni5pay_link_with_real_mongodb(monkeypatch):
    url = os.environ.get("TEST_MONGO_URL")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, serverSelectionTimeoutMS=5000)
        name = f"surirent_checkout_test_{uuid.uuid4().hex}"
        db = client[name]
        try:
            await db.rent_checkouts.insert_one({
                "id": "link", "company_id": "company", "tenant_id": "tenant", "status": "review",
                "currency": "SRD", "method": "uni5pay_link", "provider_id": "provider",
                "amount_cents": 10000,
            })
            await db.kiosk_uni5pay_payments.insert_one({
                "id": "provider", "company_id": "company", "tenant_id": "tenant",
                "mode": "test", "method": "link", "provider_method": "link", "status": "failed",
                "original_amount": "100.00", "currency": "SRD",
            })
            monkeypatch.setattr(_deps, "db", db)
            monkeypatch.setattr(checkout.uni5pay, "_config", AsyncMock(return_value={"test_api_key": "test-key"}))
            verify = AsyncMock(side_effect=["failed", "paid"])
            monkeypatch.setattr(checkout.uni5pay.provider, "_verified_provider_status", verify)
            link = await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0})
            await checkout._check_review_providers(link)
            assert (await db.kiosk_uni5pay_payments.find_one({"id": "provider"}))["status"] == "failed"
            assert not (await db.rent_checkouts.find_one({"id": "link"})).get("review_paid_provider_ids")
            await checkout._check_review_providers(link)
            assert (await db.kiosk_uni5pay_payments.find_one({"id": "provider"}))["status"] == "paid"
            assert (await db.rent_checkouts.find_one({"id": "link"}))["review_paid_provider_ids"] == ["provider"]
            assert await db.payments.count_documents({}) == 0
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("old_method", ["contant", "bank", "pin"])
@pytest.mark.parametrize("provider_method", ["mope", "uni5pay_link"])
def test_online_checkout_books_while_old_offline_review_remains_visible(monkeypatch, old_method, provider_method):
    url = os.environ.get("TEST_MONGO_URL")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, serverSelectionTimeoutMS=5000)
        name = f"surirent_online_review_{uuid.uuid4().hex}"
        db = client[name]
        token = "b" * 32
        now = checkout._now()
        try:
            await db.tenants.insert_one({
                "id": "tenant", "company_id": "company",
                "cash_rent_claim_id": "cash-rent:old", "cash_rent_claim_state": "review",
                "cash_rent_claim_method": old_method,
                "cash_rent_claim_started_at": "2026-01-01T00:00:00+00:00",
            })
            await db.companies.insert_one({"id": "company", "name": "Test"})
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                "amount": 100.0, "paid_amount": 0.0, "status": "open", "invoice_number": "F001",
                "period_month": 1, "period_year": 2026,
            })
            await db.rent_checkouts.insert_one({
                "id": "link", "token_hash": checkout._hash(token), "status": "open",
                "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                "invoice_ids": ["invoice"], "invoice_snapshot": [], "amount_cents": 10000,
                "created_at": now, "expires_at": now + timedelta(days=7),
            })
            monkeypatch.setattr(_deps, "db", db)
            monkeypatch.setattr(_deps, "enrich_rent_invoices", AsyncMock(side_effect=lambda rows: rows))
            monkeypatch.setattr(_deps, "broadcast_company_event", AsyncMock())
            monkeypatch.setattr(checkout, "_methods", AsyncMock(return_value=[{"id": provider_method}]))
            monkeypatch.setattr(checkout, "_origin", lambda: "https://app.example.test")
            monkeypatch.setattr(checkout.mope, "_create_request", AsyncMock(return_value={
                "payment_id": "provider", "url": "https://pay.example.test",
            }))
            monkeypatch.setattr(checkout.uni5pay, "_create_request", AsyncMock(return_value={
                "id": "provider", "payment_link": "https://pay.example.test",
            }))
            monkeypatch.setattr(checkout.mope, "consume_mope_payment", AsyncMock())
            monkeypatch.setattr(checkout.uni5pay, "consume_uni5pay_payment", AsyncMock())
            monkeypatch.setattr(checkout, "_provider_tx", AsyncMock(return_value={
                "status": "paid", "amount_cents": 10000, "original_amount": 100, "currency": "SRD",
            }))
            context = {
                "db": db, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
                "Optional": Optional, "List": List, "asyncio": asyncio, "payment_audit": payment_audit,
                "_next_receipt_number": AsyncMock(return_value="B001"),
                "new_id": lambda: uuid.uuid4().hex, "iso": lambda date: date.isoformat(),
                "now_utc": checkout._now, "_notify_tenant_payment": AsyncMock(),
                "_reconcile_power_after_payment": AsyncMock(), "_sync_plan_installments_with_invoice": AsyncMock(),
            }
            for function in ("_apply_payment_to_invoice", "_allocate_payment_to_invoices",
                             "_create_payment_doc", "_book_rent_checkout"):
                server_function(function, context)
            monkeypatch.setattr(_deps, "book_rent_checkout", context["_book_rent_checkout"])

            started = await checkout.start_payment(
                token, checkout.StartIn(method=provider_method, invoice_ids=["invoice"]), Response(),
            )
            assert started["status"] == "pending"
            link = await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0})
            assert (await checkout._sync(link, force=True))["status"] == "paid"
            tenant = await db.tenants.find_one({"id": "tenant", "company_id": "company"})
            assert tenant["cash_rent_claim_id"] == "cash-rent:old"
            assert tenant["cash_rent_claim_state"] == "review"
            assert tenant["cash_rent_claim_method"] == old_method
            assert "online_rent_claim_id" not in tenant
            assert (await db.invoices.find_one({"id": "invoice"}))["paid_amount"] == 100
            payment = await db.payments.find_one({"company_id": "company", "tenant_id": "tenant"})
            assert payment["amount"] == 100 and payment["status"] == "approved"
            overview = server_function("payment_review_needed", {
                "db": db, "HTTPException": HTTPException, "Response": Response, "Depends": Depends,
                "get_current_user": lambda: None, "company_id_of": lambda user: user["company_id"],
                "iso": lambda date: date.isoformat(), "now_utc": checkout._now, "timedelta": timedelta,
            })
            review = await overview(Response(), {"company_id": "company", "staff": True})
            assert any(row["tenant_id"] == "tenant"
                       and row["kind"] == ("contante-huurbetaling" if old_method == "contant"
                                           else "handmatige-huurbetaling")
                       for row in review["items"])
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_reusable_checkout_with_real_mongodb(monkeypatch):
    url = os.environ.get("TEST_MONGO_URL")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, serverSelectionTimeoutMS=5000)
        name = f"surirent_checkout_test_{uuid.uuid4().hex}"
        db = client[name]
        token = "a" * 32
        now = checkout._now()
        try:
            await db.payments.create_index("rent_checkout_id", unique=True, sparse=True)
            await db.rent_checkouts.create_index("id", unique=True)
            await db.rent_checkouts.create_index("token_hash", unique=True)
            await db.tenants.insert_one({"id": "tenant", "company_id": "company", "apartment_id": "apartment"})
            await db.companies.insert_one({"id": "company", "name": "Test"})
            await db.invoices.insert_many([
                {"id": invoice_id, "company_id": "company", "tenant_id": "tenant",
                 "currency": "SRD", "amount": amount, "paid_amount": 0.0, "status": "open",
                 "invoice_number": invoice_id, "period_month": month, "period_year": 2026}
                for invoice_id, amount, month in [("invoice-a", 1.0, 1), ("invoice-b", 2.0, 2)]
            ])
            await db.rent_checkouts.insert_one({
                "id": "link", "token_hash": checkout._hash(token), "status": "open",
                "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                "invoice_ids": ["invoice-a", "invoice-b"], "invoice_snapshot": [],
                "amount_cents": 300, "created_at": now, "expires_at": now + timedelta(days=7),
            })
            monkeypatch.setattr(_deps, "db", db)
            monkeypatch.setattr(_deps, "enrich_rent_invoices", AsyncMock(side_effect=lambda rows: rows))
            monkeypatch.setattr(_deps, "broadcast_company_event", AsyncMock())
            monkeypatch.setattr(checkout, "_methods", AsyncMock(return_value=[{"id": "mope"}]))
            monkeypatch.setattr(checkout, "_origin", lambda: "https://app.example.test")
            monkeypatch.setattr(checkout.mope, "consume_mope_payment", AsyncMock())

            started, release = asyncio.Event(), asyncio.Event()
            provider_count = 0

            async def create_provider(*args, **kwargs):
                nonlocal provider_count
                provider_count += 1
                if provider_count == 1:
                    started.set()
                    await release.wait()
                return {"payment_id": f"provider-{provider_count}", "url": "https://pay.example.test"}

            async def paid_provider(link):
                return {"status": "paid", "amount_cents": link["amount_cents"], "currency": "SRD"}

            monkeypatch.setattr(checkout.mope, "_create_request", AsyncMock(side_effect=create_provider))
            monkeypatch.setattr(checkout, "_provider_tx", AsyncMock(side_effect=paid_provider))
            receipt_number = iter(["B001", "B002"])
            context = {
                "db": db, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
                "Optional": Optional, "List": List, "asyncio": asyncio,
                "_next_receipt_number": AsyncMock(side_effect=lambda: next(receipt_number)),
                "new_id": lambda: uuid.uuid4().hex, "iso": lambda date: date.isoformat(),
                "now_utc": checkout._now, "_notify_tenant_payment": AsyncMock(),
                "_reconcile_power_after_payment": AsyncMock(),
                "_sync_plan_installments_with_invoice": AsyncMock(),
            }
            for function in ("_apply_payment_to_invoice", "_allocate_payment_to_invoices",
                             "_create_payment_doc", "_book_rent_checkout"):
                server_function(function, context)
            monkeypatch.setattr(_deps, "book_rent_checkout", AsyncMock(side_effect=context["_book_rent_checkout"]))

            first = asyncio.create_task(checkout.start_payment(
                token, checkout.StartIn(method="mope", invoice_ids=["invoice-a"]), Response(),
            ))
            second = asyncio.create_task(checkout.start_payment(
                token, checkout.StartIn(method="mope", invoice_ids=["invoice-b"]), Response(),
            ))
            try:
                await asyncio.wait_for(started.wait(), timeout=10)
                finished, _ = await asyncio.wait({first, second}, timeout=10, return_when=asyncio.FIRST_COMPLETED)
                assert len(finished) == 1
                completed = next(iter(finished))
                error = completed.exception()
                assert (isinstance(error, HTTPException) and error.status_code == 409
                        or error is None and completed.result()["status"] == "creating")
            finally:
                release.set()
            outcomes = await asyncio.gather(first, second, return_exceptions=True)
            assert len([item for item in outcomes if isinstance(item, dict) and item["status"] == "pending"]) == 1
            assert len([item for item in outcomes if
                        isinstance(item, HTTPException) and item.status_code == 409
                        or isinstance(item, dict) and item["status"] == "creating"]) == 1
            old_pending = await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0})
            selected = old_pending["selected_invoice_ids"][0]
            remaining = "invoice-b" if selected == "invoice-a" else "invoice-a"
            assert (await checkout._sync(copy.deepcopy(old_pending)))["status"] == "paid"
            reopened = await asyncio.gather(
                checkout.continue_checkout(token, Response()),
                checkout.continue_checkout(token, Response()),
            )
            assert all(item["status"] == "open" for item in reopened)
            assert len((await db.rent_checkouts.find_one({"id": "link"}))["completed_payments"]) == 1
            next_payment = await checkout.start_payment(
                token, checkout.StartIn(method="mope", invoice_ids=[remaining]), Response(),
            )
            assert next_payment["status"] == "pending"
            new_pending = await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0})
            assert new_pending["attempt_id"] != old_pending["attempt_id"]
            await checkout._release_invoices(old_pending)
            assert (await db.invoices.find_one({"id": remaining}))["rent_checkout_reservation"] == new_pending["attempt_id"]
            assert (await checkout._sync(old_pending))["status"] == "pending"
            assert (await checkout._sync(new_pending))["status"] == "paid"
            invoices = await db.invoices.find({}).sort("id", 1).to_list(None)
            payments = await db.payments.find({}).sort("receipt_number", 1).to_list(None)
            assert [row["paid_amount"] for row in invoices] == [1, 2]
            assert [row["amount"] for row in payments] == ([1, 2] if selected == "invoice-a" else [2, 1])
            assert len({row["rent_checkout_id"] for row in payments}) == 2
            assert all(row["rent_checkout_link_id"] == "link" for row in payments)
            assert provider_count == 2
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("method", ["contant", "bank"])
def test_manual_and_late_online_debt_with_real_mongodb(monkeypatch, method):
    url = os.environ.get("TEST_MONGO_URL")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, serverSelectionTimeoutMS=5000)
        name = f"surirent_checkout_test_{uuid.uuid4().hex}"
        db = client[name]
        link = {
            "id": "debt-link", "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
            "kind": "restschuld", "status": "pending", "method": "mope", "provider_id": "provider",
            "attempt_id": None, "amount_cents": 10000, "invoice_snapshot": [],
            "move_out_deposit_id": "departure", "attempted_at": checkout._now(),
        }
        try:
            await db.payments.create_index("rent_checkout_id", unique=True, sparse=True)
            await db.payments.create_index(
                [("company_id", 1), ("cash_request_id", 1)], unique=True,
                partialFilterExpression={"cash_request_id": {"$type": "string"}},
            )
            await db.tenants.insert_one({
                "id": "tenant", "company_id": "company", "status": "archived",
                "outstanding_after_move_out": 100.0, "currency_at_move_out": "SRD",
                "move_out_deposit_id": "departure", "debt_checkout_reservation": "debt-link",
            })
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant",
                "amount": 100.0, "paid_amount": 0.0, "status": "archived", "archived": True,
                "period_year": 2026, "period_month": 1,
            })
            await db.rent_checkouts.insert_one(link)
            monkeypatch.setattr(_deps, "db", db)
            monkeypatch.setattr(_deps, "company_id_of", lambda user: user.get("company_id"))
            monkeypatch.setattr(_deps, "broadcast_company_event", AsyncMock())
            monkeypatch.setattr(checkout.mope, "consume_mope_payment", AsyncMock())
            entered, release = asyncio.Event(), asyncio.Event()

            async def provider(_link):
                entered.set()
                await release.wait()
                return {"status": "paid", "amount_cents": 10000, "currency": "SRD"}

            monkeypatch.setattr(checkout, "_provider_tx", AsyncMock(side_effect=provider))
            context = {
                "__name__": __name__, "db": db, "BaseModel": BaseModel, "Field": checkout.Field,
                "Literal": Literal, "Optional": Optional, "HTTPException": HTTPException,
                "new_id": lambda: uuid.uuid4().hex, "now_utc": checkout._now,
                "iso": lambda value: value.isoformat(), "_next_receipt_number": AsyncMock(return_value="B001"),
                "_company_mope_routes": checkout.mope, "_company_uni5pay_routes": checkout.uni5pay,
                "_company_stripe_routes": checkout.cards,
            }
            for function in ("SettleDebtIn", "_consume_archived_debt_payment",
                             "_settle_archived_debt", "_book_debt_checkout"):
                server_function(function, context)
            monkeypatch.setattr(_deps, "book_debt_checkout", context["_book_debt_checkout"])
            body = context["SettleDebtIn"](method=method,
                                           cash_request_id="cash-debt-request-0001" if method == "contant" else None,
                                           expected_amount=100)
            online = asyncio.create_task(checkout._sync(copy.deepcopy(link), force=True))
            await asyncio.wait_for(entered.wait(), 10)
            try:
                async with checkout.cash_debt_checkout_claim(body, "tenant", "company") as claimed:
                    await context["_settle_archived_debt"]("tenant", body, "company", cash_checkout=claimed)
            finally:
                release.set()
            result = await online
            assert result["status"] == "paid"
            tenant = await db.tenants.find_one({"id": "tenant"})
            assert tenant["outstanding_after_move_out"] == 0
            assert "debt_checkout_reservation" not in tenant
            assert (await db.invoices.find_one({"id": "invoice"}))["paid_amount"] == 100
            online_payment = await db.payments.find_one({"rent_checkout_id": "debt-link"})
            manual_payment = await db.payments.find_one({"method": method})
            assert manual_payment["debt_checkout_id"] == "debt-link"
            if method == "bank":
                assert "cash_request_id" not in manual_payment
            assert online_payment["duplicate_receipt_amount"] == 100
            assert online_payment["duplicate_receipt_state"] == "review"
            assert await db.payments.count_documents({}) == 2
            await checkout.confirm_duplicate_refund(
                online_payment["id"], checkout.ConfirmDuplicateRefundIn(amount=100, currency="SRD"),
                {"company_id": "company", "role": "admin", "id": "admin"},
            )
            assert (await db.payments.find_one({"id": online_payment["id"]}))["duplicate_receipt_state"] == "refund_reported"
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("method", ["bank", "pin"])
@pytest.mark.parametrize("online_first", [False, True, "race"])
@pytest.mark.parametrize("manual_amount,expected_duplicate,expected_credit", [(80, 40, 0), (160, 60, 60)])
@pytest.mark.parametrize("kind", ["huur", "termijnen", "huur-later"])
@pytest.mark.parametrize("category", ["huur", "vooruitbetaling"])
def test_pending_invoice_approval_overlaps_online_checkout(
    monkeypatch, method, online_first, manual_amount, expected_duplicate, expected_credit, kind, category,
    selection="explicit",
):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=5000)
        name = f"surirent_pending_checkout_{uuid.uuid4().hex}"
        db = client[name]
        ocr_started = asyncio.get_running_loop().create_future()
        ocr_release = asyncio.Event()
        try:
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.companies.insert_one({"id": "company", "name": "Test"})
            reservation = "link" if kind == "termijnen" else "attempt"
            invoice = {
                "id": "invoice", "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                "amount": 100, "paid_amount": 0, "status": "open", "period_month": 1, "period_year": 2026,
            }
            if kind != "huur-later":
                invoice["rent_checkout_reservation"] = reservation
            await db.invoices.insert_one(invoice)
            if kind == "termijnen":
                await db.payment_plans.insert_one({
                    "id": "plan", "company_id": "company", "tenant_id": "tenant", "status": "active",
                    "currency": "SRD", "invoice_ids": ["invoice"], "total_amount": 100,
                    "payment_claim_id": "link", "payment_claim_state": "preparing",
                })
                await db.payment_plan_installments.insert_many([
                    {"id": "due", "plan_id": "plan", "sequence": 1, "amount": 60,
                     "status": "pending", "due_date": "2000-01-01"},
                    {"id": "future", "plan_id": "plan", "sequence": 2, "amount": 40,
                     "status": "pending", "due_date": "2999-01-01"},
                ])
            link = {
                "id": "link", "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                "kind": "huur" if kind == "huur-later" else kind,
                "status": "pending", "method": "mope", "provider_id": "provider",
                "amount_cents": 6000, "attempt_id": None if kind == "termijnen" else "attempt",
                "invoice_ids": ["invoice"], "selected_invoice_ids": ["invoice"],
                "installment_ids": ["due"],
                "installment_snapshot": [{"id": "due", "plan_id": "plan", "sequence": 1,
                                          "due_date": "2000-01-01", "amount": 60}],
                "installment_invoice_snapshot": [{key: invoice.get(key) for key in
                    ("id", "amount", "amount_due", "paid_amount", "currency", "status", "archived")}],
                "installment_plan_invoice_snapshot": [{"plan_id": "plan", "invoice_ids": ["invoice"]}],
            }
            if kind != "huur-later":
                await db.rent_checkouts.insert_one(link)
            monkeypatch.setattr(_deps, "db", db)
            monkeypatch.setattr(_deps, "broadcast_company_event", AsyncMock())
            monkeypatch.setattr(_deps, "enrich_rent_invoices", AsyncMock(side_effect=lambda rows: [
                {**row, "remaining_amount": max(0, row["amount"] - row["paid_amount"])} for row in rows
            ]))
            monkeypatch.setattr(checkout.mope, "consume_mope_payment", AsyncMock())
            monkeypatch.setattr(checkout, "_provider_tx", AsyncMock(return_value={
                "status": "paid", "amount_cents": 6000, "currency": "SRD",
            }))
            context = {
                "db": db, "HTTPException": HTTPException, "PaymentIn": PaymentIn, "math": math,
                "Optional": Optional, "List": List, "asyncio": asyncio, "DuplicateKeyError": DuplicateKeyError,
                "_next_receipt_number": AsyncMock(side_effect=lambda: uuid.uuid4().hex),
                "new_id": lambda: uuid.uuid4().hex, "iso": lambda date: date.isoformat(),
                "now_utc": checkout._now, "_notify_tenant_payment": AsyncMock(),
                "_reconcile_power_after_payment": AsyncMock(), "_enrich_payment": AsyncMock(side_effect=lambda p: p),
                "_rent_checkout_routes": checkout,
            }
            for function in ("_redistribute_pending_installments", "_sync_plan_installments_with_invoice",
                             "_apply_payment_to_invoice", "_allocate_payment_to_invoices", "_create_payment_doc",
                             "_book_rent_checkout", "_pending_online_duplicate_amount", "_approve_claimed",
                             "_approve_payment_core"):
                server_function(function, context)
            core = _build_pay_core(db, {
                "new_id": lambda: uuid.uuid4().hex, "iso": lambda date: date.isoformat(),
                "now_utc": checkout._now, "next_receipt_number": AsyncMock(side_effect=lambda: uuid.uuid4().hex),
                "allocate_to_invoices": context["_allocate_payment_to_invoices"],
                "sync_plan_invoice": context["_sync_plan_installments_with_invoice"],
            })
            monkeypatch.setattr(_deps, "plan_payment_core", core)
            monkeypatch.setattr(_deps, "book_rent_checkout", context["_book_rent_checkout"])
            if category == "vooruitbetaling":
                await db.bank_statements.insert_one({
                    "id": "statement", "tenant_id": "tenant", "filename": "bank.pdf",
                    "size": 1, "content_type": "application/pdf",
                })
                context.update({
                    "BaseModel": BaseModel, "Field": Field, "Literal": Literal,
                    "Depends": lambda value: None, "get_tenant_session": lambda: None, "PaymentOut": dict,
                    "_company_uni5pay_routes": SimpleNamespace(consume_uni5pay_payment=AsyncMock()),
                    "_notify_company_admins": AsyncMock(),
                })
                for function in ("TenantPaymentIn", "_validate_tenant_payment_invoices",
                                 "_pending_advance_period_invoice", "tenant_portal_create_payment"):
                    server_function(function, context)
                if selection == "period-ocr":
                    context.update({
                        "_ocr_bank_statement": AsyncMock(return_value={"amount": manual_amount, "currency": "SRD"}),
                        "_ocr_match_ok": lambda *args, **kwargs: (True, []),
                    })
                    server_function("_ocr_and_auto_approve_payment", context)
                    actual_ocr = context["_ocr_and_auto_approve_payment"]

                    async def delayed_ocr(**kwargs):
                        ocr_started.set_result(asyncio.current_task())
                        await ocr_release.wait()
                        return await actual_ocr(**kwargs)

                    context["_ocr_and_auto_approve_payment"] = delayed_ocr
                body = context["TenantPaymentIn"](
                    amount=manual_amount, method=method, currency="SRD", category=category,
                    **({"invoice_id": "invoice"} if selection == "explicit"
                       else {"period_month": 1, "period_year": 2026}),
                    bank_statement_id="statement" if method == "bank" else None,
                    bank_country="SR" if method == "bank" else None,
                )
                pending = await context["tenant_portal_create_payment"](
                    body, {"id": "tenant", "company_id": "company", "name": "Huurder"},
                )
                if selection == "period-ocr":
                    await asyncio.wait_for(asyncio.shield(ocr_started), 10)
                assert pending["invoice_ids"] == ["invoice"]
            else:
                body = PaymentIn(tenant_id="tenant", amount=manual_amount, method=method, currency="SRD",
                                 category=category, invoice_ids=["invoice"])
                async with checkout.cash_payment_claims(body, "company", record_only=True) as reservations:
                    pending = await context["_create_payment_doc"](
                        body, company_id="company", status="pending_approval", cash_reservations=reservations,
                    )
            if kind == "huur-later":
                assert "pending_online_reservations" not in pending
                await db.invoices.update_one({"id": "invoice"}, {"$set": {"rent_checkout_reservation": reservation}})
                await db.rent_checkouts.insert_one(link)
            else:
                assert pending["pending_online_reservations"] == {"invoice": reservation}
            assert (await db.invoices.find_one({"id": "invoice"}))["paid_amount"] == 0
            assert not (await db.rent_checkouts.find_one({"id": "link"})).get("cash_modified")

            async def online():
                link = await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0})
                assert (await checkout._sync(link, force=True))["status"] == "paid"

            async def approve():
                if selection == "period-ocr":
                    ocr_release.set()
                    return await ocr_started.result()
                return await context["_approve_payment_core"](
                    {"id": pending["id"], "company_id": "company"}, None, "admin", "Beheer",
                )

            if online_first is True:
                await online()
                await approve()
            elif online_first == "race":
                entered, release = asyncio.Event(), asyncio.Event()

                async def provider(_link):
                    entered.set()
                    await release.wait()
                    return {"status": "paid", "amount_cents": 6000, "currency": "SRD"}

                monkeypatch.setattr(checkout, "_provider_tx", AsyncMock(side_effect=provider))
                online_task = asyncio.create_task(online())
                try:
                    await asyncio.wait_for(entered.wait(), 10)
                    await approve()
                finally:
                    release.set()
                await online_task
            else:
                await approve()
                if kind == "termijnen":
                    assert (await db.rent_checkouts.find_one({"id": "link"}))["cash_modified"] is True
                await online()
            assert (await db.invoices.find_one({"id": "invoice"}))["paid_amount"] == 100
            payments = await db.payments.find({"company_id": "company"}).to_list(None)
            assert len(payments) == 2 and all(payment["status"] == "approved" for payment in payments)
            duplicate = next(payment for payment in payments if payment.get("duplicate_receipt_state") == "review")
            assert duplicate["duplicate_receipt_amount"] == expected_duplicate
            assert duplicate["method"] == (method if online_first is True else "mope")
            manual = next(payment for payment in payments if payment["id"] == pending["id"])
            online_payment = next(payment for payment in payments if payment["method"] == "mope")
            assert online_payment["mope_payment_request_id"] == "provider"
            if kind == "termijnen" and online_first is True:
                assert online_payment["payment_claim_id"] == reservation
            else:
                assert online_payment["rent_checkout_id"] == reservation
            if kind in {"huur", "huur-later"}:
                assert online_payment["rent_checkout_link_id"] == "link"
            assert sum(allocation["amount"] for payment in payments
                       for allocation in payment.get("allocations", [])) == 100
            assert manual.get("credit_remaining", 0) == expected_credit
        finally:
            if ocr_started.done() and not ocr_started.cancelled():
                task = ocr_started.result()
                if not task.done():
                    task.cancel()
                    try:
                        await task
                    except asyncio.CancelledError:
                        pass
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("method", ["bank", "pin"])
@pytest.mark.parametrize("online_first", [False, True, "race"])
@pytest.mark.parametrize("kind", ["huur", "termijnen", "huur-later"])
def test_period_advance_selects_existing_invoice_and_coordinates_online(monkeypatch, method, online_first, kind):
    test_pending_invoice_approval_overlaps_online_checkout(
        monkeypatch, method, online_first, 80, 40, 0, kind, "vooruitbetaling", selection="period",
    )


@pytest.mark.parametrize("online_first", [False, True])
def test_period_advance_ocr_coordinates_online(monkeypatch, online_first):
    test_pending_invoice_approval_overlaps_online_checkout(
        monkeypatch, "bank", online_first, 80, 40, 0, "huur", "vooruitbetaling", selection="period-ocr",
    )


@pytest.mark.parametrize("method", ["bank", "pin"])
@pytest.mark.parametrize("online_first", [False, True])
@pytest.mark.parametrize("reservation", ["old-attempt", "new-attempt", None])
def test_pending_invoice_payment_with_replaced_online_attempt(monkeypatch, method, online_first, reservation):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=5000)
        name = f"surirent_pending_old_attempt_{uuid.uuid4().hex}"
        db = client[name]
        try:
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.companies.insert_one({"id": "company", "name": "Test"})
            invoice = {
                "id": "invoice", "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                "amount": 100, "paid_amount": 0, "status": "open", "period_month": 1, "period_year": 2026,
            }
            if reservation:
                invoice["rent_checkout_reservation"] = reservation
            await db.invoices.insert_one(invoice)
            await db.rent_checkouts.insert_one({
                "id": "link", "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                "kind": "huur", "status": "pending" if reservation == "new-attempt" else "open",
                "method": "mope" if reservation == "new-attempt" else "uni5pay_link",
                "attempt_id": "new-attempt" if reservation == "new-attempt" else "old-attempt",
                "provider_id": "new-provider" if reservation == "new-attempt" else None,
                "invoice_ids": ["invoice"], "selected_invoice_ids": ["invoice"], "amount_cents": 6000,
                "superseded_pending": True, "superseded_attempts": [{
                    "status": "pending", "method": "uni5pay_link", "provider_id": "old-provider",
                    "attempt_id": "old-attempt", "reservation_id": "old-attempt",
                    "selected_invoice_ids": ["invoice"], "amount_cents": 6000, "currency": "SRD",
                }],
            })
            monkeypatch.setattr(_deps, "db", db)
            monkeypatch.setattr(_deps, "broadcast_company_event", AsyncMock())
            monkeypatch.setattr(_deps, "enrich_rent_invoices", AsyncMock(side_effect=lambda rows: [
                {**row, "remaining_amount": max(0, row["amount"] - row["paid_amount"])} for row in rows
            ]))
            monkeypatch.setattr(checkout.uni5pay, "consume_uni5pay_payment", AsyncMock())
            monkeypatch.setattr(checkout, "_superseded_provider_tx", AsyncMock(return_value={
                "status": "paid", "original_amount": "60", "currency": "SRD",
            }))
            context = {
                "db": db, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
                "Optional": Optional, "List": List, "asyncio": asyncio, "payment_audit": payment_audit,
                "_next_receipt_number": AsyncMock(side_effect=lambda: uuid.uuid4().hex),
                "new_id": lambda: uuid.uuid4().hex, "iso": lambda date: date.isoformat(),
                "now_utc": checkout._now, "_notify_tenant_payment": AsyncMock(),
                "_reconcile_power_after_payment": AsyncMock(), "_sync_plan_installments_with_invoice": AsyncMock(),
                "_enrich_payment": AsyncMock(side_effect=lambda payment: payment), "_rent_checkout_routes": checkout,
            }
            for function in ("_apply_payment_to_invoice", "_allocate_payment_to_invoices", "_create_payment_doc",
                             "_book_rent_checkout", "_pending_online_duplicate_amount", "_approve_claimed",
                             "_approve_payment_core"):
                server_function(function, context)
            monkeypatch.setattr(_deps, "book_rent_checkout", context["_book_rent_checkout"])
            body = PaymentIn(tenant_id="tenant", amount=160, method=method, currency="SRD",
                             invoice_ids=["invoice"])
            online_attempts = {}
            async with checkout.cash_payment_claims(
                body, "company", record_only=True, online_attempts=online_attempts,
            ) as reservations:
                pending = await context["_create_payment_doc"](
                    body, company_id="company", status="pending_approval", cash_reservations=reservations,
                    pending_online_attempts=online_attempts,
                )
            assert pending["pending_online_attempts"] == {"invoice": ["old-attempt"]}

            async def online():
                link = await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0})
                await checkout._sync_superseded(link)

            async def approve():
                await context["_approve_payment_core"](
                    {"id": pending["id"], "company_id": "company"}, None, "admin", "Beheer",
                )

            if online_first:
                await online()
                await approve()
            else:
                await approve()
                await online()
            assert (await db.invoices.find_one({"id": "invoice"}))["paid_amount"] == 100
            payments = await db.payments.find({"company_id": "company"}).to_list(None)
            assert len(payments) == 2
            manual = next(payment for payment in payments if payment["id"] == pending["id"])
            online_payment = next(payment for payment in payments if payment["method"] == "uni5pay_link")
            assert online_payment["uni5pay_transaction_id"] == "old-provider"
            assert online_payment["rent_checkout_id"] == "old-attempt"
            if reservation == "new-attempt":
                assert manual["status"] == "approved" and manual["credit_remaining"] == 60
                assert online_payment["status"] == "allocation_review"
                assert online_payment["allocation_review_reason"] == "rent_invoice_reserved_by_other_payment"
                assert online_payment["amount"] == 60
            else:
                assert all(payment["status"] == "approved" for payment in payments)
                duplicate = manual if online_first else online_payment
                assert duplicate["duplicate_receipt_state"] == "review"
                assert duplicate["duplicate_receipt_amount"] == 60
            assert manual["credit_remaining"] == 60
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("kind", [
    "huur", "legacy-huur", "termijnen", "termijnen-bank",
    "termijnen-factuur-contant", "termijnen-factuur-bank", "termijnen-factuur-pin",
])
def test_cash_and_late_online_payment_with_real_mongodb(monkeypatch, kind):
    url = os.environ.get("TEST_MONGO_URL")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, serverSelectionTimeoutMS=5000)
        name = f"surirent_checkout_test_{uuid.uuid4().hex}"
        db = client[name]
        now = checkout._now()
        installments = kind.startswith("termijnen")
        invoice_payment = kind.startswith("termijnen-factuur-")
        payment_method = (kind.rsplit("-", 1)[-1] if invoice_payment else
                          "bank" if kind == "termijnen-bank" else "contant")
        attempt = "attempt" if kind == "huur" else None
        reservation = attempt or "link"
        invoice = {
            "id": "invoice", "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
            "amount": 60.0, "paid_amount": 0.0, "status": "open", "period_month": 1,
            "period_year": 2026, "rent_checkout_reservation": reservation,
        }
        link = {
            "id": "link", "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
            "kind": "termijnen" if installments else "huur",
            "status": "pending", "method": "mope", "provider_id": "provider",
            "attempt_id": attempt, "amount_cents": 5000, "invoice_ids": ["invoice"],
            "selected_invoice_ids": ["invoice"], "invoice_snapshot": [], "attempted_at": now,
        }
        if kind == "legacy-huur":
            del link["attempt_id"]
            del link["selected_invoice_ids"]
        if installments:
            link.update({
                "installment_ids": ["due"],
                "installment_snapshot": [{"id": "due", "plan_id": "plan", "sequence": 1,
                                           "due_date": "2000-01-01", "amount": 50.0}],
                "installment_invoice_snapshot": [{key: invoice.get(key) for key in
                    ("id", "amount", "amount_due", "paid_amount", "currency", "status", "archived")}],
                "installment_plan_invoice_snapshot": [{"plan_id": "plan", "invoice_ids": ["invoice"]}],
            })
        try:
            await db.payments.create_index("rent_checkout_id", unique=True, sparse=True)
            await db.payments.create_index(
                [("company_id", 1), ("cash_request_id", 1)], unique=True,
                partialFilterExpression={"cash_request_id": {"$type": "string"}},
            )
            await db.rent_checkouts.create_index("id", unique=True)
            await db.tenants.insert_one({"id": "tenant", "company_id": "company", "name": "Test"})
            await db.companies.insert_one({"id": "company", "name": "Test"})
            await db.invoices.insert_one(invoice)
            await db.rent_checkouts.insert_one(link)
            if installments:
                await db.payment_plans.insert_one({
                    "id": "plan", "company_id": "company", "tenant_id": "tenant", "status": "active",
                    "currency": "SRD", "invoice_ids": ["invoice"], "total_amount": 60,
                    "payment_claim_id": "link", "payment_claim_state": "preparing",
                })
                await db.payment_plan_installments.insert_many([
                    {"id": "due", "plan_id": "plan", "sequence": 1, "amount": 50.0,
                     "status": "pending", "due_date": "2000-01-01"},
                    {"id": "future", "plan_id": "plan", "sequence": 2, "amount": 10.0,
                     "status": "pending", "due_date": "2999-01-01"},
                ])
            monkeypatch.setattr(_deps, "db", db)
            monkeypatch.setattr(_deps, "enrich_rent_invoices", AsyncMock(side_effect=lambda rows: rows))
            monkeypatch.setattr(_deps, "broadcast_company_event", AsyncMock())
            monkeypatch.setattr(checkout.mope, "consume_mope_payment", AsyncMock())
            entered, release = asyncio.Event(), asyncio.Event()

            async def provider(_link):
                entered.set()
                await release.wait()
                return {"status": "paid", "amount_cents": 5000, "currency": "SRD"}

            monkeypatch.setattr(checkout, "_provider_tx", AsyncMock(side_effect=provider))
            context = {
                "db": db, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
                "Optional": Optional, "List": List, "asyncio": asyncio, "DuplicateKeyError": DuplicateKeyError,
                "_next_receipt_number": AsyncMock(return_value="B001"), "new_id": lambda: uuid.uuid4().hex,
                "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
                "_notify_tenant_payment": AsyncMock(), "_reconcile_power_after_payment": AsyncMock(),
            }
            for function in ("_redistribute_pending_installments", "_sync_plan_installments_with_invoice",
                             "_apply_payment_to_invoice", "_allocate_payment_to_invoices",
                             "_create_payment_doc", "_book_rent_checkout"):
                server_function(function, context)
            monkeypatch.setattr(_deps, "book_rent_checkout", context["_book_rent_checkout"])
            core = _build_pay_core(db, {
                "new_id": lambda: uuid.uuid4().hex, "iso": lambda date: date.isoformat(),
                "now_utc": checkout._now, "next_receipt_number": AsyncMock(return_value="B002"),
                "allocate_to_invoices": context["_allocate_payment_to_invoices"],
                "sync_plan_invoice": context["_sync_plan_installments_with_invoice"],
            })
            monkeypatch.setattr(_deps, "plan_payment_core", core)
            body = PaymentIn(tenant_id="tenant", amount=50, currency="SRD",
                             method=payment_method,
                             category="huur", invoice_ids=["invoice"],
                             cash_request_id="cash-request-0001" if payment_method == "contant" else None,
                             acknowledge_online_payment_risk=True)
            online = asyncio.create_task(checkout._sync(copy.deepcopy(link), force=True))
            await asyncio.wait_for(entered.wait(), 10)
            try:
                body.acknowledge_online_payment_risk = False
                assert await db.payments.count_documents({}) == 0
                if not installments or invoice_payment:
                    async with checkout.cash_payment_claims(body, "company") as reservations:
                        await context["_create_payment_doc"](body, company_id="company", cash_reservations=reservations)
                    if body.method == "contant":
                        with pytest.raises(HTTPException, match="al geregistreerd"):
                            async with checkout.cash_payment_claims(body, "company"):
                                pytest.fail("Duplicate cash request was accepted")
                    if invoice_payment:
                        assert (await db.payment_plan_installments.find_one({"id": "due"}))["status"] == "paid"
                        assert (await db.rent_checkouts.find_one({"id": "link"}))["cash_modified"] is True
                else:
                    plan = await db.payment_plans.find_one({"id": "plan"}, {"_id": 0})
                    async with checkout.cash_installment_checkout_claim(body, plan) as claimed:
                        await core["pay_checkout_cash"](
                            plan, 1, claimed["id"], body.cash_request_id, method=body.method, amount=50,
                        )
                    if body.method == "contant":
                        with pytest.raises(HTTPException, match="al geregistreerd"):
                            await checkout.cash_installment_checkout_risk(body, plan)
            finally:
                release.set()
            result = await online
            assert result["status"] == "paid"
            assert (await db.invoices.find_one({"id": "invoice"}))["paid_amount"] == 60
            cash = await db.payments.find_one({"method": body.method})
            online_payment = await db.payments.find_one({"rent_checkout_id": reservation})
            assert cash["amount"] == 50 and cash["method"] == body.method
            if body.method != "contant":
                assert "cash_request_id" not in cash
            assert online_payment["duplicate_receipt_amount"] == 40
            assert online_payment["duplicate_receipt_state"] == "review"
            assert not online_payment.get("credit_remaining")
            assert await db.payments.count_documents({}) == 2
            if body.method == "contant":
                with pytest.raises(DuplicateKeyError):
                    await db.payments.insert_one({
                        "company_id": "company", "cash_request_id": body.cash_request_id,
                    })
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())
