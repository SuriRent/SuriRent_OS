import asyncio
import copy
import os
import re
import uuid
from types import SimpleNamespace
from typing import List, Optional
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from motor.motor_asyncio import AsyncIOMotorClient

import direct_rent_attempts
import payment_audit
from models import PaymentIn
from routes import _deps
from test_rent_checkout import Collection, checkout, server_function, store

CREATE_MOPE = checkout.mope._create_request


def _attempt(reference, provider="uni5pay", method="uni5pay_link"):
    return {
        "_id": f"{provider}:{reference}", "id": f"{provider}:{reference}", "state": "created",
        "provider": provider, "method": method, "transaction_id": reference,
        "company_id": "company-a", "tenant_id": "tenant-a", "currency": "SRD", "amount_cents": 10000,
    }


def test_booking_intent_is_saved_with_scoped_invoice_and_installment_snapshots(store):
    async def scenario():
        store.payment_plans = Collection([{
            "id": "plan-a", "company_id": "company-a", "tenant_id": "tenant-a", "currency": "SRD",
            "invoice_ids": ["invoice-a"], "status": "active",
        }])
        store.payment_plan_installments = Collection([{
            "plan_id": "plan-a", "sequence": 2, "amount": 50, "status": "pending", "due_date": "2026-03-01",
        }])
        intent = direct_rent_attempts.BookingIntent(
            plain_amount_cents=5000, category="huur", invoice_ids=["invoice-a"],
            plan_items=[{"plan_id": "plan-a", "seq": 2, "amount_cents": 5000}],
        )
        await direct_rent_attempts.start(
            store, provider="uni5pay", reference="order", company_id="company-a", tenant_id="tenant-a",
            method="uni5pay_link", amount_cents=10000, currency="SRD", created_at="now",
            booking_intent=intent,
        )
        saved = store.direct_rent_provider_attempts.rows[0]["booking_intent"]
        assert saved["invoice_ids"] == ["invoice-a"]
        assert saved["plan_items"][0]["amount_cents"] == 5000
        assert saved["invoice_snapshot"][0]["id"] == "invoice-a"
        assert saved["installment_snapshot"][0]["amount"] == 50
        assert saved["plan_snapshot"][0]["invoice_ids"] == ["invoice-a"]

    asyncio.run(scenario())


@pytest.mark.parametrize("change", ["tenant", "currency", "amount", "duplicate_invoice", "missing_installment"])
def test_invalid_booking_intent_does_not_create_attempt(store, change):
    async def scenario():
        store.payment_plans = Collection([{
            "id": "plan-a", "company_id": "company-a", "tenant_id": "tenant-a", "currency": "SRD",
        }])
        store.payment_plan_installments = Collection([{"plan_id": "plan-a", "sequence": 2}])
        data = {
            "plain_amount_cents": 5000, "category": "huur", "invoice_ids": ["invoice-a"],
            "plan_items": [{"plan_id": "plan-a", "seq": 2, "amount_cents": 5000}],
        }
        tenant = "tenant-a"
        currency = "SRD"
        if change == "tenant":
            tenant = "other-tenant"
        elif change == "currency":
            currency = "USD"
        elif change == "amount":
            data["plain_amount_cents"] = 4999
        elif change == "duplicate_invoice":
            data["invoice_ids"].append("invoice-a")
        else:
            data["plan_items"][0]["seq"] = 3
        with pytest.raises(HTTPException):
            await direct_rent_attempts.start(
                store, provider="uni5pay", reference="order", company_id="company-a", tenant_id=tenant,
                method="uni5pay_link", amount_cents=10000, currency=currency, created_at="now",
                booking_intent=direct_rent_attempts.BookingIntent(**data),
            )
        assert not store.direct_rent_provider_attempts.rows

    asyncio.run(scenario())


def test_paid_direct_attempts_are_tracked_separately_and_only_booked_payments_count(store, monkeypatch):
    async def scenario():
        first, second = _attempt("first"), _attempt("second")
        store.direct_rent_provider_attempts.rows.extend([first, second])
        store.payments.rows.extend([
            {"id": "p1", "company_id": "company-a", "tenant_id": "tenant-a", "status": "approved",
             "uni5pay_transaction_id": "first", "amount": 100, "currency": "SRD"},
            {"id": "other", "company_id": "company-b", "tenant_id": "tenant-a", "status": "approved",
             "uni5pay_transaction_id": "second", "amount": 100, "currency": "SRD"},
        ])
        monkeypatch.setattr(checkout.uni5pay, "_get_payment", AsyncMock(
            return_value={"status": "paid", "amount_cents": 10000, "currency": "SRD", "method": "link"},
        ))
        await direct_rent_attempts.check_created(store, copy.deepcopy(first))
        await direct_rent_attempts.check_created(store, copy.deepcopy(second))
        assert first["state"] == "completed"
        assert second["state"] == "created"
        assert second["paid_first_seen_at"]
        await direct_rent_attempts.check_created(store, copy.deepcopy(second))
        assert second["state"] == "paid_unbooked"
        assert second["recorded_amount_cents"] == 0
        assert len(store.payments.rows) == 2
        store.payments.rows.append({
            "id": "p2", "company_id": "company-a", "tenant_id": "tenant-a", "status": "approved",
            "uni5pay_transaction_id": "second", "amount": 100, "currency": "SRD",
        })
        await direct_rent_attempts.check_created(store, copy.deepcopy(second))
        assert second["state"] == "completed"
        assert len(store.payments.rows) == 3

    asyncio.run(scenario())


def test_provider_check_does_not_complete_a_booking_still_in_progress(store, monkeypatch):
    async def scenario():
        attempt = _attempt("payment")
        attempt.update({"state": "paid_unbooked", "auto_booking_state": "processing",
                        "auto_booking_run_id": "run", "auto_booking_started_at": "9999"})
        store.direct_rent_provider_attempts.rows.append(attempt)
        store.payments.rows.append({
            "id": "p", "company_id": "company-a", "tenant_id": "tenant-a", "status": "approved",
            "uni5pay_transaction_id": "payment", "amount": 100, "currency": "SRD",
        })
        monkeypatch.setattr(checkout.uni5pay, "_get_payment", AsyncMock(return_value={
            "status": "paid", "currency": "SRD", "amount_cents": 10000, "method": "link",
        }))

        stale = copy.deepcopy(attempt)
        del stale["auto_booking_state"]
        await direct_rent_attempts.check_created(store, stale)
        assert attempt["state"] == "paid_unbooked"
        await direct_rent_attempts.check_created(store, copy.deepcopy(attempt))
        assert attempt["state"] == "paid_unbooked"

    asyncio.run(scenario())


@pytest.mark.parametrize("provider", ["uni5pay", "mope", "stripe"])
def test_auto_booking_reserves_provider_amount_before_booking(store, monkeypatch, provider):
    async def scenario():
        method = {"uni5pay": "uni5pay_link", "mope": "mope", "stripe": "creditcard"}[provider]
        attempt = _attempt("payment", provider, method)
        attempt["state"] = "paid_unbooked"
        attempt["booking_intent"] = {
            "category": "huur", "plain_amount_cents": 10000, "invoice_ids": ["invoice-a"], "plan_items": [],
        }
        store.direct_rent_provider_attempts.rows.append(attempt)
        tx = {
            "company_id": "company-a", "tenant_id": "tenant-a", "currency": "SRD", "status": "paid",
            "amount_cents": 10000, "booked_amount_cents": 0, "direct_rent_attempt_id": attempt["_id"],
        }
        if provider == "uni5pay":
            tx.update({"id": "payment", "method": "link"})
            store.kiosk_uni5pay_payments = Collection([tx])
            reference = "uni5pay_transaction_id"
            collection = store.kiosk_uni5pay_payments
        elif provider == "mope":
            tx["payment_request_id"] = "payment"
            store.kiosk_mope_payments = Collection([tx])
            reference = "mope_payment_request_id"
            collection = store.kiosk_mope_payments
        else:
            tx.update({"payment_intent_id": "payment", "amount": 100, "method": "card", "consumed": False})
            tx.pop("booked_amount_cents")
            store.kiosk_stripe_payments = Collection([tx])
            reference = "stripe_payment_intent_id"
            collection = store.kiosk_stripe_payments

        async def book(data):
            if provider == "stripe":
                assert collection.rows[0]["consumed"] is True
                assert collection.rows[0]["booked_amount"] == 100
            else:
                assert collection.rows[0]["booked_amount_cents"] == 10000
            assert collection.rows[0]["direct_auto_booking_attempt_id"] == attempt["_id"]
            assert data["invoice_ids"] == ["invoice-a"]

        booking = AsyncMock(side_effect=book)
        monkeypatch.setattr(_deps, "book_rent_checkout", booking)
        await asyncio.gather(*[
            direct_rent_attempts.auto_book_invoice_attempt(store, copy.deepcopy(attempt), reference)
            for _ in range(2)
        ])
        assert booking.await_count == 1
        assert attempt["state"] == "completed"

    asyncio.run(scenario())


def test_auto_booking_keeps_review_receipt_uncompleted(store, monkeypatch):
    attempt = _attempt("payment")
    attempt.update({"state": "paid_unbooked", "booking_intent": {
        "category": "huur", "plain_amount_cents": 10000, "invoice_ids": ["invoice-a"], "plan_items": [],
    }})
    store.direct_rent_provider_attempts.rows.append(attempt)
    store.kiosk_uni5pay_payments = Collection([{
        "id": "payment", "company_id": "company-a", "tenant_id": "tenant-a", "currency": "SRD",
        "method": "link", "status": "paid", "amount_cents": 10000, "booked_amount_cents": 0,
        "direct_rent_attempt_id": attempt["_id"],
    }])
    booking = AsyncMock(return_value={"status": "allocation_review"})
    monkeypatch.setattr(_deps, "book_rent_checkout", booking)

    asyncio.run(direct_rent_attempts.auto_book_invoice_attempt(store, copy.deepcopy(attempt), "uni5pay_transaction_id"))

    booking.assert_awaited_once()
    assert attempt["state"] == "review"
    assert attempt["review_reason"] == "payment_requires_allocation_review"
    assert "rent_checkout_reservation" not in store.invoices.rows[0]


def test_auto_booking_does_not_race_a_previously_consumed_receipt(store, monkeypatch):
    attempt = _attempt("payment")
    attempt.update({"state": "paid_unbooked", "booking_intent": {
        "category": "huur", "plain_amount_cents": 10000, "invoice_ids": ["invoice-a"], "plan_items": [],
    }})
    store.direct_rent_provider_attempts.rows.append(attempt)
    store.kiosk_uni5pay_payments = Collection([{
        "id": "payment", "company_id": "company-a", "tenant_id": "tenant-a", "currency": "SRD",
        "method": "link", "status": "paid", "amount_cents": 10000, "booked_amount_cents": 10000,
        "direct_rent_attempt_id": attempt["_id"],
    }])
    booking = AsyncMock()
    monkeypatch.setattr(_deps, "book_rent_checkout", booking)
    asyncio.run(direct_rent_attempts.auto_book_invoice_attempt(store, copy.deepcopy(attempt), "uni5pay_transaction_id"))
    booking.assert_not_awaited()
    assert attempt["state"] == "paid_unbooked"
    assert "auto_booking_state" not in attempt


def test_auto_booking_failure_requires_review_without_repeating(store, monkeypatch):
    async def scenario():
        attempt = _attempt("payment")
        attempt.update({"state": "paid_unbooked", "booking_intent": {
            "category": "huur", "plain_amount_cents": 10000, "invoice_ids": ["invoice-a"], "plan_items": [],
        }})
        store.direct_rent_provider_attempts.rows.append(attempt)
        store.kiosk_uni5pay_payments = Collection([{
            "id": "payment", "company_id": "company-a", "tenant_id": "tenant-a", "currency": "SRD",
            "method": "link", "status": "paid", "amount_cents": 10000, "booked_amount_cents": 0,
            "direct_rent_attempt_id": attempt["_id"],
        }])
        booking = AsyncMock(side_effect=RuntimeError("simulated failure"))
        monkeypatch.setattr(_deps, "book_rent_checkout", booking)
        await direct_rent_attempts.auto_book_invoice_attempt(store, copy.deepcopy(attempt), "uni5pay_transaction_id")
        assert attempt["state"] == "review"
        assert attempt["review_reason"] == "automatic_booking_interrupted"
        await direct_rent_attempts.auto_book_invoice_attempt(store, copy.deepcopy(attempt), "uni5pay_transaction_id")
        booking.assert_awaited_once()

    asyncio.run(scenario())


def test_invoice_conflict_releases_partial_claim_and_retries_reserved_receipt(store, monkeypatch):
    async def scenario():
        attempt = _attempt("payment")
        attempt.update({"state": "paid_unbooked", "booking_intent": {
            "category": "huur", "plain_amount_cents": 10000,
            "invoice_ids": ["invoice-a", "invoice-b"], "plan_items": [],
        }})
        store.direct_rent_provider_attempts.rows.append(attempt)
        store.invoices.rows.append({
            "id": "invoice-b", "company_id": "company-a", "tenant_id": "tenant-a",
        })
        store.kiosk_uni5pay_payments = Collection([{
            "id": "payment", "company_id": "company-a", "tenant_id": "tenant-a", "currency": "SRD",
            "method": "link", "status": "paid", "amount_cents": 10000, "booked_amount_cents": 0,
            "direct_rent_attempt_id": attempt["_id"],
        }])
        original_update = store.invoices.update_one
        conflict = True

        async def update(query, changes, **kwargs):
            nonlocal conflict
            if conflict and query.get("id") == "invoice-b" and "$set" in changes:
                store.invoices.rows[1]["rent_checkout_reservation"] = "another-payment"
                conflict = False
            return await original_update(query, changes, **kwargs)

        monkeypatch.setattr(store.invoices, "update_one", update)
        booking = AsyncMock()
        monkeypatch.setattr(_deps, "book_rent_checkout", booking)
        await direct_rent_attempts.auto_book_invoice_attempt(store, copy.deepcopy(attempt), "uni5pay_transaction_id")
        assert attempt["state"] == "paid_unbooked"
        assert attempt["auto_booking_state"] == "waiting_invoice"
        assert "rent_checkout_reservation" not in store.invoices.rows[0]
        assert store.invoices.rows[1]["rent_checkout_reservation"] == "another-payment"
        assert store.kiosk_uni5pay_payments.rows[0]["booked_amount_cents"] == 10000
        booking.assert_not_awaited()

        del store.invoices.rows[1]["rent_checkout_reservation"]
        await direct_rent_attempts.auto_book_invoice_attempt(store, copy.deepcopy(attempt), "uni5pay_transaction_id")
        assert attempt["state"] == "completed"
        assert set(booking.await_args.args[0]["reservation_ids"]) == {"invoice-a", "invoice-b"}
        assert all("rent_checkout_reservation" not in row for row in store.invoices.rows)

    asyncio.run(scenario())


def test_invoice_release_failure_retries_without_rebooking(store, monkeypatch):
    async def scenario():
        attempt = _attempt("payment")
        attempt.update({"state": "paid_unbooked", "booking_intent": {
            "category": "huur", "plain_amount_cents": 10000,
            "invoice_ids": ["invoice-a"], "plan_items": [],
        }})
        store.direct_rent_provider_attempts.rows.append(attempt)
        store.kiosk_uni5pay_payments = Collection([{
            "id": "payment", "company_id": "company-a", "tenant_id": "tenant-a", "currency": "SRD",
            "method": "link", "status": "paid", "amount_cents": 10000, "booked_amount_cents": 0,
            "direct_rent_attempt_id": attempt["_id"],
        }])
        original_update = store.invoices.update_many
        fail = True

        async def update(query, changes, **kwargs):
            nonlocal fail
            if fail:
                fail = False
                raise RuntimeError("release failed")
            return await original_update(query, changes, **kwargs)

        monkeypatch.setattr(store.invoices, "update_many", update)
        booking = AsyncMock()
        monkeypatch.setattr(_deps, "book_rent_checkout", booking)
        with pytest.raises(RuntimeError, match="release failed"):
            await direct_rent_attempts.auto_book_invoice_attempt(
                store, copy.deepcopy(attempt), "uni5pay_transaction_id",
            )
        assert attempt["state"] == "paid_unbooked"
        assert attempt["auto_booking_state"] == "finalizing"
        assert store.invoices.rows[0]["rent_checkout_reservation"].startswith("invoice-change:direct:")
        await direct_rent_attempts.check_created(store, copy.deepcopy(attempt))
        assert attempt["state"] == "completed"
        assert "rent_checkout_reservation" not in store.invoices.rows[0]
        booking.assert_awaited_once()

    asyncio.run(scenario())


def test_finishing_a_booking_leaves_other_reservations_untouched(store):
    async def scenario():
        attempt = _attempt("payment")
        attempt.update({
            "state": "paid_unbooked", "auto_booking_state": "finalizing", "auto_booking_run_id": "run",
            "booking_intent": {"invoice_ids": ["invoice-a", "invoice-b"]},
        })
        store.direct_rent_provider_attempts.rows.append(attempt)
        store.invoices.rows[0]["rent_checkout_reservation"] = "invoice-change:direct:run"
        store.invoices.rows.extend([
            {"id": "invoice-b", "company_id": "company-a", "tenant_id": "tenant-a",
             "rent_checkout_reservation": "newer-payment"},
            {"id": "invoice-a", "company_id": "other", "tenant_id": "tenant-a",
             "rent_checkout_reservation": "invoice-change:direct:run"},
        ])
        await direct_rent_attempts.check_created(store, copy.deepcopy(attempt))
        await direct_rent_attempts.finish_auto_booking(store, {**attempt, "auto_booking_state": "finalizing"})
        assert attempt["state"] == "completed"
        assert "rent_checkout_reservation" not in store.invoices.rows[0]
        assert store.invoices.rows[1]["rent_checkout_reservation"] == "newer-payment"
        assert store.invoices.rows[2]["rent_checkout_reservation"] == "invoice-change:direct:run"

    asyncio.run(scenario())


def test_interrupted_automatic_booking_is_reported_without_rebooking(store, monkeypatch):
    async def scenario():
        attempt = _attempt("payment")
        attempt.update({
            "state": "paid_unbooked", "paid_first_seen_at": "2000-01-01T00:00:00+00:00",
            "auto_booking_state": "processing", "auto_booking_run_id": "old-run",
            "auto_booking_started_at": "2000-01-01T00:00:00+00:00",
            "booking_intent": {"category": "huur", "plain_amount_cents": 10000,
                               "invoice_ids": ["invoice-a"], "plan_items": []},
        })
        store.direct_rent_provider_attempts.rows.append(attempt)
        store.invoices.rows[0]["rent_checkout_reservation"] = "invoice-change:direct:old-run"
        monkeypatch.setattr(checkout.uni5pay, "_get_payment", AsyncMock(return_value={
            "status": "paid", "currency": "SRD", "amount_cents": 10000, "method": "link",
        }))
        booking = AsyncMock()
        monkeypatch.setattr(_deps, "book_rent_checkout", booking)
        for _ in range(3):
            await direct_rent_attempts.check_created(store, copy.deepcopy(attempt))
            assert attempt["state"] == "review"
            assert attempt["review_reason"] == "automatic_booking_interrupted"
            assert store.invoices.rows[0]["rent_checkout_reservation"] == "invoice-change:direct:old-run"
            assert not store.payments.rows
        booking.assert_not_awaited()

    asyncio.run(scenario())


@pytest.mark.parametrize(("old_state", "booking_state"), [
    ("paid_unbooked", "processing"), ("review", "processing"), ("review", "review"),
])
@pytest.mark.parametrize("damage", [
    "none", "duplicate", "incomplete", "duplicate_record", "provider_claim", "unapproved", "invalid_duplicate",
])
def test_interrupted_booking_recovers_only_a_proven_receipt(store, monkeypatch, old_state, booking_state, damage):
    async def scenario():
        attempt = _attempt("payment")
        attempt.update({
            "state": old_state, "paid_first_seen_at": "2000-01-01T00:00:00+00:00",
            "auto_booking_state": booking_state, "auto_booking_run_id": "old-run",
            "auto_booking_started_at": "2000-01-01T00:00:00+00:00",
            "booking_intent": {"category": "huur", "plain_amount_cents": 10000,
                               "invoice_ids": ["invoice-a"], "plan_items": []},
        })
        if old_state == "review":
            attempt["review_reason"] = "automatic_booking_interrupted"
        store.direct_rent_provider_attempts.rows.append(attempt)
        store.invoices.rows[0]["rent_checkout_reservation"] = "invoice-change:direct:old-run"
        tx = {
            "id": "payment", "company_id": "company-a", "tenant_id": "tenant-a", "currency": "SRD",
            "method": "link", "status": "paid", "amount_cents": 10000, "booked_amount_cents": 10000,
            "direct_rent_attempt_id": attempt["_id"], "direct_auto_booking_attempt_id": attempt["_id"],
        }
        if damage == "provider_claim":
            del tx["direct_auto_booking_attempt_id"]
        store.kiosk_uni5pay_payments = Collection([tx])
        payment = {
            "id": "receipt", "receipt_number": "R001", "company_id": "company-a", "tenant_id": "tenant-a",
            "status": "allocation_review" if damage == "unapproved" else "approved",
            "uni5pay_transaction_id": "payment", "rent_checkout_id": attempt["_id"],
            "amount": 100, "currency": "SRD", "method": "uni5pay_link", "category": "huur",
            "invoice_ids": ["invoice-a"], "allocations": [{"invoice_id": "invoice-a",
                                                            "amount": 40 if damage == "incomplete" else 100}],
        }
        if damage in {"duplicate", "invalid_duplicate"}:
            payment.pop("allocations")
            payment["duplicate_receipt_amount"] = 100
            payment["duplicate_receipt_state"] = "review" if damage == "duplicate" else "unexpected"
        store.payments.rows.append(payment)
        if damage == "duplicate_record":
            store.payments.rows.append({**payment, "id": "duplicate"})
        monkeypatch.setattr(checkout.uni5pay, "_get_payment", AsyncMock(return_value={
            "status": "paid", "currency": "SRD", "amount_cents": 10000, "method": "link",
        }))
        book = AsyncMock()
        monkeypatch.setattr(_deps, "book_rent_checkout", book)
        await direct_rent_attempts.check_created(store, copy.deepcopy(attempt))
        if damage in {"none", "duplicate"}:
            assert attempt["state"] == "completed"
            assert "review_reason" not in attempt
            assert "rent_checkout_reservation" not in store.invoices.rows[0]
            assert attempt["auto_booking_recovered_at"]
        else:
            assert attempt["state"] == "review"
            assert store.invoices.rows[0]["rent_checkout_reservation"] == "invoice-change:direct:old-run"
        book.assert_not_awaited()

    asyncio.run(scenario())


@pytest.mark.parametrize("provider,method", [
    ("uni5pay", "uni5pay_qr"), ("mope", "mope"), ("stripe", "creditcard"),
])
def test_provider_status_is_checked_with_company_and_tenant_scope(store, monkeypatch, provider, method):
    attempt = _attempt("payment", provider, method)
    store.direct_rent_provider_attempts.rows.append(attempt)
    response = {"status": "pending", "currency": "SRD", "amount_cents": 10000, "amount": 100,
                "method": "qr"}
    if provider == "uni5pay":
        check = AsyncMock(return_value=response)
        monkeypatch.setattr(checkout.uni5pay, "_get_payment", check)
    elif provider == "mope":
        check = AsyncMock(return_value=response)
        monkeypatch.setattr(checkout.mope, "_get_payment", check)
    else:
        response["method"] = "card"
        check = AsyncMock(return_value=response)
        monkeypatch.setattr(checkout, "_provider_tx", check)
    asyncio.run(direct_rent_attempts.check_created(store, copy.deepcopy(attempt)))
    assert attempt["provider_status"] == "pending"
    if provider == "uni5pay":
        check.assert_awaited_once_with("payment", "company-a", "tenant-a")
    elif provider == "mope":
        check.assert_awaited_once_with("payment", company_id="company-a", tenant_id="tenant-a")
    else:
        assert check.await_args.args[0]["tenant_id"] == "tenant-a"
        assert check.await_args.args[0]["company_id"] == "company-a"


def test_provider_error_or_mismatched_amount_does_not_confirm_payment(store, monkeypatch):
    attempt = _attempt("payment")
    store.direct_rent_provider_attempts.rows.append(attempt)
    check = AsyncMock(side_effect=HTTPException(502, "status unavailable"))
    monkeypatch.setattr(checkout.uni5pay, "_get_payment", check)
    with pytest.raises(HTTPException):
        asyncio.run(direct_rent_attempts.check_created(store, copy.deepcopy(attempt)))
    check.side_effect = None
    check.return_value = {"status": "paid", "currency": "SRD", "amount_cents": 9900, "method": "link"}
    with pytest.raises(HTTPException, match="komt niet overeen"):
        asyncio.run(direct_rent_attempts.check_created(store, copy.deepcopy(attempt)))
    assert attempt["state"] == "created"
    assert "provider_status" not in attempt


def test_locally_expired_mope_is_not_treated_as_final(store, monkeypatch):
    attempt = _attempt("payment", "mope", "mope")
    store.direct_rent_provider_attempts.rows.append(attempt)
    monkeypatch.setattr(checkout.mope, "_get_payment", AsyncMock(return_value={
        "status": "expired", "currency": "SRD", "amount_cents": 10000,
    }))
    with pytest.raises(HTTPException, match="niet worden bevestigd"):
        asyncio.run(direct_rent_attempts.check_created(store, copy.deepcopy(attempt)))
    assert attempt["state"] == "created"


def test_repeated_status_errors_are_reported_without_marking_paid(store, monkeypatch):
    async def scenario():
        attempt = _attempt("payment")
        store.direct_rent_provider_attempts.rows.append(attempt)
        for _ in range(3):
            await direct_rent_attempts.record_check_failure(store, copy.deepcopy(attempt))
        assert attempt["verification_state"] == "unavailable"
        assert attempt["state"] == "created"
        assert "provider_status" not in attempt
        monkeypatch.setattr(checkout.uni5pay, "_get_payment", AsyncMock(return_value={
            "status": "pending", "currency": "SRD", "amount_cents": 10000, "method": "link",
        }))
        await direct_rent_attempts.check_created(store, copy.deepcopy(attempt))
        assert attempt["verification_state"] == "ok"
        assert attempt["verification_failures"] == 0

    asyncio.run(scenario())


def test_wrong_currency_in_booked_record_requires_review(store, monkeypatch):
    attempt = _attempt("payment")
    store.direct_rent_provider_attempts.rows.append(attempt)
    store.payments.rows.append({
        "id": "p", "company_id": "company-a", "tenant_id": "tenant-a", "status": "approved",
        "uni5pay_transaction_id": "payment", "amount": 100, "currency": "USD",
    })
    monkeypatch.setattr(checkout.uni5pay, "_get_payment", AsyncMock(
        return_value={"status": "paid", "currency": "SRD", "amount_cents": 10000, "method": "link"},
    ))
    asyncio.run(direct_rent_attempts.check_created(store, copy.deepcopy(attempt)))
    assert attempt["state"] == "review"
    assert attempt["review_reason"] == "payment_records_mismatch"


def test_interrupted_attempt_recovers_only_a_matching_provider_record(store):
    async def scenario():
        attempt = _attempt("order")
        attempt.update({"state": "starting", "mode": "test"})
        attempt.pop("transaction_id")
        store.direct_rent_provider_attempts.rows.append(attempt)
        store.kiosk_uni5pay_payments = Collection([{
            "id": "tx", "company_id": "company-a", "tenant_id": "other-tenant",
            "direct_rent_attempt_id": attempt["_id"], "method": "link", "mode": "test",
            "amount_cents": 10000, "currency": "SRD",
        }])
        await direct_rent_attempts.recover_starting(store, copy.deepcopy(attempt))
        assert attempt["state"] == "starting"
        store.kiosk_uni5pay_payments.rows[0]["tenant_id"] = "tenant-a"
        await direct_rent_attempts.recover_starting(store, copy.deepcopy(attempt))
        assert attempt["state"] == "created"
        assert attempt["transaction_id"] == "tx"
        await direct_rent_attempts.finish(
            store, attempt_id=attempt["_id"], company_id="company-a", tenant_id="tenant-a",
            transaction_id="tx", updated_at="later",
        )
        with pytest.raises(HTTPException):
            await direct_rent_attempts.finish(
                store, attempt_id=attempt["_id"], company_id="company-a", tenant_id="tenant-a",
                transaction_id="different", updated_at="later",
            )

    asyncio.run(scenario())


@pytest.mark.parametrize("provider", ["mope", "stripe"])
def test_direct_provider_creation_records_and_links_attempt(store, monkeypatch, provider):
    async def scenario():
        monkeypatch.setattr(_deps, "require_plan_feature", AsyncMock())
        monkeypatch.setattr(_deps, "now_utc", lambda: "now")
        monkeypatch.setattr(_deps, "iso", lambda value: value)
        monkeypatch.setattr(_deps, "public_url", lambda path: "https://example.test" + path)
        marked = []
        if provider == "mope":
            monkeypatch.setattr(checkout.mope, "_create_request", CREATE_MOPE)
            store.kiosk_mope_payments = Collection()
            monkeypatch.setattr(checkout.mope, "_config", AsyncMock(return_value={"api_token": "fixture"}))
            monkeypatch.setattr(checkout.mope, "_active", lambda _: True)
            monkeypatch.setattr(checkout.mope, "_request_api", AsyncMock(return_value=SimpleNamespace(is_success=True)))
            monkeypatch.setattr(checkout.mope, "_response_payload", lambda _: {
                "id": "request-id", "url": "https://mope.sr/pay",
            })
            result = await checkout.mope._create_request(
                "company-a", "tenant-a", 100, "SRD", "kiosk",
                before_provider_request=lambda: marked.append(True),
            )
            transaction_id = result["payment_id"]
        else:
            monkeypatch.setattr(checkout.cards, "_cfg_doc", AsyncMock(return_value={}))
            monkeypatch.setattr(checkout.cards, "_active", lambda _: {
                "enabled": True, "methods": ["card"], "secret_key": "fixture",
                "publishable_key": "pk_test", "mode": "test",
            })
            monkeypatch.setattr(checkout.cards, "_to_eur_cents", AsyncMock(return_value=(250, 40)))
            created = []

            def create_intent(**kwargs):
                created.append(kwargs)
                return SimpleNamespace(id="pi-id", client_secret="fixture", next_action=None)

            monkeypatch.setattr(checkout.cards.stripe.PaymentIntent, "create", create_intent)
            result = await checkout.cards._create_intent(
                checkout.cards.KioskIntentIn(tenant_id="tenant-a", amount=100, method="card"),
                "company-a", before_provider_request=lambda: marked.append(True),
            )
            transaction_id = result["payment_intent_id"]
            assert created[0]["metadata"]["surirent_attempt_id"] == store.direct_rent_provider_attempts.rows[0]["provider_reference"]
        attempt = store.direct_rent_provider_attempts.rows[0]
        assert marked == [True]
        assert attempt["state"] == "created"
        assert attempt["transaction_id"] == transaction_id
        assert attempt["amount_cents"] == 10000
        assert "fixture" not in str(attempt)

    asyncio.run(scenario())


def test_attempt_tracking_with_local_mongodb(monkeypatch):
    url = os.environ.get("TEST_MONGO_URL")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, serverSelectionTimeoutMS=5000)
        name = f"surirent_direct_attempt_test_{uuid.uuid4().hex}"
        db = client[name]
        try:
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant", "currency": "SRD",
                "amount": 100, "paid_amount": 0, "private_field": "not-in-snapshot",
            })
            intent = direct_rent_attempts.BookingIntent(
                plain_amount_cents=10000, category="huur", invoice_ids=["invoice"],
            )
            attempt_id = await direct_rent_attempts.start(
                db, provider="uni5pay", reference="order", company_id="company", tenant_id="tenant",
                method="uni5pay_link", amount_cents=10000, currency="SRD", created_at="2026-01-01",
                mode="test", booking_intent=intent,
            )
            stored = await db.direct_rent_provider_attempts.find_one({"_id": attempt_id})
            assert stored["booking_intent"]["invoice_snapshot"] == [{
                "id": "invoice", "currency": "SRD", "amount": 100, "paid_amount": 0,
            }]
            await direct_rent_attempts.finish(
                db, attempt_id=attempt_id, company_id="company", tenant_id="tenant",
                transaction_id="tx", updated_at="2026-01-01",
            )
            checked = asyncio.Event()

            async def provider(*args):
                checked.set()
                return {"status": "paid", "amount_cents": 10000, "currency": "SRD", "method": "link", "mode": "test"}

            provider_check = AsyncMock(side_effect=provider)
            monkeypatch.setattr(checkout.uni5pay, "_get_payment", provider_check)
            workers = [asyncio.create_task(direct_rent_attempts.poll(db)) for _ in range(2)]
            try:
                await asyncio.wait_for(checked.wait(), timeout=5)
                for _ in range(100):
                    attempt = await db.direct_rent_provider_attempts.find_one({"_id": attempt_id})
                    if attempt.get("provider_status") == "paid":
                        break
                    await asyncio.sleep(0.01)
                assert attempt.get("provider_status") == "paid"
                assert provider_check.await_count == 1
            finally:
                for worker in workers:
                    worker.cancel()
                await asyncio.gather(*workers, return_exceptions=True)
            attempt = await db.direct_rent_provider_attempts.find_one({"_id": attempt_id})
            await direct_rent_attempts.check_created(db, attempt)
            assert (await db.direct_rent_provider_attempts.find_one({"_id": attempt_id}))["state"] == "paid_unbooked"
            await db.payments.insert_one({
                "company_id": "company", "tenant_id": "tenant", "status": "approved",
                "uni5pay_transaction_id": "tx", "amount": 100, "currency": "SRD",
            })
            attempt = await db.direct_rent_provider_attempts.find_one({"_id": attempt_id})
            await direct_rent_attempts.check_created(db, attempt)
            assert (await db.direct_rent_provider_attempts.find_one({"_id": attempt_id}))["state"] == "completed"
            assert await db.payments.count_documents({}) == 1
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("interruption", ["cancelled", "error"])
def test_invoice_receipts_are_booked_once_and_duplicate_is_held_for_refund(monkeypatch, interruption):
    url = os.environ.get("TEST_MONGO_URL")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, serverSelectionTimeoutMS=5000)
        name = f"surirent_direct_booking_test_{uuid.uuid4().hex}"
        db = client[name]
        try:
            await db.payments.create_index("rent_checkout_id", unique=True, sparse=True)
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.companies.insert_one({"id": "company", "name": "Test"})
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant",
                "currency": "SRD", "amount": 100.0, "paid_amount": 0.0, "status": "open",
                "invoice_number": "F001", "period_month": 1, "period_year": 2026,
            })
            monkeypatch.setattr(_deps, "db", db)
            monkeypatch.setattr(_deps, "enrich_rent_invoices", AsyncMock(side_effect=lambda rows: rows))
            def next_receipt_number(*, session=None):
                assert session is None
                return uuid.uuid4().hex

            context = {
                "db": db, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
                "Optional": Optional, "List": List, "asyncio": asyncio, "payment_audit": payment_audit,
                "_next_receipt_number": AsyncMock(side_effect=next_receipt_number),
                "new_id": lambda: uuid.uuid4().hex, "iso": lambda date: date.isoformat(),
                "now_utc": checkout._now, "_notify_tenant_payment": AsyncMock(),
                "_reconcile_power_after_payment": AsyncMock(), "_sync_plan_installments_with_invoice": AsyncMock(),
            }
            for function in ("_apply_payment_to_invoice", "_allocate_payment_to_invoices",
                             "_create_payment_doc", "_book_rent_checkout"):
                server_function(function, context)
            monkeypatch.setattr(_deps, "book_rent_checkout", context["_book_rent_checkout"])

            async def provider(tx_id, company_id, tenant_id):
                return await db.kiosk_uni5pay_payments.find_one({
                    "id": tx_id, "company_id": company_id, "tenant_id": tenant_id,
                }, {"_id": 0})

            monkeypatch.setattr(checkout.uni5pay, "_get_payment", provider)
            for reference in ("first", "second"):
                attempt_id = f"uni5pay:{reference}"
                if reference == "first":
                    await db.invoices.update_one(
                        {"id": "invoice"}, {"$set": {"rent_checkout_reservation": "other-checkout"}},
                    )
                await db.direct_rent_provider_attempts.insert_one({
                    "_id": attempt_id, "id": attempt_id, "company_id": "company", "tenant_id": "tenant",
                    "provider": "uni5pay", "method": "uni5pay_qr", "transaction_id": reference,
                    "currency": "SRD", "amount_cents": 10000, "state": "created",
                    "booking_intent": {"category": "huur", "plain_amount_cents": 10000,
                                       "invoice_ids": ["invoice"], "plan_items": []},
                })
                await db.kiosk_uni5pay_payments.insert_one({
                    "id": reference, "company_id": "company", "tenant_id": "tenant",
                    "method": "qr", "currency": "SRD", "amount_cents": 10000, "status": "paid",
                    "booked_amount_cents": 0, "direct_rent_attempt_id": attempt_id,
                })
                attempt = await db.direct_rent_provider_attempts.find_one({"_id": attempt_id})
                await direct_rent_attempts.check_created(db, attempt)
                attempt = await db.direct_rent_provider_attempts.find_one({"_id": attempt_id})
                if reference == "first":
                    await direct_rent_attempts.check_created(db, attempt)
                    waiting = await db.direct_rent_provider_attempts.find_one({"_id": attempt_id})
                    assert waiting["state"] == "paid_unbooked"
                    assert "auto_booking_state" not in waiting
                    tx = await db.kiosk_uni5pay_payments.find_one({"id": reference})
                    assert tx["booked_amount_cents"] == 0
                    assert await db.payments.count_documents({}) == 0
                    await db.invoices.update_one(
                        {"id": "invoice"}, {"$unset": {"rent_checkout_reservation": ""}},
                    )
                    attempt = waiting
                await asyncio.gather(*[direct_rent_attempts.check_created(db, copy.deepcopy(attempt)) for _ in range(2)])
                attempt = await db.direct_rent_provider_attempts.find_one({"_id": attempt_id})
                assert attempt["state"] == "completed"
                await direct_rent_attempts.check_created(db, attempt)
            payments = await db.payments.find({}, {"_id": 0}).to_list(None)
            assert len(payments) == 2
            assert {row["uni5pay_transaction_id"] for row in payments} == {"first", "second"}
            first = next(row for row in payments if row["uni5pay_transaction_id"] == "first")
            second = next(row for row in payments if row["uni5pay_transaction_id"] == "second")
            assert first["allocations"][0]["amount"] == 100
            assert second["duplicate_receipt_state"] == "review"
            assert second["duplicate_receipt_amount"] == 100
            assert not second.get("credit_remaining")
            assert (await db.invoices.find_one({"id": "invoice"}))["paid_amount"] == 100

            await db.invoices.insert_one({
                "id": "concurrent-invoice", "company_id": "company", "tenant_id": "tenant",
                "currency": "SRD", "amount": 100.0, "paid_amount": 0.0, "status": "open",
                "invoice_number": "F002", "period_month": 2, "period_year": 2026,
            })
            for reference in ("concurrent-first", "concurrent-second"):
                attempt_id = f"uni5pay:{reference}"
                await db.direct_rent_provider_attempts.insert_one({
                    "_id": attempt_id, "id": attempt_id, "company_id": "company", "tenant_id": "tenant",
                    "provider": "uni5pay", "method": "uni5pay_qr", "transaction_id": reference,
                    "currency": "SRD", "amount_cents": 10000, "state": "paid_unbooked",
                    "booking_intent": {"category": "huur", "plain_amount_cents": 10000,
                                       "invoice_ids": ["concurrent-invoice"], "plan_items": []},
                })
                await db.kiosk_uni5pay_payments.insert_one({
                    "id": reference, "company_id": "company", "tenant_id": "tenant", "method": "qr",
                    "currency": "SRD", "amount_cents": 10000, "status": "paid", "booked_amount_cents": 0,
                    "direct_rent_attempt_id": attempt_id,
                })

            both_claimed = asyncio.Event()
            release_booking = asyncio.Event()
            provider_claims = 0

            class GatedPayments:
                def with_options(self, **kwargs):
                    self.collection = db.kiosk_uni5pay_payments.with_options(**kwargs)
                    return self

                async def update_one(self, query, update):
                    nonlocal provider_claims
                    result = await self.collection.update_one(query, update)
                    if update.get("$set", {}).get("direct_auto_booking_attempt_id") and result.modified_count:
                        provider_claims += 1
                        if provider_claims == 2:
                            both_claimed.set()
                        await asyncio.wait_for(both_claimed.wait(), timeout=10)
                    return result

                async def find_one(self, *args, **kwargs):
                    return await self.collection.find_one(*args, **kwargs)

            class GatedDatabase:
                def __init__(self):
                    self.kiosk_uni5pay_payments = GatedPayments()

                def __getattr__(self, name):
                    return getattr(db, name)

            async def delayed_booking(data):
                await asyncio.wait_for(release_booking.wait(), timeout=10)
                return await context["_book_rent_checkout"](data)

            monkeypatch.setattr(_deps, "book_rent_checkout", delayed_booking)
            gated_db = GatedDatabase()
            attempts = await db.direct_rent_provider_attempts.find({
                "transaction_id": {"$in": ["concurrent-first", "concurrent-second"]},
            }).to_list(None)
            tasks = [asyncio.create_task(direct_rent_attempts.auto_book_invoice_attempt(
                gated_db, attempt, "uni5pay_transaction_id",
            )) for attempt in attempts]
            try:
                done, pending = await asyncio.wait(tasks, timeout=10, return_when=asyncio.FIRST_COMPLETED)
                assert len(done) == 1 and len(pending) == 1
                await next(iter(done))
                waiting = await db.direct_rent_provider_attempts.find_one({"auto_booking_state": "waiting_invoice"})
                assert waiting["state"] == "paid_unbooked"
                release_booking.set()
                await asyncio.gather(*tasks)
                waiting = await db.direct_rent_provider_attempts.find_one({"_id": waiting["_id"]})
                await asyncio.gather(*[
                    direct_rent_attempts.auto_book_invoice_attempt(db, copy.deepcopy(waiting), "uni5pay_transaction_id")
                    for _ in range(2)
                ])
            finally:
                release_booking.set()
                for task in tasks:
                    if not task.done():
                        task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)

            concurrent_payments = await db.payments.find({
                "uni5pay_transaction_id": {"$in": ["concurrent-first", "concurrent-second"]},
            }).to_list(None)
            assert len(concurrent_payments) == 2
            assert sorted(row.get("duplicate_receipt_amount", 0) for row in concurrent_payments) == [0, 100]
            assert (await db.invoices.find_one({"id": "concurrent-invoice"}))["paid_amount"] == 100
            assert await db.direct_rent_provider_attempts.count_documents({
                "transaction_id": {"$in": ["concurrent-first", "concurrent-second"]}, "state": "completed",
            }) == 2

            await db.invoices.insert_one({
                "id": "recovery-invoice", "company_id": "company", "tenant_id": "tenant",
                "currency": "SRD", "amount": 100.0, "paid_amount": 0.0, "status": "open",
                "invoice_number": "F003", "period_month": 3, "period_year": 2026,
            })
            recovery = {
                "_id": "uni5pay:recovery", "id": "uni5pay:recovery", "company_id": "company",
                "tenant_id": "tenant", "provider": "uni5pay", "method": "uni5pay_qr",
                "transaction_id": "recovery", "currency": "SRD", "amount_cents": 10000,
                "state": "paid_unbooked", "booking_intent": {
                    "category": "huur", "plain_amount_cents": 10000,
                    "invoice_ids": ["recovery-invoice"], "plan_items": [],
                },
            }
            await db.direct_rent_provider_attempts.insert_one(recovery)
            await db.kiosk_uni5pay_payments.insert_one({
                "id": "recovery", "company_id": "company", "tenant_id": "tenant", "method": "qr",
                "currency": "SRD", "amount_cents": 10000, "status": "paid", "booked_amount_cents": 0,
                "direct_rent_attempt_id": recovery["_id"],
            })

            class FailingInvoices:
                def with_options(self, **kwargs):
                    self.collection = db.invoices.with_options(**kwargs)
                    return self

                async def update_many(self, *args, **kwargs):
                    raise RuntimeError("simulated interruption before release")

                def __getattr__(self, name):
                    return getattr(db.invoices, name)

            class FailingDatabase:
                def __init__(self):
                    self.invoices = FailingInvoices()

                def __getattr__(self, name):
                    return getattr(db, name)

            with pytest.raises(RuntimeError, match="simulated interruption"):
                await direct_rent_attempts.auto_book_invoice_attempt(
                    FailingDatabase(), recovery, "uni5pay_transaction_id",
                )
            recovery = await db.direct_rent_provider_attempts.find_one({"_id": recovery["_id"]})
            assert recovery["auto_booking_state"] == "finalizing"
            assert await db.payments.count_documents({"uni5pay_transaction_id": "recovery"}) == 1
            assert (await db.invoices.find_one({"id": "recovery-invoice"}))["rent_checkout_reservation"]
            monkeypatch.setattr(checkout.uni5pay, "_get_payment", AsyncMock(side_effect=RuntimeError("offline")))
            await asyncio.gather(*[direct_rent_attempts.check_created(db, copy.deepcopy(recovery)) for _ in range(2)])
            assert (await db.direct_rent_provider_attempts.find_one({"_id": recovery["_id"]}))["state"] == "completed"
            invoice = await db.invoices.find_one({"id": "recovery-invoice"})
            assert invoice["paid_amount"] == 100
            assert "rent_checkout_reservation" not in invoice
            assert await db.payments.count_documents({"uni5pay_transaction_id": "recovery"}) == 1

            await db.invoices.insert_one({
                "id": "old-recovery-invoice", "company_id": "company", "tenant_id": "tenant",
                "currency": "SRD", "amount": 100.0, "paid_amount": 0.0, "status": "open",
                "invoice_number": "F004", "period_month": 4, "period_year": 2026,
            })
            old_attempt = {
                "_id": "uni5pay:old-recovery", "id": "uni5pay:old-recovery", "company_id": "company",
                "tenant_id": "tenant", "provider": "uni5pay", "method": "uni5pay_qr",
                "transaction_id": "old-recovery", "currency": "SRD", "amount_cents": 10000,
                "state": "paid_unbooked", "booking_intent": {
                    "category": "huur", "plain_amount_cents": 10000,
                    "invoice_ids": ["old-recovery-invoice"], "plan_items": [],
                },
            }
            await db.direct_rent_provider_attempts.insert_one(old_attempt)
            await db.kiosk_uni5pay_payments.insert_one({
                "id": "old-recovery", "company_id": "company", "tenant_id": "tenant", "method": "qr",
                "currency": "SRD", "amount_cents": 10000, "status": "paid", "booked_amount_cents": 0,
                "direct_rent_attempt_id": old_attempt["_id"],
            })

            class InterruptedAttempts:
                def with_options(self, **kwargs):
                    self.collection = db.direct_rent_provider_attempts.with_options(**kwargs)
                    return self

                async def update_one(self, query, update):
                    if update.get("$set", {}).get("auto_booking_state") == "finalizing":
                        if interruption == "cancelled":
                            raise asyncio.CancelledError()
                        raise RuntimeError("simulated finalization failure")
                    return await self.collection.update_one(query, update)

                def __getattr__(self, name):
                    return getattr(db.direct_rent_provider_attempts, name)

            class InterruptedDatabase:
                def __init__(self):
                    self.direct_rent_provider_attempts = InterruptedAttempts()

                def __getattr__(self, name):
                    return getattr(db, name)

            if interruption == "cancelled":
                with pytest.raises(asyncio.CancelledError):
                    await direct_rent_attempts.auto_book_invoice_attempt(
                        InterruptedDatabase(), old_attempt, "uni5pay_transaction_id",
                    )
            else:
                await direct_rent_attempts.auto_book_invoice_attempt(
                    InterruptedDatabase(), old_attempt, "uni5pay_transaction_id",
                )
                failed = await db.direct_rent_provider_attempts.find_one({"_id": old_attempt["_id"]})
                assert failed["state"] == "review" and failed["auto_booking_state"] == "review"
            await db.direct_rent_provider_attempts.update_one(
                {"_id": old_attempt["_id"]},
                {"$set": {"state": "review", "review_reason": "automatic_booking_interrupted",
                          "auto_booking_started_at": "2000-01-01T00:00:00+00:00"}},
            )
            old_attempt = await db.direct_rent_provider_attempts.find_one({"_id": old_attempt["_id"]})
            assert old_attempt["auto_booking_state"] == ("processing" if interruption == "cancelled" else "review")
            assert (await db.invoices.find_one({"id": "old-recovery-invoice"}))["rent_checkout_reservation"]
            monkeypatch.setattr(checkout.uni5pay, "_get_payment", provider)
            if interruption == "cancelled":
                await asyncio.gather(*[direct_rent_attempts.check_created(db, copy.deepcopy(old_attempt))
                                       for _ in range(2)])
            else:
                class ScopedAttempts:
                    def find(self, query, *args, **kwargs):
                        return db.direct_rent_provider_attempts.find(
                            {"$and": [query, {"_id": old_attempt["_id"]}]}, *args, **kwargs,
                        )

                    def __getattr__(self, name):
                        return getattr(db.direct_rent_provider_attempts, name)

                class ScopedDatabase:
                    direct_rent_provider_attempts = ScopedAttempts()

                    def __getattr__(self, name):
                        return getattr(db, name)

                worker = asyncio.create_task(direct_rent_attempts.poll(ScopedDatabase()))
                try:
                    for _ in range(100):
                        if (await db.direct_rent_provider_attempts.find_one({"_id": old_attempt["_id"]}))["state"] == "completed":
                            break
                        await asyncio.sleep(0.05)
                    else:
                        pytest.fail("Background worker did not recover the confirmed booking")
                finally:
                    worker.cancel()
                    with pytest.raises(asyncio.CancelledError):
                        await worker
            old_attempt = await db.direct_rent_provider_attempts.find_one({"_id": old_attempt["_id"]})
            assert old_attempt["state"] == "completed" and old_attempt["auto_booking_recovered_at"]
            invoice = await db.invoices.find_one({"id": "old-recovery-invoice"})
            assert invoice["paid_amount"] == 100 and "rent_checkout_reservation" not in invoice
            assert await db.payments.count_documents({"uni5pay_transaction_id": "old-recovery"}) == 1

            await db.invoices.insert_one({
                "id": "cash-recovery-invoice", "company_id": "company", "tenant_id": "tenant",
                "currency": "SRD", "amount": 100.0, "paid_amount": 0.0, "status": "open",
                "invoice_number": "F005", "period_month": 5, "period_year": 2026,
            })
            cash = PaymentIn(tenant_id="tenant", amount=40, method="contant", currency="SRD",
                             invoice_ids=["cash-recovery-invoice"], cash_request_id="cash-recovery-request-0001")
            with pytest.raises(RuntimeError, match="cash worker interrupted"):
                async with checkout.cash_payment_claims(cash, "company") as reservations:
                    await context["_create_payment_doc"](cash, company_id="company", cash_reservations=reservations)
                    raise RuntimeError("cash worker interrupted")
            invoice = await db.invoices.find_one({"id": "cash-recovery-invoice"})
            assert invoice["rent_invoice_change_state"] == "review"
            assert invoice["rent_invoice_change_cash_request_id"] == cash.cash_request_id
            cash_payment = await db.payments.find_one({"cash_request_id": cash.cash_request_id})
            assert cash_payment["status"] == "approved"

            direct = {
                "_id": "uni5pay:cash-recovery", "id": "uni5pay:cash-recovery", "company_id": "company",
                "tenant_id": "tenant", "provider": "uni5pay", "method": "uni5pay_qr",
                "transaction_id": "cash-recovery", "currency": "SRD", "amount_cents": 10000,
                "state": "paid_unbooked", "booking_intent": {
                    "category": "huur", "plain_amount_cents": 10000,
                    "invoice_ids": ["cash-recovery-invoice"], "plan_items": [],
                },
            }
            await db.direct_rent_provider_attempts.insert_one(direct)
            await db.kiosk_uni5pay_payments.insert_one({
                "id": "cash-recovery", "company_id": "company", "tenant_id": "tenant", "method": "qr",
                "currency": "SRD", "amount_cents": 10000, "status": "paid", "booked_amount_cents": 0,
                "direct_rent_attempt_id": direct["_id"],
            })
            await direct_rent_attempts.auto_book_invoice_attempt(db, direct, "uni5pay_transaction_id")
            assert (await db.direct_rent_provider_attempts.find_one({"_id": direct["_id"]}))["state"] == "completed"
            invoice = await db.invoices.find_one({"id": "cash-recovery-invoice"})
            assert invoice["paid_amount"] == 100 and "rent_checkout_reservation" not in invoice
            direct_payment = await db.payments.find_one({"uni5pay_transaction_id": "cash-recovery"})
            assert direct_payment["duplicate_receipt_state"] == "review"
            assert direct_payment["duplicate_receipt_amount"] == 40
            assert await db.payments.count_documents({"cash_request_id": cash.cash_request_id}) == 1
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("competitor", ["tenant", "kiosk"])
def test_stripe_automatic_and_existing_booking_share_one_atomic_claim(monkeypatch, competitor):
    url = os.environ.get("TEST_MONGO_URL")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to a local test database")

    async def scenario():
        client = AsyncIOMotorClient(url, serverSelectionTimeoutMS=5000)
        name = f"surirent_stripe_claim_test_{uuid.uuid4().hex}"
        db = client[name]
        try:
            monkeypatch.setattr(_deps, "db", db)
            await db.invoices.insert_one({
                "id": "invoice-a", "company_id": "company-a", "tenant_id": "tenant-a",
            })
            monkeypatch.setattr(checkout.cards, "_refresh", AsyncMock(side_effect=lambda tx: tx))
            tenant_consume = server_function("_tenant_consume_stripe", {"db": db, "HTTPException": HTTPException})
            booked = []

            async def book(data):
                booked.append(data["id"])

            monkeypatch.setattr(_deps, "book_rent_checkout", AsyncMock(side_effect=book))
            for index in range(10):
                tx_id = f"pi-{index}"
                attempt = _attempt(tx_id, "stripe", "creditcard")
                attempt.update({"state": "paid_unbooked", "booking_intent": {
                    "category": "huur", "plain_amount_cents": 10000,
                    "invoice_ids": ["invoice-a"], "plan_items": [],
                }})
                await db.direct_rent_provider_attempts.insert_one(attempt)
                await db.kiosk_stripe_payments.insert_one({
                    "payment_intent_id": tx_id, "company_id": "company-a", "tenant_id": "tenant-a",
                    "currency": "SRD", "status": "paid", "amount": 100, "method": "card", "consumed": False,
                    "direct_rent_attempt_id": attempt["_id"],
                })
                direct = direct_rent_attempts.auto_book_invoice_attempt(db, attempt, "stripe_payment_intent_id")
                existing = (tenant_consume({"id": "tenant-a", "company_id": "company-a"}, tx_id, 100)
                            if competitor == "tenant"
                            else checkout.cards.consume_kiosk_stripe_payment("company-a", tx_id))
                _, result = await asyncio.gather(direct, existing, return_exceptions=True)
                stored = await db.kiosk_stripe_payments.find_one({"payment_intent_id": tx_id})
                auto_won = stored.get("direct_auto_booking_attempt_id") == attempt["_id"]
                assert (attempt["_id"] in booked) == auto_won
                assert isinstance(result, HTTPException) == auto_won
                if auto_won:
                    assert stored["consumed"] is True and stored["booked_amount"] == 100
                elif competitor == "tenant":
                    assert stored["booked_amount"] == 100 and not stored["consumed"]
                else:
                    assert stored["consumed"] is True and stored.get("booked_amount") is None
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())
