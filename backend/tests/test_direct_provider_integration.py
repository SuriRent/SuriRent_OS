import asyncio
import os
import re
import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from typing import List, Optional
from unittest.mock import AsyncMock

import pytest
from fastapi import Depends, HTTPException, Response
from motor.motor_asyncio import AsyncIOMotorClient
from pymongo.errors import AutoReconnect

import direct_rent_attempts
import payment_audit
import pos_invoice_preparation
from models import PaymentIn
from routes import _deps, company_mope, company_stripe, company_uni5pay, rent_checkout
from routes.online_rent_guard import _archive_online_review, _online_rent_start_claim, _start_direct_provider
from test_rent_checkout import server_function


def _next_test_receipt_number(*, session=None):
    assert session is None
    return uuid.uuid4().hex


def test_uni5pay_cooldown_is_shared_and_does_not_cross_company_or_mode(monkeypatch):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_uni5pay_cooldown_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(_deps, "db", db)
        verify = AsyncMock(return_value="paid")
        monkeypatch.setattr(company_uni5pay.provider, "_verified_provider_status", verify)
        try:
            await asyncio.gather(*(
                company_uni5pay._defer_status_checks(
                    "company", "live", company_uni5pay.provider.ProviderRateLimited("HTTP 429", seconds),
                ) for seconds in (60, 120, 240, 60)
            ))
            cooldown = await db.uni5pay_status_cooldowns.find_one({
                "_id": {"company_id": "company", "mode": "live"},
            })
            assert cooldown["retry_after"] >= company_uni5pay.time.time() + 230
            with pytest.raises(company_uni5pay.provider.ProviderRateLimited):
                await company_uni5pay._verified_company_status({"company_id": "company", "mode": "live"}, "key")
            verify.assert_not_awaited()
            assert await company_uni5pay._verified_company_status({"company_id": "company", "mode": "test"}, "key") == "paid"
            assert await company_uni5pay._verified_company_status({"company_id": "other", "mode": "live"}, "key") == "paid"
            await db.uni5pay_status_cooldowns.update_one(
                {"_id": {"company_id": "company", "mode": "live"}}, {"$set": {"retry_after": 0}},
            )
            assert await company_uni5pay._verified_company_status({"company_id": "company", "mode": "live"}, "key") == "paid"
            assert verify.await_count == 3
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_timed_out_direct_start_remains_visible_after_new_start(monkeypatch):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_direct_timeout_{uuid.uuid4().hex}"
        db = client[name]
        now = datetime.now(timezone.utc)
        monkeypatch.setattr(_deps, "db", db)
        monkeypatch.setattr(_deps, "require_plan_feature", AsyncMock())
        monkeypatch.setattr(_deps, "new_id", lambda: str(uuid.uuid4()))
        monkeypatch.setattr(_deps, "now_utc", lambda: now - timedelta(minutes=16))
        monkeypatch.setattr(_deps, "iso", lambda value: value.isoformat())
        monkeypatch.setattr(company_uni5pay, "_config", AsyncMock(return_value={}))
        monkeypatch.setattr(company_uni5pay, "_active", lambda _: {"enabled": True, "api_key": "test", "mode": "test"})
        monkeypatch.setattr(company_uni5pay.provider, "_public_origin", lambda *args: "https://example.test")
        request = AsyncMock(side_effect=[
            RuntimeError("simulated provider timeout"),
            {"id": "provider-link", "paymentLink": "https://payment.uni5pay.sr/test"},
        ])
        monkeypatch.setattr(company_uni5pay.provider, "_provider_post", request)
        try:
            await db.tenants.insert_one({"id": "tenant", "company_id": "company", "name": "Tenant"})
            body = company_uni5pay.PaymentRequestIn(tenant_id="tenant", amount=100, method="link")
            with pytest.raises(HTTPException) as error:
                await company_uni5pay.kiosk_request(body, {"company_id": "company"})
            assert error.value.status_code == 502
            old = await db.direct_rent_provider_attempts.find_one({"company_id": "company"})
            assert old["state"] == "starting"
            assert await db.kiosk_uni5pay_payments.count_documents({}) == 0
            response = await company_uni5pay.notify(SimpleNamespace(json=AsyncMock(return_value={
                "mchtOrderNo": old["provider_reference"], "status": "PAID",
            })))
            assert response == {"ok": True}
            old = await db.direct_rent_provider_attempts.find_one({"_id": old["_id"]})
            assert old["state"] == "starting" and old["unverified_paid_notification"] is True
            assert await db.payments.count_documents({}) == 0

            monkeypatch.setattr(_deps, "now_utc", lambda: now)
            result = await company_uni5pay.kiosk_request(body, {"company_id": "company"})
            transaction = await db.kiosk_uni5pay_payments.find_one({"id": result["id"]})
            assert transaction["direct_rent_attempt_id"] != old["_id"]
            assert (await db.direct_rent_provider_attempts.find_one({"_id": old["_id"]}))["state"] == "starting"
            assert (await db.direct_rent_provider_attempts.find_one({
                "_id": transaction["direct_rent_attempt_id"],
            }))["state"] == "created"
            assert await db.payments.count_documents({}) == 0

            overview = server_function("payment_review_needed", {
                "db": db, "HTTPException": HTTPException, "Response": Response, "Depends": Depends,
                "get_current_user": lambda: None, "company_id_of": lambda user: user["company_id"],
                "iso": lambda date: date.isoformat(), "now_utc": lambda: now, "timedelta": timedelta,
            })
            data = await overview(Response(), {"company_id": "company", "role": "admin"})
            attempts = [item for item in data["items"] if item["kind"] == "online-betaalpoging"]
            assert len(attempts) == 1 and attempts[0]["id"] == old["_id"]
            assert attempts[0]["provider"] == "uni5pay"
            assert "niet-geverifieerde" in attempts[0]["reason"]
            assert "bevestigt geen betaling" in attempts[0]["reason"]
            other = await overview(Response(), {"company_id": "other-company", "role": "admin"})
            assert not any(item["kind"] == "online-betaalpoging" for item in other["items"])
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_direct_failed_uni5pay_link_can_later_reach_payment_review(monkeypatch):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_direct_nonfinal_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(_deps, "db", db)
        monkeypatch.setattr(_deps, "now_utc", lambda: datetime.now(timezone.utc))
        monkeypatch.setattr(_deps, "iso", lambda value: value.isoformat())
        monkeypatch.setattr(company_uni5pay, "_config", AsyncMock(return_value={"live_api_key": "test-key"}))
        verify = AsyncMock(side_effect=["failed", "paid"])
        monkeypatch.setattr(company_uni5pay, "_verified_company_status", verify)
        try:
            await db.direct_rent_provider_attempts.insert_one({
                "_id": "uni5pay:order", "id": "uni5pay:order", "company_id": "company", "tenant_id": "tenant",
                "provider": "uni5pay", "provider_reference": "order", "method": "uni5pay_link",
                "amount_cents": 1000, "currency": "SRD", "mode": "live", "state": "created",
                "transaction_id": "tx",
            })
            await db.kiosk_uni5pay_payments.insert_one({
                "id": "tx", "company_id": "company", "tenant_id": "tenant", "method": "link",
                "provider_method": "link", "currency": "SRD", "amount_cents": 1000, "mode": "live",
                "status": "pending", "booked_amount_cents": 0, "direct_rent_attempt_id": "uni5pay:order",
            })
            for _ in range(3):
                attempt = await db.direct_rent_provider_attempts.find_one({"_id": "uni5pay:order"})
                await direct_rent_attempts.check_created(db, attempt)
            attempt = await db.direct_rent_provider_attempts.find_one({"_id": "uni5pay:order"})
            transaction = await db.kiosk_uni5pay_payments.find_one({"id": "tx"})
            assert verify.await_count == 2
            assert transaction["status"] == "paid"
            assert transaction["booked_amount_cents"] == 0
            assert attempt["state"] == "paid_unbooked"
            assert await db.payments.count_documents({}) == 0
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_direct_paid_receipt_waits_for_existing_pos_preparation(monkeypatch):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_pos_direct_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(_deps, "db", db)
        monkeypatch.setattr(_deps, "require_plan_feature", AsyncMock())
        monkeypatch.setattr(_deps, "new_id", lambda: str(uuid.uuid4()))
        monkeypatch.setattr(_deps, "now_utc", lambda: datetime.now(timezone.utc))
        monkeypatch.setattr(_deps, "iso", lambda value: value.isoformat())
        monkeypatch.setattr(company_uni5pay, "_config", AsyncMock(return_value={}))
        monkeypatch.setattr(company_uni5pay, "_active", lambda _: {"enabled": True, "api_key": "test", "mode": "test"})
        monkeypatch.setattr(company_uni5pay.provider, "_public_origin", lambda *args: "https://example.test")
        monkeypatch.setattr(company_uni5pay.provider, "_provider_post", AsyncMock(return_value={
            "id": "provider-link", "paymentLink": "https://payment.uni5pay.sr/test",
        }))
        book = AsyncMock()
        monkeypatch.setattr(_deps, "book_rent_checkout", book)
        try:
            await db.tenants.insert_one({"id": "tenant", "company_id": "company", "name": "Tenant"})
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant",
                "currency": "SRD", "amount": 100, "paid_amount": 0, "status": "open",
            })
            pos = await pos_invoice_preparation.prepare_invoice(
                db, company_id="company", tenant_id="tenant", invoice_id="invoice", request_id="pos-request",
            )
            assert pos["state"] == "prepared_not_dispatchable"
            original_invoice = await db.invoices.find_one({"id": "invoice"})
            reservation = original_invoice["rent_checkout_reservation"]
            assert reservation.startswith("pos-preparation:")
            intent = direct_rent_attempts.BookingIntent(
                category="huur", plain_amount_cents=10000, invoice_ids=["invoice"],
            )
            result = await company_uni5pay.kiosk_request(
                company_uni5pay.PaymentRequestIn(tenant_id="tenant", amount=100, method="link", booking_intent=intent),
                {"company_id": "company"},
            )
            transaction = await db.kiosk_uni5pay_payments.find_one({"id": result["id"]})
            attempt_id = transaction["direct_rent_attempt_id"]
            await db.kiosk_uni5pay_payments.update_one({"id": result["id"]}, {"$set": {"status": "paid"}})

            async def get_payment(transaction_id, company_id, tenant_id):
                return await db.kiosk_uni5pay_payments.find_one({
                    "id": transaction_id, "company_id": company_id, "tenant_id": tenant_id,
                })

            monkeypatch.setattr(company_uni5pay, "_get_payment", get_payment)
            for _ in range(3):
                attempt = await db.direct_rent_provider_attempts.find_one({"_id": attempt_id})
                await direct_rent_attempts.check_created(db, attempt)
            attempt = await db.direct_rent_provider_attempts.find_one({"_id": attempt_id})
            invoice = await db.invoices.find_one({"id": "invoice"})
            assert attempt["state"] == "paid_unbooked"
            assert invoice["rent_checkout_reservation"] == reservation and invoice["paid_amount"] == 0
            assert await db.payments.count_documents({}) == 0
            book.assert_not_awaited()
            with pytest.raises(HTTPException) as error:
                await pos_invoice_preparation.cancel_unissued_preparation(
                    db, company_id="company", tenant_id="tenant", invoice_id="invoice",
                    request_id="pos-request", actor_id="admin",
                )
            assert error.value.status_code == 409
            assert (await db.invoices.find_one({"id": "invoice"}))["rent_checkout_reservation"] == reservation
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("method", ["bank", "pin"])
def test_manual_payment_and_pending_online_receipt_are_recorded_separately(monkeypatch, method):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_manual_online_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(_deps, "db", db)
        monkeypatch.setattr(_deps, "enrich_rent_invoices", AsyncMock(side_effect=lambda rows: rows))
        monkeypatch.setattr(_deps, "broadcast_company_event", AsyncMock())
        monkeypatch.setattr(rent_checkout.mope, "consume_mope_payment", AsyncMock())
        monkeypatch.setattr(rent_checkout, "_provider_tx", AsyncMock(return_value={
            "status": "paid", "currency": "SRD", "amount_cents": 10000,
        }))
        try:
            await db.payments.create_index("rent_checkout_id", unique=True, sparse=True)
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.companies.insert_one({"id": "company", "name": "Test"})
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                "amount": 100, "paid_amount": 0, "status": "open", "invoice_number": "F001",
                "period_month": 1, "period_year": 2026, "rent_checkout_reservation": "attempt",
            })
            link = {
                "id": "checkout", "company_id": "company", "tenant_id": "tenant", "status": "pending",
                "method": "mope", "provider_id": "online-receipt", "currency": "SRD", "amount_cents": 10000,
                "attempt_id": "attempt", "selected_invoice_ids": ["invoice"], "invoice_ids": ["invoice"],
            }
            await db.rent_checkouts.insert_one(link)
            context = {
                "db": db, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
                "Optional": Optional, "List": List, "asyncio": asyncio, "payment_audit": payment_audit,
                "_next_receipt_number": AsyncMock(side_effect=_next_test_receipt_number),
                "new_id": lambda: uuid.uuid4().hex, "iso": lambda date: date.isoformat(),
                "now_utc": lambda: datetime.now(timezone.utc), "_notify_tenant_payment": AsyncMock(),
                "_reconcile_power_after_payment": AsyncMock(), "_sync_plan_installments_with_invoice": AsyncMock(),
            }
            for name in ("_apply_payment_to_invoice", "_allocate_payment_to_invoices",
                         "_create_payment_doc", "_book_rent_checkout"):
                server_function(name, context)
            monkeypatch.setattr(_deps, "book_rent_checkout", context["_book_rent_checkout"])
            body = PaymentIn(tenant_id="tenant", amount=40, method=method, currency="SRD",
                             invoice_ids=["invoice"])
            entered, release = asyncio.Event(), asyncio.Event()

            async def manual():
                async with rent_checkout.cash_payment_claims(body, "company") as reservations:
                    entered.set()
                    await asyncio.wait_for(release.wait(), 10)
                    return await context["_create_payment_doc"](
                        body, company_id="company", cash_reservations=reservations,
                    )

            task = asyncio.create_task(manual())
            try:
                await asyncio.wait_for(entered.wait(), 10)
                assert (await rent_checkout._sync(link, force=True))["status"] == "cash_processing"
                release.set()
                assert (await task)["status"] == "approved"
            finally:
                release.set()
                if not task.done():
                    task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            pending = await db.rent_checkouts.find_one({"id": "checkout"})
            assert pending["status"] == "pending" and pending["provider_id"] == "online-receipt"
            await asyncio.gather(*[rent_checkout._sync(dict(pending), force=True) for _ in range(2)])
            assert (await db.rent_checkouts.find_one({"id": "checkout"}))["status"] == "paid"
            payments = await db.payments.find({"company_id": "company"}).to_list(None)
            assert len(payments) == 2
            online = next(payment for payment in payments if payment.get("mope_payment_request_id") == "online-receipt")
            assert online["duplicate_receipt_state"] == "review" and online["duplicate_receipt_amount"] == 40
            assert (await db.invoices.find_one({"id": "invoice"}))["paid_amount"] == 100
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("manual_method", ["bank", "pin"])
@pytest.mark.parametrize("online_first", [False, True, "race"])
@pytest.mark.parametrize(("provider", "online_method", "reference_field"), [
    ("uni5pay", "uni5pay_qr", "uni5pay_transaction_id"),
    ("uni5pay", "uni5pay_link", "uni5pay_transaction_id"),
    ("mope", "mope", "mope_payment_request_id"),
    ("stripe", "creditcard", "stripe_payment_intent_id"),
    ("stripe", "ideal", "stripe_payment_intent_id"),
])
def test_direct_online_receipt_and_pending_manual_payment(
    monkeypatch, manual_method, online_first, provider, online_method, reference_field,
):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=5000)
        db_name = f"surirent_direct_pending_{uuid.uuid4().hex}"
        db = client[db_name]
        try:
            await db.payments.create_index("rent_checkout_id", unique=True, sparse=True)
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.companies.insert_one({"id": "company", "name": "Test"})
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                "amount": 100, "paid_amount": 0, "status": "open", "period_month": 1, "period_year": 2026,
            })
            attempt = {
                "_id": f"{provider}:transaction", "id": f"{provider}:transaction",
                "company_id": "company", "tenant_id": "tenant", "provider": provider,
                "method": online_method, "transaction_id": "transaction", "currency": "SRD",
                "amount_cents": 6000, "state": "paid_unbooked",
                "booking_intent": {"category": "huur", "plain_amount_cents": 6000,
                                   "invoice_ids": ["invoice"], "plan_items": []},
            }
            await db.direct_rent_provider_attempts.insert_one(attempt)
            transaction = {
                "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                "direct_rent_attempt_id": attempt["_id"], "status": "paid",
            }
            if provider == "uni5pay":
                transaction.update({"id": "transaction", "method": online_method.removeprefix("uni5pay_"),
                                    "amount_cents": 6000, "booked_amount_cents": 0})
                await db.kiosk_uni5pay_payments.insert_one(transaction)
            elif provider == "mope":
                transaction.update({"payment_request_id": "transaction", "amount_cents": 6000,
                                    "booked_amount_cents": 0})
                await db.kiosk_mope_payments.insert_one(transaction)
            else:
                transaction.update({"payment_intent_id": "transaction", "amount": 60,
                                    "method": "card" if online_method == "creditcard" else online_method,
                                    "consumed": False, "booked_amount": 0})
                await db.kiosk_stripe_payments.insert_one(transaction)

            monkeypatch.setattr(_deps, "db", db)
            monkeypatch.setattr(_deps, "broadcast_company_event", AsyncMock())
            monkeypatch.setattr(_deps, "enrich_rent_invoices", AsyncMock(side_effect=lambda rows: [
                {**row, "remaining_amount": max(0, row["amount"] - row["paid_amount"])} for row in rows
            ]))
            context = {
                "db": db, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
                "Optional": Optional, "List": List, "asyncio": asyncio, "payment_audit": payment_audit,
                "_next_receipt_number": AsyncMock(side_effect=_next_test_receipt_number),
                "new_id": lambda: uuid.uuid4().hex, "iso": lambda date: date.isoformat(),
                "now_utc": lambda: datetime.now(timezone.utc), "_notify_tenant_payment": AsyncMock(),
                "_reconcile_power_after_payment": AsyncMock(), "_sync_plan_installments_with_invoice": AsyncMock(),
                "_enrich_payment": AsyncMock(side_effect=lambda payment: payment), "_rent_checkout_routes": rent_checkout,
            }
            for function_name in ("_apply_payment_to_invoice", "_allocate_payment_to_invoices", "_create_payment_doc",
                                  "_book_rent_checkout", "_pending_online_duplicate_amount", "_approve_claimed",
                                  "_approve_payment_core"):
                server_function(function_name, context)
            monkeypatch.setattr(_deps, "book_rent_checkout", context["_book_rent_checkout"])
            body = PaymentIn(tenant_id="tenant", amount=160, method=manual_method, currency="SRD",
                             invoice_ids=["invoice"])
            async with rent_checkout.cash_payment_claims(body, "company", record_only=True) as reservations:
                pending = await context["_create_payment_doc"](
                    body, company_id="company", status="pending_approval", cash_reservations=reservations,
                )

            async def online():
                await direct_rent_attempts.auto_book_invoice_attempt(db, attempt, reference_field)
                assert (await db.direct_rent_provider_attempts.find_one({"_id": attempt["_id"]}))["state"] == "completed"

            async def approve():
                await context["_approve_payment_core"](
                    {"id": pending["id"], "company_id": "company"}, None, "admin", "Beheer",
                )

            if online_first == "race":
                entered, release = asyncio.Event(), asyncio.Event()

                async def hold_booking(checkout):
                    entered.set()
                    await asyncio.wait_for(release.wait(), 10)
                    return await context["_book_rent_checkout"](checkout)

                monkeypatch.setattr(_deps, "book_rent_checkout", hold_booking)
                online_task = asyncio.create_task(online())
                try:
                    await asyncio.wait_for(entered.wait(), 10)
                    with pytest.raises(HTTPException) as error:
                        await approve()
                    assert error.value.status_code == 409
                    assert (await db.payments.find_one({"id": pending["id"]}))["status"] == "pending_approval"
                finally:
                    release.set()
                await online_task
                await approve()
            elif online_first:
                await online()
                await approve()
            else:
                await approve()
                await online()
            payments = await db.payments.find({"company_id": "company"}).to_list(None)
            assert len(payments) == 2 and all(payment["status"] == "approved" for payment in payments)
            manual = next(payment for payment in payments if payment["id"] == pending["id"])
            online_payment = next(payment for payment in payments if payment.get(reference_field) == "transaction")
            assert online_payment["rent_checkout_id"] == attempt["_id"]
            duplicate = manual if online_first else online_payment
            assert duplicate["duplicate_receipt_state"] == "review"
            assert duplicate["duplicate_receipt_amount"] == 60
            assert manual["credit_remaining"] == 60
            assert (await db.invoices.find_one({"id": "invoice"}))["paid_amount"] == 100
        finally:
            await client.drop_database(db_name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("method", ["mope", "creditcard", "ideal"])
def test_review_checks_provider_identity_before_marking_paid_in_mongodb(monkeypatch, method):
    url = os.environ.get("TEST_MONGO_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, serverSelectionTimeoutMS=5000)
        name = f"surirent_review_provider_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(_deps, "db", db)
        monkeypatch.setattr(_deps, "now_utc", lambda: datetime.now(timezone.utc))
        monkeypatch.setattr(_deps, "iso", lambda date: date.isoformat())
        try:
            await db.rent_checkouts.insert_one({
                "id": "checkout", "company_id": "company", "tenant_id": "tenant", "status": "review",
                "method": method, "provider_id": "provider", "currency": "SRD", "amount_cents": 10000,
            })
            if method == "mope":
                await db.kiosk_mope_payments.insert_one({
                    "payment_request_id": "provider", "company_id": "company", "tenant_id": "tenant",
                    "status": "open", "amount_cents": 10000, "currency": "SRD",
                })
                response = {"id": "wrong-provider", "amount": 10000, "currency": {"code": "SRD"},
                            "status": "paid", "expires_at": (datetime.now(timezone.utc) + timedelta(days=1)).isoformat()}
                monkeypatch.setattr(company_mope, "_config", AsyncMock(return_value={"api_token": "test-token"}))
                monkeypatch.setattr(company_mope, "_request_api", AsyncMock(
                    return_value=SimpleNamespace(is_success=True, json=lambda: response),
                ))
            else:
                await db.kiosk_stripe_payments.insert_one({
                    "payment_intent_id": "provider", "company_id": "company", "tenant_id": "tenant",
                    "mode": "test", "amount": 100, "currency": "SRD", "amount_eur_cents": 500,
                })
                intent = SimpleNamespace(
                    id="provider", amount=500, currency="eur", livemode=False, amount_received=500,
                    metadata={"company_id": "company", "tenant_id": "wrong-tenant"}, status="succeeded",
                )
                monkeypatch.setattr(company_stripe, "_cfg_doc", AsyncMock(
                    return_value={"stripe_config": {"test": {"secret_key": "test-key"}}},
                ))
                monkeypatch.setattr(rent_checkout.stripe.PaymentIntent, "retrieve", lambda *args, **kwargs: intent)

            link = await db.rent_checkouts.find_one({"id": "checkout"}, {"_id": 0})
            with pytest.raises(HTTPException):
                await rent_checkout._check_review_providers(link)
            assert not (await db.rent_checkouts.find_one({"id": "checkout"})).get("review_paid_provider_ids")
            if method == "mope":
                response.update({"id": "provider", "status": "open"})
            else:
                intent.metadata["tenant_id"] = "tenant"
                intent.status = "processing"
            await rent_checkout._check_review_providers(link)
            assert not (await db.rent_checkouts.find_one({"id": "checkout"})).get("review_paid_provider_ids")
            if method == "mope":
                response["status"] = "paid"
            else:
                intent.status = "succeeded"
            await rent_checkout._check_review_providers(link)
            await rent_checkout._check_review_providers(link)
            saved = await db.rent_checkouts.find_one({"id": "checkout"})
            assert saved["status"] == "review"
            assert saved["review_paid_provider_ids"] == ["provider"]
            assert await db.payments.count_documents({}) == 0
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_reviewed_start_is_preserved_and_no_longer_blocks_a_new_payment(monkeypatch):
    url = os.environ.get("TEST_MONGO_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, serverSelectionTimeoutMS=5000)
        name = f"surirent_online_review_test_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(_deps, "db", db)
        try:
            await db.tenants.insert_many([
                {"id": "tenant", "company_id": "company", "online_rent_claim_id": "old-claim",
                 "online_rent_claim_state": "review", "online_rent_claim_provider": "uni5pay",
                 "online_rent_claim_started_at": "2026-01-01T00:00:00+00:00"},
                {"id": "other-tenant", "company_id": "other", "online_rent_claim_id": "other-claim",
                 "online_rent_claim_state": "review", "online_rent_claim_provider": "uni5pay"},
            ])
            overview = server_function("payment_review_needed", {
                "db": db, "HTTPException": HTTPException, "Response": Response, "Depends": Depends,
                "get_current_user": lambda: None, "company_id_of": lambda user: user["company_id"],
                "iso": lambda date: date.isoformat(), "now_utc": lambda: datetime.now(timezone.utc),
                "timedelta": timedelta,
            })

            async def assert_review_visible():
                result = await overview(Response(), {"company_id": "company", "role": "admin"})
                reviews = [item for item in result["items"] if item["kind"] == "online-huurbetaling"]
                assert len(reviews) == 1
                assert reviews[0]["tenant_id"] == "tenant"
                assert reviews[0]["provider"] == "uni5pay"
                assert "controle" in reviews[0]["reason"]
                assert "old-claim" not in str(result) and "other-tenant" not in str(result)

            await assert_review_visible()
            entered, release = asyncio.Event(), asyncio.Event()

            async def start():
                async with _online_rent_start_claim({"company_id": "company", "tenant_id": "tenant"}, provider="mope") as claim:
                    claim["started"] = True
                    entered.set()
                    await asyncio.wait_for(release.wait(), 10)
                    return {"id": "new-payment"}

            first = asyncio.create_task(start())
            await asyncio.wait_for(entered.wait(), 10)
            await assert_review_visible()
            with pytest.raises(HTTPException) as error:
                await start()
            assert error.value.status_code == 409
            release.set()
            assert await first == {"id": "new-payment"}
            current = await db.tenants.find_one({"id": "tenant", "company_id": "company"})
            assert "online_rent_claim_id" not in current
            history = await db.online_rent_review_history.find_one({"company_id": "company", "tenant_id": "tenant"})
            assert history["_id"]["claim_id"] == "old-claim"
            assert history["provider"] == "uni5pay"
            assert history["started_at"] == "2026-01-01T00:00:00+00:00"
            assert await db.online_rent_review_history.count_documents({}) == 1
            await assert_review_visible()
            await db.tenants.update_one(
                {"id": "tenant"},
                {"$set": {"online_rent_claim_id": "unarchived", "online_rent_claim_state": "review"}},
            )
            failing = SimpleNamespace(update_one=AsyncMock(side_effect=AutoReconnect("offline")))
            failing.with_options = lambda **kwargs: failing
            monkeypatch.setattr(_deps, "db", SimpleNamespace(tenants=db.tenants, online_rent_review_history=failing))
            with pytest.raises(HTTPException) as error:
                await start()
            assert error.value.status_code == 503
            current = await db.tenants.find_one({"id": "tenant", "company_id": "company"})
            assert current["online_rent_claim_id"] == "unarchived"
            assert current["online_rent_claim_state"] == "review"
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("method", ["contant", "bank", "pin"])
def test_offline_payment_can_continue_after_old_online_review(monkeypatch, method):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_offline_review_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(_deps, "db", db)
        try:
            await db.tenants.insert_many([
                {"id": "tenant", "company_id": "company", "online_rent_claim_id": "old-claim",
                 "online_rent_claim_state": "review", "online_rent_claim_provider": "uni5pay",
                 "online_rent_claim_started_at": "2026-01-01T00:00:00+00:00"},
                {"id": "tenant", "company_id": "other", "online_rent_claim_id": "foreign-claim",
                 "online_rent_claim_state": "review"},
            ])
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant", "amount": 100,
                "paid_amount": 0, "currency": "SRD", "status": "open", "period_month": 1, "period_year": 2026,
            })
            await db.companies.insert_one({"id": "company", "name": "Test"})
            body = PaymentIn(tenant_id="tenant", amount=40, method=method, currency="SRD", category="huur",
                             invoice_ids=["invoice"])
            context = {
                "db": db, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
                "Optional": Optional, "List": List, "asyncio": asyncio, "payment_audit": payment_audit,
                "_next_receipt_number": AsyncMock(return_value="receipt"),
                "new_id": lambda: str(uuid.uuid4()), "iso": lambda date: date.isoformat(),
                "now_utc": lambda: datetime.now(timezone.utc), "_notify_tenant_payment": AsyncMock(),
                "_reconcile_power_after_payment": AsyncMock(), "_sync_plan_installments_with_invoice": AsyncMock(),
            }
            for function in ("_apply_payment_to_invoice", "_allocate_payment_to_invoices", "_create_payment_doc"):
                server_function(function, context)
            async with rent_checkout.cash_payment_claims(body, "company") as reservations:
                tenant = await db.tenants.find_one({"id": "tenant", "company_id": "company"})
                assert tenant["cash_rent_claim_method"] == method
                assert "online_rent_claim_id" not in tenant
                payment = await context["_create_payment_doc"](body, company_id="company",
                                                                cash_reservations=reservations)
                assert payment["status"] == "approved"
            assert await db.payments.count_documents({"company_id": "company", "tenant_id": "tenant"}) == 1
            assert (await db.invoices.find_one({"id": "invoice"}))["paid_amount"] == 40
            tenant = await db.tenants.find_one({"id": "tenant", "company_id": "company"})
            assert "cash_rent_claim_id" not in tenant and "online_rent_claim_id" not in tenant
            history = await db.online_rent_review_history.find_one({"company_id": "company", "tenant_id": "tenant"})
            assert history["_id"]["claim_id"] == "old-claim"
            assert history["provider"] == "uni5pay" and history["started_at"] == "2026-01-01T00:00:00+00:00"
            assert (await db.tenants.find_one({"id": "tenant", "company_id": "other"}))["online_rent_claim_id"] == "foreign-claim"

            await db.tenants.update_one(
                {"id": "tenant", "company_id": "company"},
                {"$set": {"online_rent_claim_id": "unarchived", "online_rent_claim_state": "review"}},
            )
            failing = SimpleNamespace(update_one=AsyncMock(side_effect=AutoReconnect("offline")))
            failing.with_options = lambda **kwargs: failing
            monkeypatch.setattr(_deps, "db", SimpleNamespace(tenants=db.tenants, online_rent_review_history=failing))
            with pytest.raises(HTTPException) as error:
                async with rent_checkout.cash_payment_claims(body, "company"):
                    pytest.fail("The old attempt must be preserved before changing the claim")
            assert error.value.status_code == 503
            tenant = await db.tenants.find_one({"id": "tenant", "company_id": "company"})
            assert tenant["online_rent_claim_id"] == "unarchived" and tenant["online_rent_claim_state"] == "review"
            assert "cash_rent_claim_id" not in tenant
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("method", ["contant", "bank", "pin"])
def test_offline_payment_continues_after_preserving_old_offline_review(monkeypatch, method):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_cash_review_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(_deps, "db", db)
        try:
            await db.cash_rent_review_history.create_index(
                [("company_id", 1), ("tenant_id", 1), ("claim_id", 1)], unique=True,
            )
            await db.tenants.insert_many([
                {"id": "tenant", "company_id": "company", "cash_rent_claim_id": "older",
                 "cash_rent_claim_state": "review", "cash_rent_claim_method": method,
                 "cash_rent_claim_started_at": "2026-01-01T00:00:00+00:00"},
                {"id": "tenant", "company_id": "other", "cash_rent_claim_id": "foreign",
                 "cash_rent_claim_state": "review"},
            ])
            await db.companies.insert_one({"id": "company", "name": "Test"})
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant",
                "amount": 100, "paid_amount": 0, "currency": "SRD", "status": "open",
                "period_month": 1, "period_year": 2026,
            })
            archived = await asyncio.gather(*[
                rent_checkout._archive_cash_review("company", "tenant") for _ in range(2)
            ])
            assert archived == ["older", "older"]
            assert await db.cash_rent_review_history.count_documents({"company_id": "company"}) == 1
            overview = server_function("payment_review_needed", {
                "db": db, "HTTPException": HTTPException, "Response": Response, "Depends": Depends,
                "get_current_user": lambda: None, "company_id_of": lambda user: user["company_id"],
                "iso": lambda date: date.isoformat(), "now_utc": rent_checkout._now, "timedelta": timedelta,
            })
            pending = await overview(Response(), {"company_id": "company", "staff": True})
            assert len(pending["items"]) == 1
            body = PaymentIn(tenant_id="tenant", amount=40, method=method, currency="SRD",
                             category="huur", invoice_ids=["invoice"],
                             cash_request_id="cash-request-review-0001" if method == "contant" else None)
            context = {
                "db": db, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
                "Optional": Optional, "List": List, "asyncio": asyncio, "payment_audit": payment_audit,
                "_next_receipt_number": AsyncMock(return_value="receipt"),
                "new_id": lambda: str(uuid.uuid4()), "iso": lambda date: date.isoformat(),
                "now_utc": lambda: datetime.now(timezone.utc), "_notify_tenant_payment": AsyncMock(),
                "_reconcile_power_after_payment": AsyncMock(), "_sync_plan_installments_with_invoice": AsyncMock(),
            }
            for function in ("_apply_payment_to_invoice", "_allocate_payment_to_invoices", "_create_payment_doc"):
                server_function(function, context)
            async with rent_checkout.cash_payment_claims(body, "company") as reservations:
                tenant = await db.tenants.find_one({"id": "tenant", "company_id": "company"})
                assert tenant["cash_rent_claim_id"] != "older"
                payment = await context["_create_payment_doc"](
                    body, company_id="company", cash_reservations=reservations,
                )
                assert payment["status"] == "approved"
            assert (await db.invoices.find_one({"id": "invoice"}))["paid_amount"] == 40
            history = await db.cash_rent_review_history.find_one({"company_id": "company", "tenant_id": "tenant"})
            assert history["claim_id"] == "older" and history["method"] == method
            assert history["started_at"] == "2026-01-01T00:00:00+00:00"
            review = await overview(Response(), {"company_id": "company", "staff": True})
            assert len(review["items"]) == 1 and review["items"][0]["id"] == history["id"]
            assert "older" not in str(review) and "foreign" not in str(review)
            assert (await db.tenants.find_one({"id": "tenant", "company_id": "other"}))["cash_rent_claim_id"] == "foreign"
            if method == "contant":
                with pytest.raises(HTTPException) as error:
                    async with rent_checkout.cash_payment_claims(body, "company"):
                        pytest.fail("The same cash request must not be recorded twice")
                assert error.value.status_code == 409
                assert await db.payments.count_documents({"company_id": "company", "tenant_id": "tenant"}) == 1

            await db.tenants.update_one(
                {"id": "tenant", "company_id": "company"},
                {"$set": {"cash_rent_claim_id": "unarchived", "cash_rent_claim_state": "review"}},
            )
            failing = SimpleNamespace(update_one=AsyncMock(side_effect=AutoReconnect("offline")))
            failing.with_options = lambda **kwargs: failing
            monkeypatch.setattr(_deps, "db", SimpleNamespace(tenants=db.tenants, cash_rent_review_history=failing))
            with pytest.raises(HTTPException) as error:
                async with rent_checkout.cash_payment_claims(body, "company"):
                    pytest.fail("The old review must be preserved before changing its claim")
            assert error.value.status_code == 503
            tenant = await db.tenants.find_one({"id": "tenant", "company_id": "company"})
            assert tenant["cash_rent_claim_id"] == "unarchived" and tenant["cash_rent_claim_state"] == "review"
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("first", ["online", "offline"])
def test_new_starts_preserve_both_older_review_claims(monkeypatch, first):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_both_reviews_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(_deps, "db", db)
        try:
            await db.cash_rent_review_history.create_index(
                [("company_id", 1), ("tenant_id", 1), ("claim_id", 1)], unique=True,
            )
            await db.tenants.insert_one({
                "id": "tenant", "company_id": "company",
                "cash_rent_claim_id": "old-cash", "cash_rent_claim_state": "review",
                "cash_rent_claim_method": "contant",
                "online_rent_claim_id": "old-online", "online_rent_claim_state": "review",
                "online_rent_claim_provider": "uni5pay",
            })
            await db.companies.insert_one({"id": "company", "name": "Test"})
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant", "amount": 100,
                "paid_amount": 0, "currency": "SRD", "status": "open", "period_month": 1, "period_year": 2026,
            })
            overview = server_function("payment_review_needed", {
                "db": db, "HTTPException": HTTPException, "Response": Response, "Depends": Depends,
                "get_current_user": lambda: None, "company_id_of": lambda user: user["company_id"],
                "iso": lambda date: date.isoformat(), "now_utc": rent_checkout._now, "timedelta": timedelta,
            })
            assert await _archive_online_review("company", "tenant", allow_cash_claim=True) == "old-online"
            items = (await overview(Response(), {"company_id": "company", "staff": True}))["items"]
            assert len(items) == 2
            body = PaymentIn(tenant_id="tenant", amount=40, method="contant", currency="SRD",
                             category="huur", invoice_ids=["invoice"])
            context = {
                "db": db, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
                "Optional": Optional, "List": List, "asyncio": asyncio, "payment_audit": payment_audit,
                "_next_receipt_number": AsyncMock(return_value="receipt"),
                "new_id": lambda: str(uuid.uuid4()), "iso": lambda date: date.isoformat(),
                "now_utc": lambda: datetime.now(timezone.utc), "_notify_tenant_payment": AsyncMock(),
                "_reconcile_power_after_payment": AsyncMock(), "_sync_plan_installments_with_invoice": AsyncMock(),
            }
            for function in ("_apply_payment_to_invoice", "_allocate_payment_to_invoices", "_create_payment_doc"):
                server_function(function, context)

            async def online():
                async with _online_rent_start_claim({"company_id": "company", "tenant_id": "tenant"}, provider="mope"):
                    tenant = await db.tenants.find_one({"id": "tenant"})
                    assert tenant["online_rent_claim_id"] != "old-online"

            async def offline():
                async with rent_checkout.cash_payment_claims(body, "company") as reservations:
                    tenant = await db.tenants.find_one({"id": "tenant"})
                    assert tenant["cash_rent_claim_id"] != "old-cash"
                    payment = await context["_create_payment_doc"](
                        body, company_id="company", cash_reservations=reservations,
                    )
                    assert payment["status"] == "approved"

            if first == "online":
                await online()
                await offline()
            else:
                await offline()
                await online()
            tenant = await db.tenants.find_one({"id": "tenant"})
            assert "online_rent_claim_id" not in tenant and "cash_rent_claim_id" not in tenant
            assert await db.cash_rent_review_history.count_documents({"claim_id": "old-cash"}) == 1
            assert await db.online_rent_review_history.count_documents({"_id.claim_id": "old-online"}) == 1
            assert (await db.invoices.find_one({"id": "invoice"}))["paid_amount"] == 40
            items = (await overview(Response(), {"company_id": "company", "staff": True}))["items"]
            assert len(items) == 2
            assert {item["kind"] for item in items} == {"online-huurbetaling", "contante-huurbetaling"}
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("method", ["contant", "bank", "pin"])
@pytest.mark.parametrize("first", ["online", "offline"])
def test_offline_booking_can_overlap_online_start_claim(monkeypatch, method, first):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_overlap_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(_deps, "db", db)
        online_entered, offline_entered, release_online = asyncio.Event(), asyncio.Event(), asyncio.Event()
        try:
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.companies.insert_one({"id": "company", "name": "Test"})
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant", "amount": 100,
                "paid_amount": 0, "currency": "SRD", "status": "open", "period_month": 1, "period_year": 2026,
            })
            body = PaymentIn(tenant_id="tenant", amount=40, method=method, currency="SRD",
                             category="huur", invoice_ids=["invoice"])
            context = {
                "db": db, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
                "Optional": Optional, "List": List, "asyncio": asyncio, "payment_audit": payment_audit,
                "_next_receipt_number": AsyncMock(return_value="receipt"),
                "new_id": lambda: str(uuid.uuid4()), "iso": lambda date: date.isoformat(),
                "now_utc": lambda: datetime.now(timezone.utc), "_notify_tenant_payment": AsyncMock(),
                "_reconcile_power_after_payment": AsyncMock(), "_sync_plan_installments_with_invoice": AsyncMock(),
            }
            for function in ("_apply_payment_to_invoice", "_allocate_payment_to_invoices", "_create_payment_doc"):
                server_function(function, context)

            async def online():
                if first == "offline":
                    await asyncio.wait_for(offline_entered.wait(), 10)
                async with _online_rent_start_claim(
                    {"company_id": "company", "tenant_id": "tenant"}, provider="uni5pay"
                ):
                    online_entered.set()
                    await asyncio.wait_for(release_online.wait(), 10)

            async def offline():
                if first == "online":
                    await asyncio.wait_for(online_entered.wait(), 10)
                async with rent_checkout.cash_payment_claims(body, "company") as reservations:
                    offline_entered.set()
                    await asyncio.wait_for(online_entered.wait(), 10)
                    tenant = await db.tenants.find_one({"id": "tenant", "company_id": "company"})
                    assert tenant["cash_rent_claim_state"] == tenant["online_rent_claim_state"] == "processing"
                    payment = await context["_create_payment_doc"](
                        body, company_id="company", cash_reservations=reservations,
                    )
                    assert payment["status"] == "approved"
                tenant = await db.tenants.find_one({"id": "tenant", "company_id": "company"})
                assert tenant["online_rent_claim_state"] == "processing"
                assert "cash_rent_claim_id" not in tenant
                release_online.set()

            await asyncio.wait_for(asyncio.gather(online(), offline()), 20)
            tenant = await db.tenants.find_one({"id": "tenant", "company_id": "company"})
            assert "online_rent_claim_id" not in tenant and "cash_rent_claim_id" not in tenant
            assert await db.payments.count_documents({"company_id": "company", "tenant_id": "tenant"}) == 1
            assert (await db.invoices.find_one({"id": "invoice"}))["paid_amount"] == 40
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_concurrent_direct_uni5pay_starts_record_separate_attempts(monkeypatch):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_parallel_direct_{uuid.uuid4().hex}"
        db = client[name]
        both_started = asyncio.Event()
        calls = []
        monkeypatch.setattr(_deps, "db", db)
        monkeypatch.setattr(_deps, "require_plan_feature", AsyncMock())
        monkeypatch.setattr(_deps, "new_id", lambda: str(uuid.uuid4()))
        monkeypatch.setattr(_deps, "now_utc", lambda: datetime.now(timezone.utc))
        monkeypatch.setattr(_deps, "iso", lambda value: value.isoformat())
        monkeypatch.setattr(company_uni5pay, "_config", AsyncMock(return_value={}))
        monkeypatch.setattr(company_uni5pay, "_active", lambda _: {"enabled": True, "api_key": "test", "mode": "test"})
        monkeypatch.setattr(company_uni5pay.provider, "_public_origin", lambda *args: "https://example.test")

        async def provider(path, api_key, payload):
            reference = payload["mchtOrderNo"]
            calls.append(reference)
            if len(calls) == 2:
                both_started.set()
            await asyncio.wait_for(both_started.wait(), 10)
            assert await db.direct_rent_provider_attempts.count_documents({}) == 2
            assert await db.direct_rent_provider_attempts.find_one({
                "_id": f"uni5pay:{reference}", "state": "starting",
            })
            return {"id": reference, "paymentLink": f"https://payment.uni5pay.sr/{reference}"}

        monkeypatch.setattr(company_uni5pay.provider, "_provider_post", provider)
        try:
            await db.tenants.insert_one({
                "id": "tenant", "company_id": "company", "name": "Tenant", "online_rent_claim_id": "older",
                "online_rent_claim_state": "review", "online_rent_claim_provider": "uni5pay",
                "online_rent_claim_started_at": "2026-01-01T18:55:00+00:00",
                "cash_rent_claim_id": "cash-in-progress",
            })
            older_qr = {
                "id": "older-qr", "company_id": "company", "tenant_id": "tenant",
                "currency": "SRD", "amount_cents": 10000, "method": "qr", "status": "pending",
                "created_at": "2026-01-01T12:50:00+00:00",
            }
            await db.kiosk_uni5pay_payments.insert_one(older_qr.copy())
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant",
                "currency": "SRD", "amount": 100, "paid_amount": 0, "status": "open",
                "rent_checkout_reservation": "pos-coordinated:existing",
            })
            intent = direct_rent_attempts.BookingIntent(
                category="huur", plain_amount_cents=10000, invoice_ids=["invoice"],
            )
            body = company_uni5pay.PaymentRequestIn(
                tenant_id="tenant", amount=100, method="link", booking_intent=intent,
            )
            results = await asyncio.gather(
                company_uni5pay.kiosk_request(body, {"company_id": "company"}),
                company_uni5pay.tenant_request(body, {"company_id": "company", "id": "tenant"}),
            )
            assert len({result["id"] for result in results}) == 2
            attempts = await db.direct_rent_provider_attempts.find({}).to_list(None)
            assert len(attempts) == 2 and all(attempt["state"] == "created" for attempt in attempts)
            assert {attempt["transaction_id"] for attempt in attempts} == {result["id"] for result in results}
            assert all(attempt["booking_intent"]["invoice_ids"] == ["invoice"] for attempt in attempts)
            assert await db.kiosk_uni5pay_payments.count_documents({}) == 3
            assert await db.kiosk_uni5pay_payments.find_one({"id": "older-qr"}, {"_id": 0}) == older_qr
            tenant = await db.tenants.find_one({"id": "tenant"})
            assert tenant["online_rent_claim_id"] == "older" and tenant["cash_rent_claim_id"] == "cash-in-progress"
            assert tenant["online_rent_claim_state"] == "review"
            assert tenant["online_rent_claim_provider"] == "uni5pay"
            assert tenant["online_rent_claim_started_at"] == "2026-01-01T18:55:00+00:00"
            assert (await db.invoices.find_one({"id": "invoice"}))["rent_checkout_reservation"] == "pos-coordinated:existing"
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("route", ["uni-kiosk", "uni-tenant", "mope-kiosk", "mope-tenant", "stripe-kiosk"])
def test_direct_payment_starts_alongside_existing_claims(monkeypatch, route):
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
        started = []
        state = {"uncertain": False}
        if route.startswith("uni"):
            provider, method = company_uni5pay, "_create_request"
        elif route.startswith("mope"):
            provider, method = company_mope, "_create_request"
        else:
            provider, method = company_stripe, "_create_intent"

        async def create(*args, before_provider_request, **kwargs):
            before_provider_request()
            started.append(True)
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
            second = asyncio.create_task(start())
            for _ in range(100):
                if len(started) == 2:
                    break
                await asyncio.sleep(0.01)
            assert len(started) == 2
            release.set()
            assert await task == {"status": "pending"}
            assert await second == {"status": "pending"}
            assert "online_rent_claim_id" not in await db.tenants.find_one({"id": "tenant"})

            await db.tenants.update_one(
                {"company_id": "company", "id": "tenant"},
                {"$set": {"online_rent_claim_id": "older", "online_rent_claim_state": "review",
                          "cash_rent_claim_id": "cash-in-progress"}},
            )
            await db.invoices.update_one(
                {"id": "invoice"}, {"$set": {"rent_checkout_reservation": "pos-coordinated:existing"}},
            )
            state["uncertain"] = True
            with pytest.raises(HTTPException) as error:
                await start()
            assert error.value.status_code == 502 and "niet bevestigd" in error.value.detail
            state["uncertain"] = False
            assert await start() == {"status": "pending"}
            tenant = await db.tenants.find_one({"id": "tenant"})
            assert tenant["online_rent_claim_id"] == "older" and tenant["cash_rent_claim_id"] == "cash-in-progress"
            assert (await db.invoices.find_one({"id": "invoice"}))["rent_checkout_reservation"] == "pos-coordinated:existing"
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())
