import asyncio
import copy
import os
import re
import uuid
from datetime import timedelta
from typing import List, Literal, Optional
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException, Response
from motor.motor_asyncio import AsyncIOMotorClient
from pydantic import BaseModel
from pymongo.errors import DuplicateKeyError

from models import PaymentIn
from payment_plans import _build_pay_core
import payment_audit
from test_rent_checkout import server_function
from routes import _deps, rent_checkout as checkout


@pytest.mark.parametrize("order", ["old-before-new", "paid-before-start", "old-first", "new-first",
                                  "concurrent", "full-cash", "inflight-before-cash", "double-start",
                                  "legacy-new-first", "different-checkout"])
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
            monkeypatch.setattr(checkout, "_methods", AsyncMock(return_value=[{"id": "uni5pay_link", "label": "Uni5Pay+"}]))
            monkeypatch.setattr(checkout, "_origin", lambda: "https://app.example.test")
            monkeypatch.setattr(checkout.uni5pay, "consume_uni5pay_payment", AsyncMock())
            provider_ids = iter(["old-provider", "new-provider"])
            statuses = {"old-provider": "pending", "new-provider": "pending"}
            provider_entered, release_provider = asyncio.Event(), asyncio.Event()

            async def create_provider(*args, **kwargs):
                provider_id = next(provider_ids)
                return {"id": provider_id, "payment_link": f"https://payment.uni5pay.sr/{provider_id}"}

            async def current_provider(link):
                if order == "inflight-before-cash" and link["provider_id"] == "old-provider":
                    provider_entered.set()
                    await release_provider.wait()
                return {"status": statuses[link["provider_id"]], "original_amount": str(link["amount_cents"] / 100),
                        "currency": "SRD"}

            async def old_provider(link, attempt):
                return {"status": statuses[attempt["provider_id"]], "original_amount": str(attempt["amount_cents"] / 100),
                        "currency": "SRD"}

            monkeypatch.setattr(checkout.uni5pay, "_create_request", AsyncMock(side_effect=create_provider))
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
            cash_amount = 100 if order == "full-cash" else 40
            body = PaymentIn(tenant_id="tenant", amount=cash_amount, method="contant", currency="SRD",
                             invoice_ids=["invoice"], acknowledge_online_payment_risk=True,
                             cash_request_id="cash-request-0001")
            async with checkout.cash_payment_claims(body, "company") as reservations:
                await context["_create_payment_doc"](body, company_id="company", cash_reservations=reservations)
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
                    with pytest.raises(HTTPException) as error:
                        if order == "double-start":
                            await asyncio.gather(
                                checkout.start_payment(token, checkout.StartIn(method="uni5pay_link"), Response()),
                                checkout.start_payment(token, checkout.StartIn(method="uni5pay_link"), Response()),
                            )
                            assert checkout.uni5pay._create_request.await_count == 2
                        else:
                            await checkout.start_payment(token, checkout.StartIn(method="uni5pay_link"), Response())
                    assert error.value.status_code == 409
                    assert checkout.uni5pay._create_request.await_count == 1
                else:
                    await checkout._sync_superseded(link)
                assert (await checkout.checkout(token, Response()))["status"] == "settled"
            else:
                await checkout.start_payment(token, checkout.StartIn(method="uni5pay_link"), Response())
                link = await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0})
                assert link["provider_id"] == "new-provider" and link["amount_cents"] == 6000
                statuses["old-provider"] = "paid"
                statuses["new-provider"] = "paid"
                if order == "old-first":
                    await checkout._sync_superseded(link)
                    await checkout._sync(await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0}), force=True)
                elif order in {"new-first", "legacy-new-first"}:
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
            payments = await db.payments.find({"method": "uni5pay_link"}).to_list(None)
            assert len(payments) == (1 if order in {"old-before-new", "paid-before-start", "full-cash", "inflight-before-cash"} else 2)
            assert len({payment["rent_checkout_id"] for payment in payments}) == len(payments)
            assert (await db.invoices.find_one({"id": "invoice"}))["paid_amount"] == 100
            assert sum(payment.get("duplicate_receipt_amount", 0) for payment in payments) == (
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
            both_read, allow_claim = asyncio.Event(), asyncio.Event()
            reads = 0

            async def enrich(rows):
                nonlocal reads
                if len(rows) == 2 and reads < 2:
                    reads += 1
                    if reads == 2:
                        both_read.set()
                    await allow_claim.wait()
                return rows

            monkeypatch.setattr(_deps, "enrich_rent_invoices", AsyncMock(side_effect=enrich))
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
                await asyncio.wait_for(both_read.wait(), timeout=10)
                allow_claim.set()
                await asyncio.wait_for(started.wait(), timeout=10)
                finished, _ = await asyncio.wait({first, second}, timeout=10, return_when=asyncio.FIRST_COMPLETED)
                assert len(finished) == 1
                assert next(iter(finished)).result()["status"] == "creating"
            finally:
                allow_claim.set()
                release.set()
            outcomes = await asyncio.gather(first, second)
            assert sorted(item["status"] for item in outcomes) == ["creating", "pending"]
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


def test_cash_and_late_online_debt_with_real_mongodb(monkeypatch):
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
            body = context["SettleDebtIn"](method="contant", cash_request_id="cash-debt-request-0001",
                                           expected_amount=100, acknowledge_online_payment_risk=True)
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


@pytest.mark.parametrize("kind", ["huur", "legacy-huur", "termijnen"])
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
        attempt = "attempt" if kind == "huur" else None
        reservation = attempt or "link"
        invoice = {
            "id": "invoice", "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
            "amount": 60.0, "paid_amount": 0.0, "status": "open", "period_month": 1,
            "period_year": 2026, "rent_checkout_reservation": reservation,
        }
        link = {
            "id": "link", "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
            "kind": "huur" if kind == "legacy-huur" else kind,
            "status": "pending", "method": "mope", "provider_id": "provider",
            "attempt_id": attempt, "amount_cents": 5000, "invoice_ids": ["invoice"],
            "selected_invoice_ids": ["invoice"], "invoice_snapshot": [], "attempted_at": now,
        }
        if kind == "legacy-huur":
            del link["attempt_id"]
            del link["selected_invoice_ids"]
        if kind == "termijnen":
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
            if kind == "termijnen":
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
            body = PaymentIn(tenant_id="tenant", amount=50, currency="SRD", method="contant",
                             category="huur", invoice_ids=["invoice"], cash_request_id="cash-request-0001",
                             acknowledge_online_payment_risk=True)
            online = asyncio.create_task(checkout._sync(copy.deepcopy(link), force=True))
            await asyncio.wait_for(entered.wait(), 10)
            try:
                body.acknowledge_online_payment_risk = False
                with pytest.raises(HTTPException) as warning:
                    if kind != "termijnen":
                        async with checkout.cash_payment_claims(body, "company"):
                            pytest.fail("Cash requires explicit confirmation")
                    else:
                        plan = await db.payment_plans.find_one({"id": "plan"}, {"_id": 0})
                        await checkout.cash_installment_checkout_risk(body, plan)
                assert warning.value.detail["code"] == "online_payment_risk"
                assert await db.payments.count_documents({}) == 0
                body.acknowledge_online_payment_risk = True
                if kind != "termijnen":
                    async with checkout.cash_payment_claims(body, "company") as reservations:
                        await context["_create_payment_doc"](body, company_id="company", cash_reservations=reservations)
                    with pytest.raises(HTTPException, match="al geregistreerd"):
                        async with checkout.cash_payment_claims(body, "company"):
                            pytest.fail("Duplicate cash request was accepted")
                else:
                    plan = await db.payment_plans.find_one({"id": "plan"}, {"_id": 0})
                    async with checkout.cash_installment_checkout_claim(body, plan) as claimed:
                        await core["pay_checkout_cash"](plan, 1, claimed["id"], body.cash_request_id, amount=50)
                    with pytest.raises(HTTPException, match="al geregistreerd"):
                        await checkout.cash_installment_checkout_risk(body, plan)
            finally:
                release.set()
            result = await online
            assert result["status"] == "paid"
            assert (await db.invoices.find_one({"id": "invoice"}))["paid_amount"] == 60
            cash = await db.payments.find_one({"cash_request_id": body.cash_request_id})
            online_payment = await db.payments.find_one({"rent_checkout_id": reservation})
            assert cash["amount"] == 50
            assert online_payment["duplicate_receipt_amount"] == 40
            assert online_payment["duplicate_receipt_state"] == "review"
            assert not online_payment.get("credit_remaining")
            assert await db.payments.count_documents({}) == 2
            with pytest.raises(DuplicateKeyError):
                await db.payments.insert_one({
                    "company_id": "company", "cash_request_id": body.cash_request_id,
                })
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())
