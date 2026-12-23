import ast
import asyncio
import copy
import hashlib
import logging
import math
import re
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from pathlib import Path
from types import SimpleNamespace
from typing import List, Literal, Optional
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import Body, Depends, HTTPException, Query, Response
from pydantic import BaseModel, ValidationError

from routes import _deps

_deps.require_role = lambda role: lambda: None
_deps.get_current_user = lambda: None
_deps.get_kiosk_session = lambda: None
_deps.get_tenant_session = lambda: None

from routes import rent_checkout as checkout
from messente_service import whatsapp_variables
from models import PaymentIn
import payment_audit
import deposit_audit
import pos_payment_dispatch

METHODS = checkout._methods
PROVIDER_TX = checkout._provider_tx
TOKEN = "a" * 32
USER = {"role": "admin", "company_id": "company-a"}
REAL_SLEEP = asyncio.sleep


def matches(row, query):
    for key, value in query.items():
        if "." in key:
            field, nested = key.split(".", 1)
            values = [item.get(nested) for item in row.get(field, []) if isinstance(item, dict)]
            if isinstance(value, dict) and "$ne" in value:
                if any(actual == value["$ne"] for actual in values):
                    return False
            elif not any(actual == value for actual in values):
                return False
        elif key == "$or":
            if not any(matches(row, option) for option in value):
                return False
        elif key == "$expr":
            left, right = value["$gt"]
            left = row.get(left[1:]) if isinstance(left, str) and left.startswith("$") else left
            right = row.get(right[1:]) if isinstance(right, str) and right.startswith("$") else right
            if left is None or right is None or left <= right:
                return False
        elif isinstance(value, dict):
            for op, expected in value.items():
                actual = row.get(key)
                if op == "$exists" and (key in row) != expected:
                    return False
                if op == "$in" and actual not in expected:
                    return False
                if op == "$nin" and actual in expected:
                    return False
                if op == "$ne" and actual == expected:
                    return False
                if op == "$lte" and (actual is None or actual > expected):
                    return False
                if op == "$gte" and (actual is None or actual < expected):
                    return False
                if op == "$gt" and (actual is None or actual <= expected):
                    return False
                if op == "$lt" and (actual is None or actual >= expected):
                    return False
                if op == "$regex" and (not isinstance(actual, str) or re.search(expected, actual) is None):
                    return False
        elif isinstance(row.get(key), list):
            if isinstance(value, list):
                if row[key] != value:
                    return False
            elif value not in row[key]:
                return False
        elif row.get(key) != value:
            return False
    return True


class Cursor:
    def __init__(self, rows):
        self.rows = rows

    def sort(self, fields, direction=None):
        for field, order in reversed(fields if isinstance(fields, list) else [(fields, direction)]):
            self.rows.sort(key=lambda row: row.get(field, 0), reverse=order == -1)
        return self

    def limit(self, count):
        self.rows = self.rows[:count]
        return self

    def skip(self, count):
        self.rows = self.rows[count:]
        return self

    async def to_list(self, length):
        return self.rows[:length]

    def __aiter__(self):
        async def iterate():
            for row in self.rows:
                yield row
        return iterate()


class Collection:
    def __init__(self, rows=()):
        self.rows = copy.deepcopy(list(rows))

    def with_options(self, **kwargs):
        return self

    def find(self, query, *args, session=None):
        if session is not None:
            raise RuntimeError("The test collection does not implement MongoDB sessions")
        rows = [copy.deepcopy(row) for row in self.rows if matches(row, query)]
        return Cursor(rows)

    async def find_one(self, query, *args, **kwargs):
        cursor = self.find(query)
        if kwargs.get("sort"):
            cursor.sort(kwargs["sort"])
        row = next(iter(cursor.rows), None)
        projection = args[0] if args else {}
        included = [key for key, value in projection.items() if value == 1 and key != "_id"]
        if row is not None and included:
            return {key: row[key] for key in included if key in row}
        return row

    async def insert_one(self, row, session=None):
        if session is not None:
            raise RuntimeError("The test collection does not implement MongoDB sessions")
        self.rows.append(copy.deepcopy(row))

    async def insert_many(self, rows):
        self.rows.extend(copy.deepcopy(rows))

    async def delete_many(self, query):
        self.rows[:] = [row for row in self.rows if not matches(row, query)]

    async def delete_one(self, query):
        for index, row in enumerate(self.rows):
            if matches(row, query):
                del self.rows[index]
                return SimpleNamespace(deleted_count=1)
        return SimpleNamespace(deleted_count=0)

    async def count_documents(self, query):
        return sum(matches(row, query) for row in self.rows)

    async def find_one_and_update(self, query, update, **kwargs):
        for row in self.rows:
            if matches(row, query):
                previous = copy.deepcopy(row)
                row.update(update.get("$set", {}))
                for key, value in update.get("$push", {}).items():
                    row.setdefault(key, []).append(copy.deepcopy(value))
                for key, value in update.get("$addToSet", {}).items():
                    if value not in row.setdefault(key, []):
                        row[key].append(copy.deepcopy(value))
                for key in update.get("$unset", {}):
                    row.pop(key, None)
                return previous
        return None

    async def update_one(self, query, update, upsert=False):
        before = copy.deepcopy(self.rows)
        result = await self.find_one_and_update(query, update)
        if result is None and upsert:
            row = copy.deepcopy(query)
            row.update(copy.deepcopy(update.get("$setOnInsert", {})))
            row.update(copy.deepcopy(update.get("$set", {})))
            self.rows.append(row)
        return SimpleNamespace(matched_count=int(result is not None),
                               modified_count=int(result is not None and self.rows != before))

    async def update_many(self, query, update):
        count = 0
        for row in list(self.rows):
            if matches(row, query):
                await self.find_one_and_update({"id": row["id"]}, update)
                count += 1
        return SimpleNamespace(modified_count=count)


@pytest.fixture
def store(monkeypatch):
    invoice = {
        "id": "invoice-a", "company_id": "company-a", "tenant_id": "tenant-a",
        "currency": "SRD", "amount": 100, "paid_amount": 0, "status": "open",
        "invoice_number": "F2026-001", "period_month": 12, "period_year": 2026,
    }
    db = SimpleNamespace(
        invoices=Collection([invoice]), rent_checkouts=Collection(), payments=Collection(), payment_audit=Collection(),
        direct_rent_provider_attempts=Collection(),
        online_rent_review_history=Collection(), cash_rent_review_history=Collection(),
        pos_invoice_preparations=Collection(), pos_terminal_operations=Collection(),
        tenants=Collection([{"id": "tenant-a", "company_id": "company-a", "phone": "+5978123456",
                             "name": "Private tenant", "apartment_id": "apartment-a"}]),
        companies=Collection([{"id": "company-a", "name": "Landlord A"}]),
        apartments=Collection([{"id": "apartment-a", "company_id": "company-a", "number": "A-101"}]),
        kiosk_stripe_payments=Collection(),
    )
    async def enrich(rows):
        return [{**row, "remaining_amount": max(0, row["amount"] - row["paid_amount"])} for row in rows]

    monkeypatch.setattr(_deps, "db", db)
    monkeypatch.setattr(checkout, "transactions_available", AsyncMock(return_value=False))
    monkeypatch.setattr(_deps, "company_id_of", lambda user: user.get("company_id"))
    monkeypatch.setattr(_deps, "new_id", lambda: f"checkout-{len(db.rent_checkouts.rows)}")
    monkeypatch.setattr(_deps, "enrich_rent_invoices", enrich)
    monkeypatch.setattr(_deps, "get_company_section", AsyncMock(return_value={"enabled": True, "budgetsms_sender": "Rental"}))
    monkeypatch.setattr(_deps, "send_company_sms", AsyncMock())
    monkeypatch.setattr(_deps, "book_rent_checkout", AsyncMock(return_value={"id": "payment-a", "receipt_number": "B001"}))
    monkeypatch.setattr(_deps, "book_debt_checkout", AsyncMock(return_value={"id": "payment-debt", "receipt_number": "B002"}))
    monkeypatch.setattr(_deps, "broadcast_company_event", AsyncMock())
    monkeypatch.setattr(checkout, "_origin", lambda: "https://app.example.test")
    monkeypatch.setattr(checkout, "_methods", AsyncMock(return_value=[{"id": "mope", "label": "Mope"}]))
    monkeypatch.setattr(checkout.secrets, "token_urlsafe", lambda size: TOKEN)
    monkeypatch.setattr(checkout.mope, "_create_request", AsyncMock(return_value={"payment_id": "provider-a", "url": "https://pay.example.test"}))
    monkeypatch.setattr(checkout.mope, "consume_mope_payment", AsyncMock())
    monkeypatch.setattr(checkout.uni5pay, "consume_uni5pay_payment", AsyncMock())
    monkeypatch.setattr(checkout, "_provider_tx", AsyncMock(return_value={"status": "pending", "amount_cents": 10000, "currency": "SRD"}))
    return db


async def send():
    return await checkout.send_checkout(checkout.CheckoutIn(invoice_ids=["invoice-a"]), USER)


def test_checkout_sms_requires_budgetsms_sender_for_legacy_configuration(store, monkeypatch):
    monkeypatch.setattr(_deps, "get_company_section", AsyncMock(return_value={
        "enabled": True, "sms_provider": "gatewayapi", "gatewayapi_sender": "SuriRent",
    }))
    with pytest.raises(HTTPException, match="SMS-verzending"):
        asyncio.run(send())
    _deps.send_company_sms.assert_not_awaited()


def test_checkout_sms_accepts_budgetsms_sender_without_messente_sender(store, monkeypatch):
    monkeypatch.setattr(_deps, "get_company_section", AsyncMock(return_value={
        "enabled": True, "sms_provider": "budgetsms", "budgetsms_sender": "SuriRent",
    }))
    asyncio.run(send())
    assert _deps.send_company_sms.await_args.args[1]["sms_provider"] == "budgetsms"


def test_checkout_sms_uses_company_template_and_keeps_payment_link(store):
    _deps.get_company_section.return_value = {
        "enabled": True, "budgetsms_sender": "Rental",
        "sms_templates": {"checkout": "{extra}Te betalen {bedrag}: {link}"},
    }
    asyncio.run(send())
    message = _deps.send_company_sms.await_args.args[3]
    assert message.startswith("Beste Private tenant, Te betalen SRD 100.00: https://")
    assert "/huur/" in message


def test_checkout_validates_greeting_before_creating_link(store):
    store.tenants.rows[0]["name"] = "A" * 100
    with pytest.raises(HTTPException, match="te lang"):
        asyncio.run(send())
    assert store.rent_checkouts.rows == []
    _deps.send_company_sms.assert_not_awaited()


async def start(method="mope"):
    return await checkout.start_payment(TOKEN, checkout.StartIn(method=method), Response())


def test_cash_selected_invoices_are_locked_until_booking_finishes(store):
    async def scenario():
        body = PaymentIn(tenant_id="tenant-a", amount=40, method="contant", currency="SRD",
                         invoice_ids=["invoice-a"])
        async with checkout.cash_payment_claims(body, "company-a") as reservations:
            claim = reservations["invoice-a"]
            invoice = store.invoices.rows[0]
            assert invoice["rent_checkout_reservation"] == claim
            assert invoice["rent_invoice_change_state"] == "reserved"
        assert "rent_checkout_reservation" not in store.invoices.rows[0]
        assert "rent_invoice_change_state" not in store.invoices.rows[0]
    asyncio.run(scenario())


def test_unselected_cash_claim_is_released_or_retained_for_review(store):
    async def scenario():
        body = PaymentIn(tenant_id="tenant-a", amount=40, method="contant", currency="SRD")
        tenant = store.tenants.rows[0]
        async with checkout.cash_payment_claims(body, "company-a"):
            assert tenant["cash_rent_claim_state"] == "processing"
        assert "cash_rent_claim_id" not in tenant

        with pytest.raises(RuntimeError, match="booking uncertain"):
            async with checkout.cash_payment_claims(body, "company-a"):
                raise RuntimeError("booking uncertain")
        assert tenant["cash_rent_claim_state"] == "review"
        previous_id = tenant["cash_rent_claim_id"]
        async with checkout.cash_payment_claims(body, "company-a"):
            assert tenant["cash_rent_claim_id"] != previous_id
        assert store.cash_rent_review_history.rows[0]["claim_id"] == previous_id
    asyncio.run(scenario())


@pytest.mark.parametrize("existing", ["cash", "online"])
def test_cash_and_online_starts_can_overlap(store, existing):
    async def scenario():
        body = PaymentIn(tenant_id="tenant-a", amount=40, method="contant", currency="SRD",
                         acknowledge_online_payment_risk=True)
        link = {"tenant_id": "tenant-a", "company_id": "company-a"}
        tenant = store.tenants.rows[0]
        if existing == "cash":
            async with checkout.cash_payment_claims(body, "company-a"):
                original = tenant["cash_rent_claim_id"]
                async with checkout._online_rent_start_claim(link):
                    assert tenant["online_rent_claim_state"] == "processing"
                    assert tenant["cash_rent_claim_id"] == original
                assert "online_rent_claim_id" not in tenant
        else:
            async with checkout._online_rent_start_claim(link):
                original = tenant["online_rent_claim_id"]
                async with checkout.cash_payment_claims(body, "company-a"):
                    assert tenant["cash_rent_claim_state"] == "processing"
                    assert tenant["online_rent_claim_id"] == original
                assert "cash_rent_claim_id" not in tenant
        assert "cash_rent_claim_id" not in tenant and "online_rent_claim_id" not in tenant
    asyncio.run(scenario())


@pytest.mark.parametrize("method", ["contant", "bank", "pin"])
@pytest.mark.parametrize("old_online", [False, True])
def test_online_checkout_starts_without_erasing_offline_review(store, method, old_online):
    async def scenario():
        tenant = store.tenants.rows[0]
        tenant.update({
            "cash_rent_claim_id": "cash-rent:older",
            "cash_rent_claim_state": "review",
            "cash_rent_claim_method": method,
            "cash_rent_claim_started_at": "2026-01-01T00:00:00+00:00",
        })
        if old_online:
            tenant.update({"online_rent_claim_id": "online-rent:older",
                           "online_rent_claim_state": "review", "online_rent_claim_provider": "uni5pay"})
        await send()
        result = await start()
        assert result["status"] == "pending"
        assert tenant["cash_rent_claim_id"] == "cash-rent:older"
        assert tenant["cash_rent_claim_state"] == "review"
        assert tenant["cash_rent_claim_method"] == method
        assert tenant["cash_rent_claim_started_at"] == "2026-01-01T00:00:00+00:00"
        assert "online_rent_claim_id" not in tenant
        if old_online:
            assert store.online_rent_review_history.rows[0]["_id"]["claim_id"] == "online-rent:older"

    asyncio.run(scenario())


def test_uncertain_online_start_keeps_existing_offline_review(store):
    async def scenario():
        tenant = store.tenants.rows[0]
        tenant.update({
            "cash_rent_claim_id": "cash-rent:older",
            "cash_rent_claim_state": "review",
            "cash_rent_claim_method": "contant",
        })
        checkout.mope._create_request.side_effect = TimeoutError("provider response missing")
        await send()
        with pytest.raises(HTTPException) as error:
            await start()
        assert error.value.status_code == 502
        assert tenant["cash_rent_claim_id"] == "cash-rent:older"
        assert tenant["cash_rent_claim_state"] == "review"
        assert tenant["online_rent_claim_state"] == "review"
        assert store.rent_checkouts.rows[0]["status"] == "review"

    asyncio.run(scenario())


@pytest.mark.parametrize("existing", ["cash", "online"])
def test_other_payment_claim_blocks_when_its_value_is_missing_or_uncertain(store, existing):
    async def scenario():
        tenant = store.tenants.rows[0]
        field = f"{existing}_rent_claim_id"
        tenant[field] = None
        tenant[f"{existing}_rent_claim_state"] = "review"
        with pytest.raises(HTTPException) as error:
            if existing == "cash":
                async with checkout._online_rent_start_claim({"tenant_id": "tenant-a", "company_id": "company-a"}):
                    pytest.fail("An uncertain cash claim must block online starts")
            else:
                body = PaymentIn(tenant_id="tenant-a", amount=40, method="contant", currency="SRD",
                                 acknowledge_online_payment_risk=True)
                async with checkout.cash_payment_claims(body, "company-a"):
                    pytest.fail("An uncertain online claim must block cash")
        assert error.value.status_code == 409
        assert field in tenant and tenant[field] is None
        assert tenant[f"{existing}_rent_claim_state"] == "review"
    asyncio.run(scenario())


def test_online_checkout_tracks_pos_conflicts_only_for_selected_invoice(store):
    from routes.online_rent_guard import _online_rent_start_claim

    store.invoices.rows.append({
        "id": "invoice-b", "company_id": "company-a", "tenant_id": "tenant-a",
        "currency": "SRD", "amount": 100, "paid_amount": 0, "status": "open",
        "rent_checkout_reservation": "pos-coordinated:active",
    })
    store.pos_terminal_operations.rows.append({
        "_id": "pos-operation-b", "company_id": "company-a", "tenant_id": "tenant-a",
        "obligation_kind": "invoice", "obligation_id": "invoice-b",
        "state": "coordinated_not_dispatchable",
    })

    async def scenario():
        await send()
        result = await checkout.start_payment(
            TOKEN, checkout.StartIn(method="mope", invoice_ids=["invoice-a"]), Response(),
        )
        assert result["status"] == "pending"
        async with _online_rent_start_claim(
            {"company_id": "company-a", "tenant_id": "tenant-a"}, invoice_ids=["invoice-a"],
        ) as claim:
            assert claim["pos_invoice_ids"] == []
        async with _online_rent_start_claim(
            {"company_id": "company-a", "tenant_id": "tenant-a"}, invoice_ids=["invoice-b"],
        ) as claim:
            assert claim["pos_invoice_ids"] == ["invoice-b"]

    asyncio.run(scenario())


def test_online_checkout_starts_with_pos_reservation_and_records_late_receipt_for_review(store, monkeypatch):
    store.invoices.rows[0]["rent_checkout_reservation"] = "pos-coordinated:active"
    store.pos_terminal_operations.rows.append({
        "_id": "pos-operation-a", "company_id": "company-a", "tenant_id": "tenant-a",
        "obligation_kind": "invoice", "obligation_id": "invoice-a",
        "state": "coordinated_not_dispatchable",
    })

    async def scenario():
        await send()
        result = await start()
        assert result["status"] == "pending"
        link = store.rent_checkouts.rows[0]
        assert link["pos_invoice_ids"] == ["invoice-a"]
        assert store.invoices.rows[0]["rent_checkout_reservation"] == "pos-coordinated:active"

        context = {
            "Optional": Optional, "List": List, "PaymentIn": PaymentIn, "db": store,
            "HTTPException": HTTPException, "payment_audit": payment_audit, "asyncio": asyncio,
            "_next_receipt_number": AsyncMock(return_value="B001"), "new_id": lambda: "payment-pos-review",
            "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
            "_notify_tenant_payment": AsyncMock(), "_reconcile_power_after_payment": AsyncMock(),
            "_sync_plan_installments_with_invoice": AsyncMock(),
        }
        for name in ("_apply_payment_to_invoice", "_allocate_payment_to_invoices",
                     "_create_payment_doc", "_book_rent_checkout"):
            server_function(name, context)
        monkeypatch.setattr(_deps, "book_rent_checkout", AsyncMock(side_effect=context["_book_rent_checkout"]))
        checkout._provider_tx.return_value = {"status": "paid", "amount_cents": 10000, "currency": "SRD"}
        paid = await checkout._sync(copy.deepcopy(link), force=True)
        assert paid["status"] == "paid"
        payment = store.payments.rows[0]
        assert payment["status"] == "allocation_review"
        assert payment["allocation_review_reason"] == "rent_invoice_reserved_by_other_payment"
        assert not payment.get("allocations")
        assert store.invoices.rows[0]["paid_amount"] == 0
        assert store.invoices.rows[0]["rent_checkout_reservation"] == "pos-coordinated:active"

    asyncio.run(scenario())


def test_unselected_cash_releases_tenant_claim_if_pos_already_reserved(store):
    async def scenario():
        store.invoices.rows[0]["rent_checkout_reservation"] = "pos-preparation:123"
        body = PaymentIn(tenant_id="tenant-a", amount=40, method="contant", currency="SRD",
                         acknowledge_online_payment_risk=True)
        with pytest.raises(HTTPException) as error:
            async with checkout.cash_payment_claims(body, "company-a"):
                pytest.fail("Cash must not override a POS reservation")
        assert error.value.status_code == 409
        assert "cash_rent_claim_id" not in store.tenants.rows[0]
    asyncio.run(scenario())


def test_cash_selected_invoice_remains_reserved_for_review_on_uncertain_booking(store):
    async def scenario():
        body = PaymentIn(tenant_id="tenant-a", amount=40, method="contant", currency="SRD",
                         invoice_ids=["invoice-a"])
        with pytest.raises(RuntimeError, match="booking uncertain"):
            async with checkout.cash_payment_claims(body, "company-a"):
                raise RuntimeError("booking uncertain")
        invoice = store.invoices.rows[0]
        assert invoice["rent_checkout_reservation"].startswith("invoice-change:cash:")
        assert invoice["rent_invoice_change_state"] == "review"
        with pytest.raises(HTTPException):
            async with checkout.cash_payment_claims(body, "company-a"):
                pytest.fail("A reservation requiring review must not be overridden")
    asyncio.run(scenario())


@pytest.mark.parametrize("damage", ["none", "incomplete", "unapproved", "foreign", "no_request", "invalid_credit"])
def test_cash_review_lock_is_released_only_for_confirmed_complete_receipt(store, damage):
    async def scenario():
        old = PaymentIn(tenant_id="tenant-a", amount=40, method="contant", currency="SRD",
                        invoice_ids=["invoice-a"], cash_request_id="old-cash-request-0001")
        with pytest.raises(RuntimeError, match="booking interrupted"):
            async with checkout.cash_payment_claims(old, "company-a"):
                store.payments.rows.append({
                    "id": "receipt-old", "receipt_number": "R001", "company_id": "company-a",
                    "tenant_id": "other" if damage == "foreign" else "tenant-a",
                    "cash_request_id": old.cash_request_id, "status": "allocation_review" if damage == "unapproved" else "approved",
                    "amount": 40, "currency": "SRD", "method": "contant", "category": "huur",
                    "invoice_ids": ["invoice-a"],
                    "allocations": [{"invoice_id": "invoice-a", "amount": 20 if damage == "incomplete" else 40}],
                    **({"credit_remaining": []} if damage == "invalid_credit" else {}),
                })
                raise RuntimeError("booking interrupted")
        invoice = store.invoices.rows[0]
        old_lock = invoice["rent_checkout_reservation"]
        if damage == "no_request":
            del invoice["rent_invoice_change_cash_request_id"]
        new = PaymentIn(tenant_id="tenant-a", amount=20, method="contant", currency="SRD",
                        invoice_ids=["invoice-a"], cash_request_id="new-cash-request-0002")
        if damage == "none":
            async with checkout.cash_payment_claims(new, "company-a") as reservations:
                assert reservations["invoice-a"] != old_lock
                assert store.payments.rows[0]["id"] == "receipt-old"
            assert "rent_checkout_reservation" not in invoice
            assert "rent_invoice_change_cash_request_id" not in invoice
        else:
            with pytest.raises(HTTPException):
                async with checkout.cash_payment_claims(new, "company-a"):
                    pytest.fail("An unconfirmed receipt must keep its reservation")
            assert invoice["rent_checkout_reservation"] == old_lock
            assert invoice["rent_invoice_change_state"] == "review"

    asyncio.run(scenario())


@pytest.mark.parametrize("age,expected", [("2000-01-01T00:00:00+00:00", True), ("9999-01-01T00:00:00+00:00", False)])
def test_stale_cash_reservation_requires_a_confirmed_receipt(store, age, expected):
    async def scenario():
        invoice = store.invoices.rows[0]
        invoice.update({
            "rent_checkout_reservation": "invoice-change:cash:old", "rent_invoice_change_state": "reserved",
            "rent_invoice_change_started_at": age, "rent_invoice_change_cash_request_id": "old-cash-request-0001",
            "rent_invoice_change_amount_cents": 4000, "rent_invoice_change_currency": "SRD",
            "rent_invoice_change_category": "huur",
        })
        store.payments.rows.append({
            "id": "receipt-old", "receipt_number": "R001", "company_id": "company-a", "tenant_id": "tenant-a",
            "cash_request_id": "old-cash-request-0001", "status": "approved",
            "amount": 40, "currency": "SRD", "method": "contant", "category": "huur",
            "invoice_ids": ["invoice-a"], "allocations": [{"invoice_id": "invoice-a", "amount": 40}],
        })
        await checkout.recover_cash_invoice_reservations("company-a", "tenant-a", ["invoice-a"])
        assert ("rent_checkout_reservation" not in invoice) is expected
    asyncio.run(scenario())


def test_online_link_starts_after_confirmed_cash_reservation_is_recovered(store):
    async def scenario():
        await send()
        body = PaymentIn(tenant_id="tenant-a", amount=40, method="contant", currency="SRD",
                         invoice_ids=["invoice-a"], cash_request_id="cash-before-online-0001")
        with pytest.raises(RuntimeError, match="booking interrupted"):
            async with checkout.cash_payment_claims(body, "company-a"):
                store.invoices.rows[0]["paid_amount"] = 40
                store.payments.rows.append({
                    "id": "cash-receipt", "receipt_number": "R001", "company_id": "company-a",
                    "tenant_id": "tenant-a", "cash_request_id": body.cash_request_id, "status": "approved",
                    "amount": 40, "currency": "SRD", "method": "contant", "category": "huur",
                    "invoice_ids": ["invoice-a"], "allocations": [{"invoice_id": "invoice-a", "amount": 40}],
                })
                raise RuntimeError("booking interrupted")
        result = await start("mope")
        assert result["status"] == "pending" and result["amount"] == 60
        assert store.payments.rows[0]["id"] == "cash-receipt"
        assert store.tenants.rows[0]["cash_rent_claim_state"] == "review"
        assert store.invoices.rows[0]["rent_checkout_reservation"] == store.rent_checkouts.rows[0]["attempt_id"]

    asyncio.run(scenario())


def test_selected_cash_serializes_per_tenant_and_retains_uncertain_claim(store):
    async def scenario():
        store.invoices.rows.append({
            "id": "invoice-b", "company_id": "company-a", "tenant_id": "tenant-a", "status": "open",
        })
        first = PaymentIn(tenant_id="tenant-a", amount=40, method="contant", currency="SRD",
                          invoice_ids=["invoice-a"])
        second = PaymentIn(tenant_id="tenant-a", amount=40, method="contant", currency="SRD",
                           invoice_ids=["invoice-b"])
        async with checkout.cash_payment_claims(first, "company-a"):
            with pytest.raises(HTTPException) as error:
                async with checkout.cash_payment_claims(second, "company-a"):
                    pytest.fail("A second cash payment for the tenant must wait")
            assert error.value.status_code == 409
            assert "rent_checkout_reservation" not in store.invoices.rows[1]
        async with checkout.cash_payment_claims(second, "company-a"):
            assert store.tenants.rows[0]["cash_rent_claim_state"] == "processing"
        with pytest.raises(RuntimeError, match="booking uncertain"):
            async with checkout.cash_payment_claims(first, "company-a"):
                raise RuntimeError("booking uncertain")
        assert store.tenants.rows[0]["cash_rent_claim_state"] == "review"
        old_claim = store.tenants.rows[0]["cash_rent_claim_id"]
        async with checkout.cash_payment_claims(second, "company-a"):
            assert store.tenants.rows[0]["cash_rent_claim_id"] != old_claim
        assert store.cash_rent_review_history.rows[0]["claim_id"] == old_claim
        assert "rent_checkout_reservation" not in store.invoices.rows[1]
    asyncio.run(scenario())


def test_cash_selected_invoice_claims_restore_earlier_locks_on_conflict(store):
    async def scenario():
        store.invoices.rows.append({
            "id": "invoice-b", "company_id": "company-a", "tenant_id": "tenant-a",
            "status": "open", "rent_checkout_reservation": "other-payment",
        })
        body = PaymentIn(tenant_id="tenant-a", amount=40, method="contant", currency="SRD",
                         invoice_ids=["invoice-a", "invoice-b"])
        with pytest.raises(HTTPException):
            async with checkout._cash_selected_invoice_claims(body, "company-a", {}):
                pytest.fail("Another payment must block the selected invoice")
        assert "rent_checkout_reservation" not in store.invoices.rows[0]
        assert store.invoices.rows[1]["rent_checkout_reservation"] == "other-payment"
    asyncio.run(scenario())


def test_cash_rejects_missing_or_foreign_selected_invoices(store):
    async def scenario():
        store.invoices.rows.append({
            "id": "foreign", "company_id": "other", "tenant_id": "tenant-a", "status": "open",
        })
        for invoice_id in ("missing", "foreign"):
            body = PaymentIn(tenant_id="tenant-a", amount=40, method="contant", currency="SRD",
                             invoice_ids=["invoice-a", invoice_id])
            with pytest.raises(HTTPException) as error:
                async with checkout.cash_payment_claims(body, "company-a"):
                    pytest.fail("A missing or foreign invoice must not be booked")
            assert error.value.status_code == 409
            assert "rent_checkout_reservation" not in store.invoices.rows[0]
    asyncio.run(scenario())


def test_cash_checkout_claim_serializes_online_booking_without_warning(store):
    async def scenario():
        await send()
        await start()
        link = copy.deepcopy(store.rent_checkouts.rows[0])
        body = PaymentIn(tenant_id="tenant-a", amount=40, method="contant", currency="SRD",
                         invoice_ids=["invoice-a"], cash_request_id="cash-request-0001")
        async with checkout.cash_payment_claims(body, "company-a") as reservations:
            assert reservations == {"invoice-a": link["attempt_id"]}
            assert store.rent_checkouts.rows[0]["status"] == "cash_processing"
            assert (await checkout._sync(link, force=True))["status"] == "cash_processing"
            _deps.book_rent_checkout.assert_not_awaited()
        assert store.rent_checkouts.rows[0]["status"] == "pending"
        assert store.invoices.rows[0]["rent_checkout_reservation"] == link["attempt_id"]
    asyncio.run(scenario())


def test_kiosk_cash_preflight_accepts_pending_online_payment_without_warning(store):
    async def scenario():
        await send()
        await start()
        body = PaymentIn(tenant_id="tenant-a", amount=40, method="contant", currency="SRD",
                         invoice_ids=["invoice-a"], cash_request_id="cash-request-0001")
        risk = server_function("kiosk_cash_payment_risk", {
            "PaymentIn": PaymentIn, "Depends": Depends, "get_kiosk_session": lambda: None,
            "_rent_checkout_routes": checkout,
        })
        result = await risk(body, {"company_id": "company-a"})
        assert result == {"acknowledged": False}
        assert store.rent_checkouts.rows[0]["status"] == "pending"

    asyncio.run(scenario())


@pytest.mark.parametrize("attempt_field", [False, True])
def test_legacy_cash_checkout_retains_reservation_without_warning(store, attempt_field):
    async def scenario():
        await send()
        await start()
        link = store.rent_checkouts.rows[0]
        store.invoices.rows[0]["rent_checkout_reservation"] = link["id"]
        if attempt_field:
            link["attempt_id"] = None
        else:
            del link["attempt_id"]
        body = PaymentIn(tenant_id="tenant-a", amount=40, method="contant", currency="SRD",
                         invoice_ids=["invoice-a"], cash_request_id="cash-request-legacy")
        async with checkout.cash_payment_claims(body, "company-a") as reservations:
            assert reservations == {"invoice-a": link["id"]}
            assert link["status"] == "cash_processing"
        assert link["status"] == "pending"
        assert store.invoices.rows[0]["rent_checkout_reservation"] == link["id"]
    asyncio.run(scenario())


def test_cash_checkout_does_not_match_stale_link_id_after_new_attempt(store):
    async def scenario():
        await send()
        await start()
        link = store.rent_checkouts.rows[0]
        store.invoices.rows[0]["rent_checkout_reservation"] = link["id"]
        body = PaymentIn(tenant_id="tenant-a", amount=40, method="contant", currency="SRD",
                         invoice_ids=["invoice-a"], cash_request_id="cash-request-stale",
                         acknowledge_online_payment_risk=True)
        with pytest.raises(HTTPException, match="vereist controle"):
            async with checkout.cash_payment_claims(body, "company-a"):
                pytest.fail("Stale reservation must not match a newer attempt")
        assert link["status"] == "pending"
    asyncio.run(scenario())


def test_cash_checkout_multiple_invoices_and_booking_failure_need_review(store):
    async def scenario():
        await send()
        await start()
        link = store.rent_checkouts.rows[0]
        store.invoices.rows.append({
            "id": "invoice-b", "company_id": "company-a", "tenant_id": "tenant-a",
            "status": "open", "rent_checkout_reservation": link["attempt_id"],
        })
        body = PaymentIn(tenant_id="tenant-a", amount=40, method="contant", currency="SRD",
                         invoice_ids=["invoice-a", "invoice-b"], acknowledge_online_payment_risk=True,
                         cash_request_id="cash-request-0001")
        with pytest.raises(RuntimeError):
            async with checkout.cash_payment_claims(body, "company-a") as reservations:
                assert reservations == {"invoice-a": link["attempt_id"], "invoice-b": link["attempt_id"]}
                raise RuntimeError("booking failed")
        assert store.rent_checkouts.rows[0]["status"] == "review"
        assert store.rent_checkouts.rows[0]["review_reason"] == "cash_payment_unconfirmed"
        assert all(row.get("rent_checkout_reservation") == link["attempt_id"] for row in store.invoices.rows)
    asyncio.run(scenario())


def test_cash_checkout_releases_earlier_claim_when_another_is_processing(store):
    async def scenario():
        await send()
        await start()
        first = store.rent_checkouts.rows[0]
        store.invoices.rows.append({
            "id": "invoice-b", "company_id": "company-a", "tenant_id": "tenant-a",
            "status": "open", "rent_checkout_reservation": "attempt-b",
        })
        store.rent_checkouts.rows.append({
            "id": "checkout-b", "company_id": "company-a", "tenant_id": "tenant-a",
            "status": "processing", "attempt_id": "attempt-b",
        })
        body = PaymentIn(tenant_id="tenant-a", amount=40, method="contant", currency="SRD",
                         invoice_ids=["invoice-a", "invoice-b"], acknowledge_online_payment_risk=True,
                         cash_request_id="cash-request-0001")
        with pytest.raises(HTTPException, match="proces|verwerkt|controle"):
            async with checkout.cash_payment_claims(body, "company-a"):
                pytest.fail("Conflicting online processing must block cash")
        assert first["status"] == "pending"
        assert store.rent_checkouts.rows[1]["status"] == "processing"
    asyncio.run(scenario())


@pytest.mark.parametrize("select_invoice", [False, True])
def test_cash_checkout_blocks_incomplete_installment_reservation(store, select_invoice):
    async def scenario():
        await send()
        await start()
        link = store.rent_checkouts.rows[0]
        link["kind"] = "termijnen"
        body = PaymentIn(tenant_id="tenant-a", amount=40, method="contant", currency="SRD",
                         invoice_ids=["invoice-a"] if select_invoice else None, cash_request_id="cash-request-0001")
        message = "geen gekoppelde facturen" if select_invoice else "blijft contant geblokkeerd"
        with pytest.raises(HTTPException, match=message) as error:
            async with checkout.cash_payment_claims(body, "company-a"):
                pytest.fail("Incomplete installment checkouts must remain blocked")
        assert error.value.status_code == 409
        assert link["status"] == "pending"
        assert store.invoices.rows[0]["rent_checkout_reservation"] == link["attempt_id"]
        assert not store.payments.rows
    asyncio.run(scenario())


def test_cash_claim_beats_inflight_provider_check(store, monkeypatch):
    async def scenario():
        await send()
        await start()
        link = copy.deepcopy(store.rent_checkouts.rows[0])
        started, release = asyncio.Event(), asyncio.Event()
        async def provider(_link):
            started.set()
            await release.wait()
            return {"status": "paid", "amount_cents": 10000, "currency": "SRD"}
        monkeypatch.setattr(checkout, "_provider_tx", provider)
        body = PaymentIn(tenant_id="tenant-a", amount=40, method="contant", currency="SRD",
                         invoice_ids=["invoice-a"], acknowledge_online_payment_risk=True,
                         cash_request_id="cash-request-0001")
        sync = asyncio.create_task(checkout._sync(link, force=True))
        await started.wait()
        async with checkout.cash_payment_claims(body, "company-a"):
            release.set()
            assert (await sync)["status"] == "cash_processing"
            _deps.book_rent_checkout.assert_not_awaited()
        assert store.rent_checkouts.rows[0]["status"] == "pending"
    asyncio.run(scenario())


@pytest.mark.parametrize("pause_at", ["booking", "release"])
@pytest.mark.parametrize("method", ["mope", "uni5pay_link", "creditcard", "ideal"])
def test_slow_online_booking_finishes_after_background_marks_review(store, monkeypatch, pause_at, method):
    async def scenario():
        await send()
        await start()
        link = store.rent_checkouts.rows[0]
        link["method"] = method
        if method in {"creditcard", "ideal"}:
            store.kiosk_stripe_payments.rows.append({
                "payment_intent_id": link["provider_id"], "company_id": "company-a",
                "tenant_id": "tenant-a", "consumed": False,
            })
        checkout._provider_tx.return_value = {
            "status": "paid", "amount_cents": 10000, "amount": 100,
            "original_amount": 100, "currency": "SRD",
        }
        entered, resume = asyncio.Event(), asyncio.Event()
        original_release = checkout._release_invoices

        async def booking(_link):
            if pause_at == "booking":
                entered.set()
                await resume.wait()
            return {"id": "payment-a", "receipt_number": "B001"}

        async def release(link_to_release):
            if pause_at == "release":
                entered.set()
                await resume.wait()
            await original_release(link_to_release)

        monkeypatch.setattr(_deps, "book_rent_checkout", AsyncMock(side_effect=booking))
        monkeypatch.setattr(checkout, "_release_invoices", release)
        monkeypatch.setattr(checkout, "_check_review_providers", AsyncMock())
        sync = asyncio.create_task(checkout._sync(copy.deepcopy(link), force=True))
        await entered.wait()
        link["attempted_at"] = checkout._now() - timedelta(minutes=11)
        with monkeypatch.context() as poll_patch:
            poll_patch.setattr(checkout.asyncio, "sleep", AsyncMock(side_effect=asyncio.CancelledError))
            with pytest.raises(asyncio.CancelledError):
                await checkout.poll_pending()
        assert link["status"] == "review"
        assert link["review_reason"] == "online_booking_processing"
        resume.set()
        assert (await sync)["status"] == "paid"
        assert link["status"] == "paid"
        assert link["payment_id"] == "payment-a"
        assert "online_booking_run_id" not in link
        assert "review_reason" not in link
        assert "rent_checkout_reservation" not in store.invoices.rows[0]
        _deps.book_rent_checkout.assert_awaited_once()

    asyncio.run(scenario())


@pytest.mark.parametrize("change", ["reason", "run", "failure", "invoices", "provider"])
def test_slow_online_booking_does_not_override_other_review_or_release_on_failure(store, monkeypatch, change):
    async def scenario():
        await send()
        await start()
        link = store.rent_checkouts.rows[0]
        checkout._provider_tx.return_value = {"status": "paid", "amount_cents": 10000, "currency": "SRD"}
        entered, resume = asyncio.Event(), asyncio.Event()

        async def booking(_link):
            entered.set()
            await resume.wait()
            if change == "failure":
                raise RuntimeError("booking failed")
            return {"id": "payment-a", "receipt_number": "B001"}

        monkeypatch.setattr(_deps, "book_rent_checkout", AsyncMock(side_effect=booking))
        release = AsyncMock()
        monkeypatch.setattr(checkout, "_release_invoices", release)
        sync = asyncio.create_task(checkout._sync(copy.deepcopy(link), force=True))
        await entered.wait()
        link["status"] = "review"
        if change == "reason":
            link["review_reason"] = "another_review_reason"
        elif change == "run":
            link["online_booking_run_id"] = "another-run"
        elif change == "invoices":
            link["selected_invoice_ids"] = ["other-invoice"]
        elif change == "provider":
            link["provider_id"] = "other-provider"
        resume.set()
        with pytest.raises(HTTPException, match="vereist controle"):
            await sync
        assert link["status"] == "review"
        if change == "reason":
            assert link["review_reason"] == "another_review_reason"
        elif change == "run":
            assert link["online_booking_run_id"] == "another-run"
        elif change == "failure":
            assert link["review_reason"] == "online_booking_unconfirmed"
            assert "online_booking_run_id" not in link
        else:
            assert link["review_reason"] == "online_booking_processing"
        release.assert_not_awaited()
        assert store.invoices.rows[0].get("rent_checkout_reservation")
        _deps.book_rent_checkout.assert_awaited_once()

    asyncio.run(scenario())


def test_cash_checkout_attempts_stripe_cancellation_with_active_company(store, monkeypatch):
    async def scenario():
        await send()
        await start()
        store.rent_checkouts.rows[0]["method"] = "creditcard"
        cancel = AsyncMock()
        monkeypatch.setattr(checkout, "admin_cancel_checkout", cancel)
        body = PaymentIn(tenant_id="tenant-a", amount=40, method="contant", currency="SRD",
                         invoice_ids=["invoice-a"], acknowledge_online_payment_risk=True,
                         cash_request_id="cash-request-0001")
        async with checkout.cash_payment_claims(body, "company-a", "employee-a"):
            store.payments.rows.append({
                "id": "cash-payment", "company_id": "company-a", "cash_request_id": body.cash_request_id,
                "tenant_id": "tenant-a", "status": "approved",
                "allocations": [{"invoice_id": "invoice-a", "amount": 40}],
            })
        await asyncio.sleep(0)
        cancel.assert_awaited_once()
        args = cancel.await_args.args
        assert args[0] == store.rent_checkouts.rows[0]["id"]
        assert args[1]["active_company_id"] == "company-a"
        assert args[1]["id"] == "employee-a"
    asyncio.run(scenario())


def test_cash_checkout_does_not_cancel_unrelated_stripe_checkout(store, monkeypatch):
    async def scenario():
        await send()
        await start()
        store.rent_checkouts.rows[0]["method"] = "creditcard"
        cancel = AsyncMock()
        monkeypatch.setattr(checkout, "admin_cancel_checkout", cancel)
        body = PaymentIn(tenant_id="tenant-a", amount=40, method="contant", currency="SRD",
                         acknowledge_online_payment_risk=True, cash_request_id="cash-request-0001")
        async with checkout.cash_payment_claims(body, "company-a"):
            store.payments.rows.append({
                "id": "cash-payment", "company_id": "company-a", "cash_request_id": body.cash_request_id,
                "allocations": [{"invoice_id": "other-invoice", "amount": 40}],
            })
        await asyncio.sleep(0)
        cancel.assert_not_awaited()
    asyncio.run(scenario())


@pytest.mark.parametrize("with_reservation", [False, True])
def test_duplicate_cash_request_is_blocked_even_after_checkout_closes(store, with_reservation):
    async def scenario():
        if with_reservation:
            await send()
            await start()
        store.payments.rows.append({
            "id": "existing-payment", "company_id": "company-a", "cash_request_id": "cash-request-0001",
        })
        body = PaymentIn(tenant_id="tenant-a", amount=40, method="contant", currency="SRD",
                         invoice_ids=["invoice-a"], acknowledge_online_payment_risk=True,
                         cash_request_id="cash-request-0001")
        with pytest.raises(HTTPException, match="al geregistreerd"):
            async with checkout.cash_payment_claims(body, "company-a"):
                pytest.fail("A previously recorded cash request must not be booked again")
        if with_reservation:
            assert store.rent_checkouts.rows[0]["status"] == "pending"
    asyncio.run(scenario())


@pytest.mark.parametrize("cash_amount,expected_online_allocation", [(40, 60), (100, 0)])
@pytest.mark.parametrize("offline_method", ["contant", "bank", "pin"])
def test_offline_then_paid_online_books_only_remainder_for_review(
    store, monkeypatch, cash_amount, expected_online_allocation, offline_method,
):
    async def scenario():
        ids = iter(["cash-payment", "online-payment"])
        context = {
            "Optional": Optional, "List": List, "PaymentIn": PaymentIn, "db": store,
            "HTTPException": HTTPException, "payment_audit": payment_audit, "asyncio": asyncio,
            "_next_receipt_number": AsyncMock(return_value="B001"), "new_id": lambda: next(ids),
            "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
            "_notify_tenant_payment": AsyncMock(), "_reconcile_power_after_payment": AsyncMock(),
            "_sync_plan_installments_with_invoice": AsyncMock(),
        }
        for name in ("_apply_payment_to_invoice", "_allocate_payment_to_invoices",
                     "_create_payment_doc", "_book_rent_checkout"):
            server_function(name, context)
        monkeypatch.setattr(_deps, "book_rent_checkout", context["_book_rent_checkout"])
        await send()
        await start()
        body = PaymentIn(tenant_id="tenant-a", amount=cash_amount, method=offline_method, currency="SRD",
                         invoice_ids=["invoice-a"], acknowledge_online_payment_risk=True,
                         cash_request_id="cash-request-0001" if offline_method == "contant" else None)
        async with checkout.cash_payment_claims(body, "company-a") as reservations:
            await context["_create_payment_doc"](body, company_id="company-a", cash_reservations=reservations)
        checkout._provider_tx.return_value = {"status": "paid", "amount_cents": 10000, "currency": "SRD"}
        result = await checkout._sync(copy.deepcopy(store.rent_checkouts.rows[0]), force=True)
        assert result["status"] == "paid"
        online = next(payment for payment in store.payments.rows if payment["id"] == "online-payment")
        assert sum(item["amount"] for item in online.get("allocations", [])) == expected_online_allocation
        assert online["duplicate_receipt_amount"] == cash_amount
        assert online["duplicate_receipt_state"] == "review"
        assert not online.get("credit_remaining")
        assert store.invoices.rows[0]["paid_amount"] == 100
    asyncio.run(scenario())


@pytest.mark.parametrize("offline_method", ["bank", "pin"])
@pytest.mark.parametrize("online_method", ["uni5pay_link", "creditcard"])
def test_manual_payment_preserves_pending_online_attempt(store, monkeypatch, offline_method, online_method):
    async def scenario():
        ids = iter(["manual-payment", "online-payment"])
        context = {
            "Optional": Optional, "List": List, "PaymentIn": PaymentIn, "db": store,
            "HTTPException": HTTPException, "payment_audit": payment_audit, "asyncio": asyncio,
            "_next_receipt_number": AsyncMock(return_value="B001"), "new_id": lambda: next(ids),
            "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
            "_notify_tenant_payment": AsyncMock(), "_reconcile_power_after_payment": AsyncMock(),
            "_sync_plan_installments_with_invoice": AsyncMock(),
        }
        for name in ("_apply_payment_to_invoice", "_allocate_payment_to_invoices",
                     "_create_payment_doc", "_book_rent_checkout"):
            server_function(name, context)
        monkeypatch.setattr(_deps, "book_rent_checkout", context["_book_rent_checkout"])
        cancel = AsyncMock()
        monkeypatch.setattr(checkout, "_cancel_after_cash", cancel)
        await send()
        await start()
        link = store.rent_checkouts.rows[0]
        link["method"] = online_method
        if online_method == "creditcard":
            store.kiosk_stripe_payments.rows.append({
                "payment_intent_id": link["provider_id"], "company_id": "company-a",
                "tenant_id": "tenant-a", "consumed": False,
            })
        body = PaymentIn(tenant_id="tenant-a", amount=40, method=offline_method, currency="SRD",
                         invoice_ids=["invoice-a"])
        async with checkout.cash_payment_claims(body, "company-a") as reservations:
            assert link["status"] == "cash_processing"
            await context["_create_payment_doc"](body, company_id="company-a", cash_reservations=reservations)
        assert link["status"] == "pending" and link["provider_id"] == "provider-a"
        assert link.get("superseded_attempts") is None
        await asyncio.sleep(0)
        cancel.assert_not_awaited()
        checkout._provider_tx.return_value = {
            "status": "paid", "original_amount": "100", "amount": 100, "currency": "SRD",
        }
        result = await checkout._sync(copy.deepcopy(link), force=True)
        assert result["status"] == "paid"
        payment = next(row for row in store.payments.rows if row["id"] == "online-payment")
        assert payment["duplicate_receipt_amount"] == 40
        assert payment["duplicate_receipt_state"] == "review"
        assert store.invoices.rows[0]["paid_amount"] == 100

    asyncio.run(scenario())


@pytest.mark.parametrize("offline_method", ["bank", "pin"])
@pytest.mark.parametrize("online_method", ["mope", "creditcard", "ideal"])
def test_uncertain_manual_payment_keeps_checking_old_online_receipt(store, monkeypatch, offline_method, online_method):
    async def scenario():
        await send()
        await start()
        link = store.rent_checkouts.rows[0]
        link["method"] = online_method
        body = PaymentIn(tenant_id="tenant-a", amount=40, method=offline_method, currency="SRD",
                         invoice_ids=["invoice-a"])
        with pytest.raises(RuntimeError, match="manual interrupted"):
            async with checkout.cash_payment_claims(body, "company-a"):
                raise RuntimeError("manual interrupted")
        assert link["status"] == "review" and link["provider_id"] == "provider-a"
        checkout._provider_tx.return_value = {
            "status": "paid", "amount_cents": 10000, "amount": 100, "currency": "SRD",
        }
        await checkout._check_review_providers(copy.deepcopy(link))
        assert link["review_paid_provider_ids"] == ["provider-a"]
        details = await checkout._admin_checkout(copy.deepcopy(link), {})
        assert details["provider_paid_unbooked"] is True
        _deps.book_rent_checkout.assert_not_awaited()

    asyncio.run(scenario())


@pytest.mark.parametrize("online_method", ["mope", "creditcard"])
def test_review_does_not_confirm_a_mismatched_online_receipt(store, online_method):
    async def scenario():
        await send()
        await start()
        link = store.rent_checkouts.rows[0]
        link.update({"status": "review", "method": online_method})
        checkout._provider_tx.return_value = {
            "status": "paid", "amount_cents": 9900, "amount": 99, "currency": "SRD",
        }
        with pytest.raises(HTTPException):
            await checkout._check_review_providers(copy.deepcopy(link))
        assert not link.get("review_paid_provider_ids")
        assert link["status"] == "review"

    asyncio.run(scenario())


def test_sms_is_explicit_scoped_and_token_is_encrypted(store):
    from settings_service import decrypt

    result = asyncio.run(send())
    link = store.rent_checkouts.rows[0]
    assert link["token_hash"] == hashlib.sha256(TOKEN.encode()).hexdigest()
    assert TOKEN not in str(link) and TOKEN not in str(result)
    assert decrypt(link["access_token_encrypted"]) == TOKEN
    assert link["sms_status"] == "accepted"
    assert (link["expires_at"] - link["created_at"]).days == 7
    args = _deps.send_company_sms.await_args.args
    assert args[0] == "company-a" and args[2] == "+5978123456"
    assert f"https://app.example.test/huur/{TOKEN}" in args[3]
    checkout.mope._create_request.assert_not_awaited()


def test_repeated_sms_reuses_the_same_permanent_link_and_payment_state(store):
    async def scenario():
        await send()
        await start()
        original = copy.deepcopy(store.rent_checkouts.rows[0])
        first_sms = _deps.send_company_sms.await_args.args[3]
        result = await send()
        assert result["expires_at"] is None
        assert len(store.rent_checkouts.rows) == 1
        saved = store.rent_checkouts.rows[0]
        assert saved["permanent_link"] is True and saved["token_hash"] == original["token_hash"]
        assert saved["status"] == "pending" and saved["provider_id"] == original["provider_id"]
        assert saved["attempt_id"] == original["attempt_id"]
        assert f"/huur/{TOKEN}" in first_sms and f"/huur/{TOKEN}" in _deps.send_company_sms.await_args.args[3]
        checkout.mope._create_request.assert_awaited_once()
    asyncio.run(scenario())


def test_latest_valid_existing_link_is_promoted_and_reused(store):
    from settings_service import encrypt

    async def scenario():
        await send()
        older = store.rent_checkouts.rows[0]
        older.pop("permanent_link")
        newer = {
            **older, "id": "newer", "token_hash": checkout._hash("b" * 32),
            "access_token_encrypted": encrypt("b" * 32),
            "created_at": older["created_at"] + timedelta(seconds=1),
        }
        store.rent_checkouts.rows.append(newer)
        await send()
        assert len(store.rent_checkouts.rows) == 2
        assert not older.get("permanent_link") and newer["permanent_link"]
        assert f"/huur/{'b' * 32}" in _deps.send_company_sms.await_args.args[3]
        newer["expires_at"] = checkout._now() - timedelta(days=1)
        assert (await checkout._load("b" * 32))["id"] == "newer"
        assert (await checkout._summary(newer))["expires_at"] is None
    asyncio.run(scenario())


def test_expired_legacy_link_is_not_reactivated(store, monkeypatch):
    async def scenario():
        await send()
        old = store.rent_checkouts.rows[0]
        old.pop("permanent_link")
        old["expires_at"] = checkout._now() - timedelta(seconds=1)
        monkeypatch.setattr(checkout.secrets, "token_urlsafe", lambda size: "b" * 32)
        with pytest.raises(HTTPException) as error:
            await checkout._load(TOKEN)
        assert error.value.status_code == 410
        await send()
        assert not old.get("permanent_link")
        assert store.rent_checkouts.rows[1]["permanent_link"] is True
        assert f"/huur/{'b' * 32}" in _deps.send_company_sms.await_args.args[3]
        with pytest.raises(HTTPException) as error:
            await checkout._load(TOKEN)
        assert error.value.status_code == 410
    asyncio.run(scenario())


def test_revoking_permanent_link_allows_replacement_without_reusing_token(store, monkeypatch):
    async def scenario():
        await send()
        await checkout.admin_revoke_checkout_link(store.rent_checkouts.rows[0]["id"], USER)
        monkeypatch.setattr(checkout.secrets, "token_urlsafe", lambda size: "b" * 32)
        await send()
        assert not store.rent_checkouts.rows[0].get("permanent_link")
        assert store.rent_checkouts.rows[1]["permanent_link"] is True
        with pytest.raises(HTTPException) as error:
            await checkout._load(TOKEN)
        assert error.value.status_code == 410
        assert (await checkout._load("b" * 32))["id"] == store.rent_checkouts.rows[1]["id"]
    asyncio.run(scenario())


def test_unconfirmed_sms_does_not_send_another_or_rotate_link(store):
    asyncio.run(send())
    store.rent_checkouts.rows[0]["sms_status"] = "unconfirmed"
    with pytest.raises(HTTPException) as error:
        asyncio.run(send())
    assert error.value.status_code == 409
    assert len(store.rent_checkouts.rows) == 1
    assert _deps.send_company_sms.await_count == 1


def test_permanent_link_shows_and_pays_each_currency_separately(store):
    async def scenario():
        store.invoices.rows.extend([
            {**store.invoices.rows[0], "id": "usd", "currency": "USD", "amount": 25, "invoice_number": "USD-1"},
            {**store.invoices.rows[0], "id": "other", "tenant_id": "tenant-b", "currency": "USD", "amount": 999},
        ])
        await send()
        summary = await checkout.checkout(TOKEN, Response())
        assert [(item["currency"], item["amount"]) for item in summary["currency_options"]] == [("SRD", 100), ("USD", 25)]
        assert [row["id"] for row in summary["currency_options"][1]["invoices"]] == ["usd"]
        selected = await checkout.select_currency(TOKEN, checkout.CurrencyIn(currency="USD"), Response())
        assert selected["currency"] == "USD" and selected["amount"] == 25
        assert [row["id"] for row in selected["invoices"]] == ["usd"]
        await checkout.start_payment(TOKEN, checkout.StartIn(method="mope", invoice_ids=["usd"]), Response())
        assert checkout.mope._create_request.await_args.args[:4] == ("company-a", "tenant-a", 25.0, "USD")
        assert "rent_checkout_reservation" not in store.invoices.rows[0]
        assert store.invoices.rows[1]["rent_checkout_reservation"] == store.rent_checkouts.rows[0]["attempt_id"]
    asyncio.run(scenario())


def test_sms_for_other_currency_reuses_existing_personal_link(store):
    store.invoices.rows.append({**store.invoices.rows[0], "id": "usd", "currency": "USD", "amount": 25})
    asyncio.run(send())
    asyncio.run(checkout.send_checkout(checkout.CheckoutIn(invoice_ids=["usd"]), USER))
    assert len(store.rent_checkouts.rows) == 1
    assert f"/huur/{TOKEN}" in _deps.send_company_sms.await_args.args[3]


def test_unsupported_invoice_currency_is_shown_as_unavailable(store):
    store.invoices.rows.append({**store.invoices.rows[0], "id": "unknown", "currency": "XYZ"})
    asyncio.run(send())
    summary = asyncio.run(checkout.checkout(TOKEN, Response()))
    assert {"currency": "XYZ", "available": False} in summary["currency_options"]


def test_pending_payment_cannot_switch_currency_without_preparing_new_payment(store):
    async def scenario():
        store.invoices.rows.append({**store.invoices.rows[0], "id": "usd", "currency": "USD", "amount": 25})
        await send()
        await start()
        with pytest.raises(HTTPException) as error:
            await checkout.select_currency(TOKEN, checkout.CurrencyIn(currency="USD"), Response())
        assert error.value.status_code == 409
        assert store.rent_checkouts.rows[0]["currency"] == "SRD"
    asyncio.run(scenario())


def test_currency_switch_preserves_paid_receipt_and_legacy_attempt_currency(store):
    async def scenario():
        store.invoices.rows.append({**store.invoices.rows[0], "id": "usd", "currency": "USD", "amount": 25})
        await send()
        link = store.rent_checkouts.rows[0]
        link.update({
            "status": "paid", "live_update_sent": True, "payment_id": "payment-1", "receipt_number": "R1",
            "completed_payments": [{"receipt_number": "R0", "amount_cents": 2000}],
            "superseded_attempts": [{"status": "paid", "provider_id": "old", "amount_cents": 5000}],
        })
        result = await checkout.select_currency(TOKEN, checkout.CurrencyIn(currency="USD"), Response())
        assert result["currency"] == "USD"
        assert [(item["receipt_number"], item["currency"]) for item in result["previous_payments"]] == [
            ("R0", "SRD"), ("R1", "SRD"),
        ]
        assert store.rent_checkouts.rows[0]["superseded_attempts"][0]["currency"] == "SRD"
    asyncio.run(scenario())


def test_currency_switch_does_not_bypass_unconfirmed_failure(store):
    async def scenario():
        store.invoices.rows.append({**store.invoices.rows[0], "id": "usd", "currency": "USD", "amount": 25})
        await send()
        store.rent_checkouts.rows[0]["status"] = "failed"
        with pytest.raises(HTTPException) as error:
            await checkout.select_currency(TOKEN, checkout.CurrencyIn(currency="USD"), Response())
        assert error.value.status_code == 409
        assert store.rent_checkouts.rows[0]["currency"] == "SRD"
    asyncio.run(scenario())


def test_admin_can_show_own_unexpired_link_without_exposing_it_in_list(store):
    asyncio.run(send())
    link = store.rent_checkouts.rows[0]
    link["status"] = "pending"
    response = Response()
    result = asyncio.run(checkout.admin_active_checkouts(response, user=USER))
    assert result["items"][0]["checkout_link_available"] is True
    assert TOKEN not in str(result) and "access_token_encrypted" not in str(result)
    response = Response()
    shown = asyncio.run(checkout.admin_checkout_link(link["id"], checkout.CheckoutLinkIn(), response, USER))
    assert shown["url"] == f"https://app.example.test/huur/{TOKEN}"
    assert response.headers["cache-control"] == "no-store"
    for user in ({"company_id": "company-a", "role": "kiosk"}, {"company_id": "company-b", "role": "admin"}):
        with pytest.raises(HTTPException) as error:
            asyncio.run(checkout.admin_checkout_link(link["id"], checkout.CheckoutLinkIn(), Response(), user))
        assert error.value.status_code in (403, 404)


def test_admin_revokes_link_without_stopping_pending_provider_checks(store):
    async def scenario():
        await send()
        await start()
        link_id = store.rent_checkouts.rows[0]["id"]
        for user in ({"company_id": "company-a", "role": "kiosk"}, {"company_id": "company-b", "role": "admin"}):
            with pytest.raises(HTTPException) as error:
                await checkout.admin_revoke_checkout_link(link_id, user)
            assert error.value.status_code in (403, 404)
        assert await checkout.admin_revoke_checkout_link(link_id, USER) == {"ok": True}
        assert await checkout.admin_revoke_checkout_link(link_id, USER) == {"ok": True}
        for call in (
            checkout.checkout(TOKEN, Response()),
            checkout.admin_checkout_link(link_id, checkout.CheckoutLinkIn(), Response(), USER),
        ):
            with pytest.raises(HTTPException) as error:
                await call
            assert error.value.status_code == 410
        result = await checkout.admin_active_checkouts(Response(), user=USER)
        assert result["items"][0]["checkout_link_revoked"] is True
        await checkout.admin_refresh_checkout(link_id, user=USER)
        assert checkout._provider_tx.await_count == 1
        assert store.invoices.rows[0]["rent_checkout_reservation"] == store.rent_checkouts.rows[0]["attempt_id"]
    asyncio.run(scenario())


@pytest.mark.parametrize("status", ["creating", "processing", "cash_processing", "retiring",
                                   "previous_processing", "releasing_expired"])
def test_admin_cannot_revoke_link_during_financial_transition(store, status):
    asyncio.run(send())
    store.rent_checkouts.rows[0]["status"] = status
    with pytest.raises(HTTPException) as error:
        asyncio.run(checkout.admin_revoke_checkout_link(store.rent_checkouts.rows[0]["id"], USER))
    assert error.value.status_code == 409
    assert "revoked_at" not in store.rent_checkouts.rows[0]


def test_cannot_retire_provider_attempt_after_link_was_revoked(store, monkeypatch):
    async def scenario():
        checkout._methods.return_value = [{"id": "uni5pay_link", "label": "Uni5Pay+"}]
        monkeypatch.setattr(checkout.uni5pay, "_create_request", AsyncMock(return_value={
            "id": "provider-old", "payment_link": "https://payment.uni5pay.sr/old",
        }))
        await send()
        await start("uni5pay_link")
        stale = copy.deepcopy(store.rent_checkouts.rows[0])
        await checkout.admin_revoke_checkout_link(stale["id"], USER)
        with pytest.raises(HTTPException) as error:
            await checkout._retire_uni5pay_attempt(stale, "pending", require_active_link=True)
        assert error.value.status_code == 409
        assert store.rent_checkouts.rows[0]["status"] == "pending"
        assert store.rent_checkouts.rows[0]["provider_id"] == "provider-old"
    asyncio.run(scenario())


def test_revoking_does_not_stop_late_superseded_uni5pay_payment(store, monkeypatch):
    async def scenario():
        checkout._methods.return_value = [{"id": "uni5pay_link", "label": "Uni5Pay+"}]
        monkeypatch.setattr(checkout.uni5pay, "_create_request", AsyncMock(return_value={
            "id": "provider-old", "payment_link": "https://payment.uni5pay.sr/old",
        }))
        monkeypatch.setattr(checkout, "_superseded_provider_tx", AsyncMock(return_value={
            "status": "paid", "original_amount": "100.00", "currency": "SRD",
        }))
        await send()
        await start("uni5pay_link")
        await checkout._retire_uni5pay_attempt(copy.deepcopy(store.rent_checkouts.rows[0]), "pending")
        await checkout.admin_revoke_checkout_link(store.rent_checkouts.rows[0]["id"], USER)
        await checkout._sync_superseded(copy.deepcopy(store.rent_checkouts.rows[0]))
        assert store.rent_checkouts.rows[0]["superseded_attempts"][0]["status"] == "paid"
        _deps.book_rent_checkout.assert_awaited_once()
        checkout.uni5pay.consume_uni5pay_payment.assert_awaited_once()
        with pytest.raises(HTTPException) as error:
            await checkout._load(TOKEN)
        assert error.value.status_code == 410
    asyncio.run(scenario())


def test_admin_lists_new_unexpired_checkout_before_any_payment_attempt(store):
    asyncio.run(send())
    result = asyncio.run(checkout.admin_active_checkouts(Response(), user=USER))
    assert len(result["items"]) == 1
    assert result["items"][0]["checkout_link_available"] is True
    store.rent_checkouts.rows[0].pop("permanent_link")
    store.rent_checkouts.rows[0]["expires_at"] = checkout._now() - timedelta(seconds=1)
    assert asyncio.run(checkout.admin_active_checkouts(Response(), user=USER))["items"] == []


def test_admin_can_link_original_sms_url_without_rotating_token(store):
    from settings_service import decrypt

    asyncio.run(send())
    link = store.rent_checkouts.rows[0]
    link.pop("access_token_encrypted")
    link_id = link["id"]
    with pytest.raises(HTTPException) as error:
        asyncio.run(checkout.admin_checkout_link(link_id, checkout.CheckoutLinkIn(), Response(), USER))
    assert error.value.status_code == 404
    for invalid in (f"https://app.example.test/huur/{'b' * 32}",
                    f"https://other.example.test/huur/{TOKEN}",
                    f"https://app.example.test/huur/{TOKEN}?extra=1"):
        with pytest.raises(HTTPException):
            asyncio.run(checkout.admin_checkout_link(link_id, checkout.CheckoutLinkIn(url=invalid), Response(), USER))
        assert "access_token_encrypted" not in store.rent_checkouts.rows[0]
    url = f"https://app.example.test/huur/{TOKEN}"
    result = asyncio.run(checkout.admin_checkout_link(link_id, checkout.CheckoutLinkIn(url=url), Response(), USER))
    stored = store.rent_checkouts.rows[0]
    assert result["url"] == url
    assert decrypt(stored["access_token_encrypted"]) == TOKEN
    assert stored["token_hash"] == checkout._hash(TOKEN)
    assert TOKEN not in str(stored)
    assert asyncio.run(checkout._load(TOKEN))["id"] == link_id


def test_admin_cannot_reveal_or_restore_expired_or_corrupt_link(store):
    asyncio.run(send())
    link = store.rent_checkouts.rows[0]
    link.pop("permanent_link")
    link["expires_at"] = checkout._now() - timedelta(seconds=1)
    for body in (checkout.CheckoutLinkIn(), checkout.CheckoutLinkIn(url=f"https://app.example.test/huur/{TOKEN}")):
        with pytest.raises(HTTPException) as error:
            asyncio.run(checkout.admin_checkout_link(link["id"], body, Response(), USER))
        assert error.value.status_code == 410
    link["expires_at"] = checkout._now() + timedelta(days=1)
    link["access_token_encrypted"] = "corrupt"
    with pytest.raises(HTTPException) as error:
        asyncio.run(checkout.admin_checkout_link(link["id"], checkout.CheckoutLinkIn(), Response(), USER))
    assert error.value.status_code == 409


def test_checkout_link_endpoint_requires_admin_and_returns_private_response(store):
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient

    asyncio.run(send())
    app = FastAPI()
    app.include_router(checkout.router)
    route = next(route for route in app.routes if route.path == "/rent-checkouts/{checkout_id}/link")
    auth_dependency = next(dep.call for dep in route.dependant.dependencies if dep.name == "user")

    async def scenario():
        async with AsyncClient(transport=ASGITransport(app=app), base_url="https://app.example.test") as client:
            app.dependency_overrides[auth_dependency] = lambda: {"company_id": "company-a", "role": "kiosk"}
            denied = await client.post("/rent-checkouts/checkout-0/link", json={})
            assert denied.status_code == 403
            app.dependency_overrides[auth_dependency] = lambda: USER
            response = await client.post("/rent-checkouts/checkout-0/link", json={})
            assert response.status_code == 200
            assert response.headers["cache-control"] == "no-store"
            assert response.json()["url"] == f"https://app.example.test/huur/{TOKEN}"

    asyncio.run(scenario())


def test_admin_lists_only_own_active_checkouts_without_secrets(store):
    asyncio.run(send())
    asyncio.run(start())
    store.rent_checkouts.rows.append({
        **store.rent_checkouts.rows[0], "id": "other", "company_id": "company-b",
    })
    response = Response()
    result = asyncio.run(checkout.admin_active_checkouts(response, user=USER))
    assert len(result["items"]) == 1
    assert result["items"][0]["tenant_name"] == "Private tenant"
    assert result["items"][0]["invoices"] == [{"invoice_number": "F2026-001"}]
    assert "token_hash" not in str(result) and "payment" not in result["items"][0]
    assert response.headers["cache-control"] == "no-store"
    with pytest.raises(HTTPException) as error:
        asyncio.run(checkout.admin_active_checkouts(Response(), user={"company_id": "company-a", "role": "kiosk"}))
    assert error.value.status_code == 403


def test_admin_open_checkout_shows_current_balance_after_cash_payment(store):
    asyncio.run(send())
    store.rent_checkouts.rows[0].update({
        "status": "open", "superseded_pending": True,
        "superseded_attempts": [{"status": "pending", "selected_invoice_ids": ["invoice-a"]}],
    })
    store.invoices.rows[0]["paid_amount"] = 30
    result = asyncio.run(checkout.admin_active_checkouts(Response(), user=USER))
    assert result["items"][0]["amount_cents"] == 7000
    assert result["items"][0]["balance_unavailable"] is False


def test_admin_open_checkout_does_not_show_stale_balance_when_invoice_unavailable(store):
    asyncio.run(send())
    store.rent_checkouts.rows[0].update({"status": "open", "superseded_pending": True})
    store.invoices.rows[0]["archived"] = True
    result = asyncio.run(checkout.admin_active_checkouts(Response(), user=USER))
    assert result["items"][0]["amount_cents"] is None
    assert result["items"][0]["balance_unavailable"] is True


def test_admin_lists_uni5pay_order_number_only_for_matching_company_and_tenant(store):
    asyncio.run(send())
    asyncio.run(start())
    link = store.rent_checkouts.rows[0]
    link["method"] = "uni5pay_link"
    store.kiosk_uni5pay_payments = Collection([
        {"id": "provider-a", "company_id": "company-b", "tenant_id": "tenant-a", "ext_order_no": "other-company"},
        {"id": "provider-a", "company_id": "company-a", "tenant_id": "other-tenant", "ext_order_no": "other-tenant"},
    ])
    result = asyncio.run(checkout.admin_active_checkouts(Response(), user=USER))
    assert result["items"][0]["uni5pay_order_no"] is None

    store.kiosk_uni5pay_payments.rows.append({
        "id": "provider-a", "company_id": "company-a", "tenant_id": "tenant-a",
        "ext_order_no": "order-123", "payment_link": "secret-link",
    })
    result = asyncio.run(checkout.admin_active_checkouts(Response(), user=USER))
    assert result["items"][0]["uni5pay_order_no"] == "order-123"
    assert "secret-link" not in str(result)


def test_admin_checkout_listing_has_accessible_next_page(store):
    asyncio.run(send())
    asyncio.run(start())
    link = store.rent_checkouts.rows[0]
    store.rent_checkouts.rows.extend({**link, "id": f"extra-{i:02}"} for i in range(50))
    first = asyncio.run(checkout.admin_active_checkouts(Response(), user=USER))
    second = asyncio.run(checkout.admin_active_checkouts(Response(), offset=50, user=USER))
    assert len(first["items"]) == 50 and first["has_more"]
    assert len(second["items"]) == 1 and not second["has_more"]
    assert len({row["id"] for row in first["items"] + second["items"]}) == 51


def test_admin_cancels_stripe_only_after_provider_confirms(store, monkeypatch):
    asyncio.run(send())
    asyncio.run(start())
    link = store.rent_checkouts.rows[0]
    link["method"] = "creditcard"
    store.kiosk_stripe_payments.rows.append({
        "payment_intent_id": "provider-a", "company_id": "company-a", "tenant_id": "tenant-a", "mode": "test",
    })
    monkeypatch.setattr(checkout.cards, "_cfg_doc", AsyncMock(return_value={
        "stripe_config": {"test": {"secret_key": "test-key"}},
    }))
    cancel = Mock()
    monkeypatch.setattr(checkout.stripe.PaymentIntent, "cancel", cancel)
    checkout._provider_tx.side_effect = [
        {"status": "pending", "amount": 100, "currency": "SRD"},
        {"status": "cancelled", "amount": 100, "currency": "SRD"},
    ]
    result = asyncio.run(checkout.admin_cancel_checkout(link["id"], {**USER, "id": "admin-a"}))
    assert result["status"] == "failed"
    assert "rent_checkout_reservation" not in store.invoices.rows[0]
    assert link["cancel_requested_by"] == "admin-a"
    cancel.assert_called_once_with("provider-a", api_key="test-key")


def test_admin_cancel_keeps_reservation_when_provider_has_not_confirmed(store, monkeypatch):
    asyncio.run(send())
    asyncio.run(start())
    link = store.rent_checkouts.rows[0]
    link["method"] = "ideal"
    store.kiosk_stripe_payments.rows.append({
        "payment_intent_id": "provider-a", "company_id": "company-a", "tenant_id": "tenant-a", "mode": "test",
    })
    monkeypatch.setattr(checkout.cards, "_cfg_doc", AsyncMock(return_value={
        "stripe_config": {"test": {"secret_key": "test-key"}},
    }))
    monkeypatch.setattr(checkout.stripe.PaymentIntent, "cancel", Mock())
    checkout._provider_tx.return_value = {"status": "pending", "amount": 100, "currency": "SRD"}
    result = asyncio.run(checkout.admin_cancel_checkout(link["id"], USER))
    assert result["status"] == "pending"
    assert store.invoices.rows[0]["rent_checkout_reservation"] == link["attempt_id"]


def test_admin_cancel_rejects_mismatch_and_unsupported_or_other_company(store, monkeypatch):
    asyncio.run(send())
    asyncio.run(start())
    link = store.rent_checkouts.rows[0]
    with pytest.raises(HTTPException):
        asyncio.run(checkout.admin_cancel_checkout(link["id"], USER))
    with pytest.raises(HTTPException) as error:
        asyncio.run(checkout.admin_refresh_checkout(link["id"], {"company_id": "company-b", "role": "admin"}))
    assert error.value.status_code == 404
    link["method"] = "creditcard"
    cancel = Mock()
    monkeypatch.setattr(checkout.stripe.PaymentIntent, "cancel", cancel)
    checkout._provider_tx.return_value = {"status": "pending", "amount": 99, "currency": "SRD"}
    with pytest.raises(HTTPException):
        asyncio.run(checkout.admin_cancel_checkout(link["id"], USER))
    cancel.assert_not_called()
    assert link["status"] == "review"
    assert store.invoices.rows[0]["rent_checkout_reservation"] == link["attempt_id"]


def test_admin_refresh_checks_provider_even_if_recently_polled(store, monkeypatch):
    asyncio.run(send())
    asyncio.run(start())
    link = store.rent_checkouts.rows[0]
    link["last_checked"] = 1000.0
    monkeypatch.setattr(checkout.time, "time", lambda: 1000.0)
    checkout._provider_tx.return_value["status"] = "cancelled"
    result = asyncio.run(checkout.admin_refresh_checkout(link["id"], USER))
    assert result["status"] == "failed"
    assert "rent_checkout_reservation" not in store.invoices.rows[0]


def test_admin_cancel_timeout_and_inflight_processing_keep_reservation(store, monkeypatch):
    asyncio.run(send())
    asyncio.run(start())
    link = store.rent_checkouts.rows[0]
    link["method"] = "creditcard"
    store.kiosk_stripe_payments.rows.append({
        "payment_intent_id": "provider-a", "company_id": "company-a", "tenant_id": "tenant-a", "mode": "test",
    })
    monkeypatch.setattr(checkout.cards, "_cfg_doc", AsyncMock(return_value={
        "stripe_config": {"test": {"secret_key": "test-key"}},
    }))
    monkeypatch.setattr(checkout.stripe.PaymentIntent, "cancel", Mock(side_effect=checkout.stripe.error.APIConnectionError("timeout")))
    checkout._provider_tx.return_value = {"status": "pending", "amount": 100, "currency": "SRD"}
    with pytest.raises(HTTPException, match="niet bevestigd"):
        asyncio.run(checkout.admin_cancel_checkout(link["id"], USER))
    assert link["status"] == "pending"
    assert store.invoices.rows[0]["rent_checkout_reservation"] == link["attempt_id"]
    link["status"] = "processing"
    with pytest.raises(HTTPException):
        asyncio.run(checkout.admin_cancel_checkout(link["id"], USER))
    assert store.invoices.rows[0]["rent_checkout_reservation"] == link["attempt_id"]


def test_admin_cancel_does_not_cancel_an_already_paid_provider_payment(store, monkeypatch):
    asyncio.run(send())
    asyncio.run(start())
    link = store.rent_checkouts.rows[0]
    link["method"] = "creditcard"
    store.kiosk_stripe_payments.rows.append({
        "payment_intent_id": "provider-a", "company_id": "company-a", "tenant_id": "tenant-a", "consumed": False,
    })
    cancel = Mock()
    monkeypatch.setattr(checkout.stripe.PaymentIntent, "cancel", cancel)
    checkout._provider_tx.return_value = {"status": "paid", "amount": 100, "currency": "SRD"}
    result = asyncio.run(checkout.admin_cancel_checkout(link["id"], USER))
    assert result["status"] == "paid"
    cancel.assert_not_called()
    _deps.book_rent_checkout.assert_awaited_once()


def test_admin_cancel_serializes_with_background_sync(store, monkeypatch):
    asyncio.run(send())
    asyncio.run(start())
    link = store.rent_checkouts.rows[0]
    link["method"] = "creditcard"
    store.kiosk_stripe_payments.rows.append({
        "payment_intent_id": "provider-a", "company_id": "company-a", "tenant_id": "tenant-a", "mode": "test",
    })
    monkeypatch.setattr(checkout.cards, "_cfg_doc", AsyncMock(return_value={
        "stripe_config": {"test": {"secret_key": "test-key"}},
    }))
    monkeypatch.setattr(checkout.stripe.PaymentIntent, "cancel", Mock())

    async def scenario():
        entered, proceed = asyncio.Event(), asyncio.Event()
        calls = 0

        async def provider(_link):
            nonlocal calls
            calls += 1
            if calls == 1:
                entered.set()
                await proceed.wait()
                return {"status": "pending", "amount": 100, "currency": "SRD"}
            return {"status": "cancelled", "amount": 100, "currency": "SRD"}

        checkout._provider_tx.side_effect = provider
        cancelling = asyncio.create_task(checkout.admin_cancel_checkout(link["id"], USER))
        await entered.wait()
        assert link["status"] == "processing"
        assert (await checkout._sync(copy.deepcopy(link)))["status"] == "processing"
        assert store.invoices.rows[0]["rent_checkout_reservation"] == link["attempt_id"]
        proceed.set()
        assert (await cancelling)["status"] == "failed"
        assert "rent_checkout_reservation" not in store.invoices.rows[0]

    asyncio.run(scenario())


def test_automatic_invoice_sms_combines_open_balances_and_refreshes_checkout(store):
    first = store.invoices.rows[0]
    first.update(amount=100, amount_due=120, paid_amount=20)
    store.invoices.rows.extend([
        {**first, "id": "older", "amount": 70, "amount_due": 70, "paid_amount": 10},
        {**first, "id": "paid", "status": "paid", "paid_amount": 120},
        {**first, "id": "paid-with-fee", "status": "paid", "paid_amount": 100},
        {**first, "id": "foreign", "company_id": "company-b"},
        {**first, "id": "other-tenant", "tenant_id": "tenant-b"},
        {**first, "id": "other-currency", "currency": "USD"},
    ])
    result = asyncio.run(checkout.send_automatic_invoice_checkout(
        first, store.tenants.rows[0], purpose="Nieuwe factuur", focus_label="Nieuwe factuur",
        whatsapp_fallback={"template_kind": "reminder", "variables": {"1": "Huurder"}},
        record_id="deposit-notification-id",
    ))
    assert result["channel"] == "sms"
    link = store.rent_checkouts.rows[0]
    assert set(link["invoice_ids"]) == {"invoice-a", "older", "paid-with-fee"}
    assert link["amount_cents"] == 18000
    args = _deps.send_company_sms.await_args
    assert args.kwargs["record_id"] == "deposit-notification-id"
    assert "Nieuwe factuur SRD 100.00. Overig open SRD 80.00. Totaal SRD 180.00." in args.args[3]
    assert f"/huur/{TOKEN}" in args.args[3]
    assert args.kwargs["whatsapp_fallback"]["variables"]["3"] == "SRD 180.00"
    assert args.kwargs["whatsapp_fallback"]["variables"]["5"].endswith(f"/huur/{TOKEN}")
    first["paid_amount"] = 120
    summary = asyncio.run(checkout.checkout(TOKEN, Response()))
    assert summary["amount"] == 80


def test_automatic_invoice_uni5pay_payment_books_combined_balance_once(store, monkeypatch):
    new_invoice = store.invoices.rows[0]
    older_invoice = {**new_invoice, "id": "older", "invoice_number": "F2026-000",
                     "amount": 70, "paid_amount": 10, "period_month": 11}
    store.invoices.rows.append(older_invoice)
    monkeypatch.setattr(checkout, "_methods", AsyncMock(return_value=[{"id": "uni5pay_link"}]))
    create = AsyncMock(return_value={
        "id": "provider-a", "payment_link": "https://payment.example.test/test", "mode": "test",
    })
    monkeypatch.setattr(checkout.uni5pay, "_create_request", create)
    checkout._provider_tx.return_value = {"status": "paid", "original_amount": "160.00", "currency": "SRD"}
    context = {
        "db": store, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
        "Optional": Optional, "List": List, "asyncio": asyncio,
        "_next_receipt_number": AsyncMock(return_value="B001"), "new_id": lambda: "payment-a",
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "_notify_tenant_payment": AsyncMock(), "_reconcile_power_after_payment": AsyncMock(),
        "_sync_plan_installments_with_invoice": AsyncMock(),
    }
    for function in ("_apply_payment_to_invoice", "_allocate_payment_to_invoices",
                     "_create_payment_doc", "_book_rent_checkout"):
        server_function(function, context)
    monkeypatch.setattr(_deps, "book_rent_checkout", AsyncMock(side_effect=context["_book_rent_checkout"]))

    notify_context = {
        "get_company_section": _deps.get_company_section,
        "whatsapp_variables": whatsapp_variables,
        "_brand_name_of": AsyncMock(return_value="Testbedrijf"),
        "_public_url": lambda path: f"https://app.example.test{path}",
        "_logging": logging,
    }
    notify = server_function("_notify_auto_invoice_sms", notify_context)
    asyncio.run(notify(new_invoice, store.tenants.rows[0]))
    message = _deps.send_company_sms.await_args.args[3]
    assert "Nieuwe factuur F2026-001 open SRD 100.00. Overig open SRD 60.00. Totaal SRD 160.00." in message
    token = message.split("/huur/")[1].split()[0]
    assert asyncio.run(checkout.checkout(token, Response()))["amount"] == 160
    pending = asyncio.run(checkout.start_payment(token, checkout.StartIn(method="uni5pay_link"), Response()))
    assert pending["status"] == "pending"
    assert create.await_args.args[0].amount == 160
    result = asyncio.run(checkout.checkout(token, Response()))
    assert result["status"] == "paid"
    assert [row["paid_amount"] for row in store.invoices.rows] == [100, 70]
    assert [row["status"] for row in store.invoices.rows] == ["paid", "paid"]
    assert len(store.payments.rows) == 1
    assert sum(row["amount"] for row in store.payments.rows[0]["allocations"]) == 160
    assert asyncio.run(checkout.start_payment(token, checkout.StartIn(method="uni5pay_link"), Response()))["status"] == "paid"
    assert len(store.payments.rows) == 1
    create.assert_awaited_once()
    checkout.uni5pay.consume_uni5pay_payment.assert_awaited_once()


def test_scheduled_invoice_reminder_through_confirmed_uni5pay_payment(store, monkeypatch):
    invoice = store.invoices.rows[0]
    invoice["due_date"] = (datetime.now().date() + timedelta(days=1)).isoformat()
    store.company_settings = Collection([{
        "company_id": "company-a", "invoicing": {"reminder_days_before": 3},
    }])
    store.sent_upcoming_invoice_reminders = Collection()
    checkout._methods.return_value = [{"id": "uni5pay_link"}]
    create = AsyncMock(return_value={"id": "provider-a", "payment_link": "https://payment.example.test/test"})
    monkeypatch.setattr(checkout.uni5pay, "_create_request", create)
    context = {
        "db": store, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
        "Optional": Optional, "List": List, "asyncio": asyncio,
        "_next_receipt_number": AsyncMock(return_value="B001"), "new_id": lambda: "payment-a",
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "_notify_tenant_payment": AsyncMock(), "_reconcile_power_after_payment": AsyncMock(),
        "_sync_plan_installments_with_invoice": AsyncMock(),
        "get_company_section": AsyncMock(side_effect=lambda cid, section: {"enabled": section == "messente"}),
        "whatsapp_variables": whatsapp_variables, "_public_url": lambda path: f"https://app.example.test{path}",
        "_notify_tenant": AsyncMock(), "_notify_company_admins": AsyncMock(), "_messente_send": AsyncMock(),
    }
    for function in ("_apply_payment_to_invoice", "_allocate_payment_to_invoices",
                     "_create_payment_doc", "_book_rent_checkout"):
        server_function(function, context)
    monkeypatch.setattr(_deps, "book_rent_checkout", AsyncMock(side_effect=context["_book_rent_checkout"]))
    reminder = server_function("_send_upcoming_invoice_reminders", context)

    asyncio.run(reminder("company-a"))
    asyncio.run(reminder("company-a"))
    _deps.send_company_sms.assert_awaited_once()
    message = _deps.send_company_sms.await_args.args[3]
    assert "Herinnering: vervalt" in message and f"/huur/{TOKEN}" in message
    assert asyncio.run(checkout.checkout(TOKEN, Response()))["amount"] == 100
    assert asyncio.run(start("uni5pay_link"))["status"] == "pending"
    assert not store.payments.rows
    checkout._provider_tx.return_value = {"status": "paid", "original_amount": "100.00", "currency": "SRD"}
    assert asyncio.run(checkout.checkout(TOKEN, Response()))["status"] == "paid"
    assert store.invoices.rows[0]["paid_amount"] == 100
    assert len(store.payments.rows) == 1
    assert asyncio.run(start("uni5pay_link"))["status"] == "paid"
    assert len(store.payments.rows) == 1
    create.assert_awaited_once()
    checkout.uni5pay.consume_uni5pay_payment.assert_awaited_once()


@pytest.mark.parametrize("provider_fields", [
    {"original_amount": "99.99"},
    {"original_amount": None},
    {"currency": "USD"},
    {"status": None},
])
def test_uni5pay_mismatched_confirmation_requires_review_without_booking(store, monkeypatch, provider_fields):
    monkeypatch.setattr(checkout, "_methods", AsyncMock(return_value=[{"id": "uni5pay_link"}]))
    create = AsyncMock(return_value={
        "id": "provider-a", "payment_link": "https://payment.example.test/test", "mode": "test",
    })
    monkeypatch.setattr(checkout.uni5pay, "_create_request", create)
    asyncio.run(send())
    asyncio.run(start("uni5pay_link"))
    checkout._provider_tx.return_value = {
        "status": "paid", "original_amount": "100.00", "currency": "SRD", **provider_fields,
    }

    with pytest.raises(HTTPException, match="niet overeen"):
        asyncio.run(checkout.checkout(TOKEN, Response()))
    assert store.rent_checkouts.rows[0]["status"] == "review"
    assert store.invoices.rows[0]["rent_checkout_reservation"] == store.rent_checkouts.rows[0]["attempt_id"]
    assert asyncio.run(start("uni5pay_link"))["status"] == "review"
    create.assert_awaited_once()
    checkout.uni5pay.consume_uni5pay_payment.assert_not_awaited()
    _deps.book_rent_checkout.assert_not_awaited()


@pytest.mark.parametrize("legacy", [
    {"status": "paid", "amount_due": 120, "paid_amount": None},
    {"status": "open", "paid_amount": None},
])
def test_automatic_invoice_does_not_guess_unknown_legacy_balance(store, legacy):
    store.invoices.rows.append({
        **store.invoices.rows[0], "id": "legacy", **legacy,
    })
    result = asyncio.run(checkout.send_automatic_invoice_checkout(
        store.invoices.rows[0], store.tenants.rows[0], purpose="Nieuwe factuur",
        focus_label="Nieuwe factuur", whatsapp_fallback={},
    ))
    assert result is None
    _deps.send_company_sms.assert_not_awaited()


@pytest.mark.parametrize("historical", [False, True])
def test_new_manual_invoices_include_known_balance_in_automatic_checkout(store, historical):
    store.apartments = Collection([{
        "id": "apartment-a", "company_id": "company-a", "rent_amount": 2, "currency": "SRD",
    }])
    store.company_settings = Collection()
    async def insert_invoice(doc, *, duplicate_query=None):
        existing = await store.invoices.find_one(duplicate_query) if duplicate_query else None
        if existing:
            return existing, False
        await store.invoices.insert_one(doc)
        return doc, True

    async def insert_invoice_with_credit(doc, *, duplicate_query=None):
        invoice, created = await insert_invoice(doc, duplicate_query=duplicate_query)
        return invoice, created, 0

    context = {
        "db": store, "Depends": Depends, "get_current_user": lambda: None,
        "InvoiceCreate": SimpleNamespace, "HistoricalInvoiceCreate": SimpleNamespace,
        "HTTPException": HTTPException, "datetime": datetime, "timezone": timezone,
        "timedelta": timedelta, "company_id_of": _deps.company_id_of,
        "scope": lambda user: {"company_id": user["company_id"]},
        "_next_seq": AsyncMock(return_value=1), "new_id": lambda: "older-invoice",
        "now_utc": checkout._now, "iso": lambda date: date.isoformat(),
        "_compute_invoice_dates": lambda month, year, cfg: ("2026-11-01", "2026-11-15"),
        "_enrich_invoice": AsyncMock(side_effect=lambda doc: doc),
        "_apply_tenant_credit_to_invoice": AsyncMock(return_value=0),
        "_reconcile_power_after_payment": AsyncMock(),
        "_insert_invoice_safely": insert_invoice,
        "_insert_invoice_with_credit": insert_invoice_with_credit,
    }
    if historical:
        body = SimpleNamespace(tenant_id="tenant-a", amount=2, date="2026-11-01",
                               description="Oude factuur", currency="SRD")
        create = server_function("create_historical_invoice", context)
    else:
        body = SimpleNamespace(tenant_id="tenant-a", period_month=11, period_year=2026)
        create = server_function("create_invoice", context)
    invoice = asyncio.run(create(body, USER))
    assert invoice["paid_amount"] == 0

    result = asyncio.run(checkout.send_automatic_invoice_checkout(
        store.invoices.rows[0], store.tenants.rows[0], purpose="Nieuwe factuur",
        focus_label="Nieuwe factuur", whatsapp_fallback={"template_kind": "reminder", "variables": {}},
    ))
    assert result["channel"] == "sms"
    assert set(store.rent_checkouts.rows[0]["invoice_ids"]) == {"invoice-a", "older-invoice"}
    assert store.rent_checkouts.rows[0]["amount_cents"] == 10200


def test_automatic_invoice_without_online_method_returns_no_link(store):
    checkout._methods.return_value = []
    result = asyncio.run(checkout.send_automatic_invoice_checkout(
        store.invoices.rows[0], store.tenants.rows[0], purpose="Nieuwe factuur",
        focus_label="Nieuwe factuur", whatsapp_fallback={},
    ))
    assert result is None
    assert store.rent_checkouts.rows == []
    _deps.send_company_sms.assert_not_awaited()


def test_automatic_invoice_whatsapp_fallback_is_reported(store):
    _deps.send_company_sms.return_value = {"channel": "whatsapp"}
    result = asyncio.run(checkout.send_automatic_invoice_checkout(
        store.invoices.rows[0], store.tenants.rows[0], purpose="Nieuwe factuur",
        focus_label="Nieuwe factuur", whatsapp_fallback={"variables": {}},
    ))
    assert result["channel"] == "whatsapp"
    assert store.rent_checkouts.rows[0]["sms_status"] == "whatsapp_accepted"


@pytest.mark.parametrize("change", [
    {"company_id": "company-b"}, {"status": "cancelled"}, {"paid_amount": 100},
])
def test_unavailable_or_paid_invoices_cannot_generate_sms(store, change):
    store.invoices.rows[0].update(change)
    with pytest.raises(HTTPException):
        asyncio.run(send())
    _deps.send_company_sms.assert_not_awaited()


@pytest.mark.parametrize("change", [{"tenant_id": "tenant-b"}, {"currency": "USD"}])
def test_mixed_tenants_or_currencies_are_rejected(store, change):
    store.invoices.rows.append({**store.invoices.rows[0], "id": "invoice-b", **change})
    with pytest.raises(HTTPException):
        asyncio.run(checkout.send_checkout(checkout.CheckoutIn(invoice_ids=["invoice-a", "invoice-b"]), USER))
    _deps.send_company_sms.assert_not_awaited()


def test_sms_error_is_not_reported_as_delivered(store):
    _deps.send_company_sms.side_effect = TimeoutError("provider unavailable")
    with pytest.raises(HTTPException, match="niet bevestigd"):
        asyncio.run(send())
    assert store.rent_checkouts.rows[0]["sms_status"] == "unconfirmed"


@pytest.mark.parametrize("invalid", ["phone", "length"])
def test_sms_validation_errors_are_actionable_and_do_not_create_links(store, monkeypatch, invalid):
    if invalid == "phone":
        store.tenants.rows[0]["phone"] = "invalid"
    else:
        monkeypatch.setattr(checkout, "_origin", lambda: "https://" + "a" * 180 + ".example.test")
    with pytest.raises(HTTPException) as error:
        asyncio.run(send())
    assert error.value.status_code == 400
    assert store.rent_checkouts.rows == []
    _deps.send_company_sms.assert_not_awaited()


def test_public_scope_expiry_and_input_restrictions(store):
    asyncio.run(send())
    store.rent_checkouts.rows[0].pop("permanent_link")
    with pytest.raises(ValidationError):
        checkout.StartIn(method="mope", amount=1, company_id="company-b")
    with pytest.raises(ValidationError):
        checkout.StartIn(method="uni5pay_qr")
    with pytest.raises(HTTPException) as invalid:
        asyncio.run(checkout._load("invalid"))
    assert invalid.value.status_code == 404
    store.rent_checkouts.rows[0]["expires_at"] = checkout._now() - checkout.timedelta(seconds=1)
    with pytest.raises(HTTPException) as expired:
        asyncio.run(checkout._load(TOKEN))
    assert expired.value.status_code == 410


def test_fresh_link_opens_for_existing_tenant_without_optional_status(store):
    assert "status" not in store.tenants.rows[0]
    asyncio.run(send())
    result = asyncio.run(checkout.checkout(TOKEN, Response()))
    assert result["status"] == "open"
    assert result["amount"] == 100
    assert result["invoices"][0]["id"] == "invoice-a"


def test_latest_link_includes_new_open_invoices_only_for_its_tenant_company_and_currency(store):
    async def scenario():
        await send()
        original = store.invoices.rows[0]
        store.invoices.rows.extend([
            {**original, "id": "invoice-b", "amount": 250},
            {**original, "id": "foreign-tenant", "tenant_id": "tenant-b"},
            {**original, "id": "foreign-company", "company_id": "company-b"},
            {**original, "id": "other-currency", "currency": "USD"},
            {**original, "id": "paid", "paid_amount": 100},
            {**original, "id": "archived", "archived": True},
        ])
        summary = await checkout.checkout(TOKEN, Response())
        assert {row["id"] for row in summary["invoices"]} == {"invoice-a", "invoice-b"}
        assert summary["amount"] == 350
        result = await checkout.start_payment(
            TOKEN, checkout.StartIn(method="mope", invoice_ids=["invoice-b"]), Response(),
        )
        assert result["amount"] == 250
        assert store.rent_checkouts.rows[0]["selected_invoice_ids"] == ["invoice-b"]
        assert "rent_checkout_reservation" not in store.invoices.rows[0]
    asyncio.run(scenario())


def test_older_link_keeps_its_original_invoice_scope(store):
    async def scenario():
        await send()
        original = store.rent_checkouts.rows[0]
        original.pop("permanent_link")
        store.invoices.rows.append({**store.invoices.rows[0], "id": "invoice-b"})
        store.rent_checkouts.rows.append({
            **original, "id": "newer", "token_hash": checkout._hash("b" * 32),
            "created_at": original["created_at"] + timedelta(seconds=1),
        })
        summary = await checkout.checkout(TOKEN, Response())
        assert [row["id"] for row in summary["invoices"]] == ["invoice-a"]
        with pytest.raises(HTTPException) as error:
            await checkout.start_payment(TOKEN, checkout.StartIn(method="mope", invoice_ids=["invoice-b"]), Response())
        assert error.value.status_code == 400
    asyncio.run(scenario())


def test_newly_discovered_invoice_does_not_override_another_checkout_reservation(store):
    async def scenario():
        await send()
        store.invoices.rows.append({
            **store.invoices.rows[0], "id": "invoice-b", "rent_checkout_reservation": "other-attempt",
        })
        with pytest.raises(HTTPException) as error:
            await checkout.start_payment(TOKEN, checkout.StartIn(method="mope", invoice_ids=["invoice-b"]), Response())
        assert error.value.status_code == 409
        assert store.invoices.rows[1]["rent_checkout_reservation"] == "other-attempt"
        assert store.rent_checkouts.rows[0]["status"] == "open"
        checkout.mope._create_request.assert_not_awaited()
    asyncio.run(scenario())


def test_latest_paid_link_can_continue_with_a_new_invoice(store):
    async def scenario():
        await send()
        link = store.rent_checkouts.rows[0]
        link.update({
            "status": "paid", "method": "mope", "provider_id": "provider-a", "attempt_id": "attempt-a",
            "payment_id": "payment-a", "receipt_number": "B001", "live_update_sent": True,
            "selected_invoice_ids": ["invoice-a"], "invoice_snapshot": [{"id": "invoice-a"}],
        })
        store.invoices.rows[0]["paid_amount"] = 100
        store.invoices.rows.append({**store.invoices.rows[0], "id": "invoice-b", "paid_amount": 0, "amount": 75})
        summary = await checkout.checkout(TOKEN, Response())
        assert summary["status"] == "paid" and summary["can_continue"] is True
        result = await checkout.continue_checkout(TOKEN, Response())
        assert result["status"] == "open" and result["amount"] == 75
        assert [row["id"] for row in result["invoices"]] == ["invoice-b"]
        assert store.rent_checkouts.rows[0]["completed_payments"][0]["payment_id"] == "payment-a"
    asyncio.run(scenario())


def test_latest_link_does_not_guess_unknown_balance_but_preserves_paid_receipt(store):
    async def scenario():
        await send()
        store.invoices.rows.append({**store.invoices.rows[0], "id": "unknown", "paid_amount": None})
        with pytest.raises(HTTPException) as error:
            await checkout.checkout(TOKEN, Response())
        assert error.value.status_code == 409
        link = store.rent_checkouts.rows[0]
        link.update({"status": "paid", "live_update_sent": True, "receipt_number": "B001"})
        summary = await checkout.checkout(TOKEN, Response())
        assert summary["status"] == "paid" and summary["receipt_number"] == "B001"
        assert summary["remaining_invoices_unavailable"] and not summary["can_continue"]
    asyncio.run(scenario())


@pytest.mark.parametrize("changes", [
    {"amount": float("nan")}, {"paid_amount": float("inf")}, {"amount": None},
])
def test_latest_link_rejects_invalid_invoice_balances(store, changes):
    asyncio.run(send())
    store.invoices.rows.append({**store.invoices.rows[0], "id": "invalid", **changes})
    with pytest.raises(HTTPException) as error:
        asyncio.run(checkout.checkout(TOKEN, Response()))
    assert error.value.status_code == 409
    assert "saldo" in error.value.detail


@pytest.mark.parametrize("change", ["missing", "archived", "other-company"])
def test_link_still_rejects_missing_archived_or_cross_company_tenant(store, change):
    asyncio.run(send())
    if change == "missing":
        store.tenants.rows.clear()
    elif change == "archived":
        store.tenants.rows[0]["status"] = "archived"
    else:
        store.tenants.rows[0]["company_id"] = "company-b"
    with pytest.raises(HTTPException) as unavailable:
        asyncio.run(checkout.checkout(TOKEN, Response()))
    assert unavailable.value.status_code == 410
    checkout.mope._create_request.assert_not_awaited()


def test_public_summary_exposes_only_requested_tenant_details_and_no_payment_secrets(store):
    asyncio.run(send())
    response = Response()
    result = asyncio.run(checkout.checkout(TOKEN, response))
    assert result["tenant_name"] == "Private tenant"
    assert result["apartment_numbers"] == ["A-101"]
    assert result["apartment_label"] == "Huidig appartement"
    assert "+5978123456" not in str(result)
    assert "tenant_id" not in result and "company_id" not in result
    assert response.headers["Cache-Control"] == "no-store"
    store.rent_checkouts.rows[0].update({"status": "paid", "receipt_number": "B001",
                                       "payment": {"client_secret": "fixture-secret"}})
    store.invoices.rows.clear()
    result = asyncio.run(checkout.checkout(TOKEN, Response()))
    assert result["receipt_number"] == "B001" and "payment" not in result


@pytest.mark.parametrize("pending", [False, True])
def test_checkout_shows_invoice_apartment_after_tenant_moves(store, pending):
    store.invoices.rows[0]["apartment_id"] = "previous-apartment"
    store.apartments.rows.append({"id": "previous-apartment", "company_id": "company-a", "number": "B-202"})
    asyncio.run(send())
    if pending:
        asyncio.run(start())
    result = asyncio.run(checkout.checkout(TOKEN, Response()))
    assert result["tenant_name"] == "Private tenant"
    assert result["apartment_numbers"] == ["B-202"]
    assert result["apartment_label"] == "Appartement"


def test_checkout_shows_all_invoice_apartments_without_guessing(store):
    store.invoices.rows[0]["apartment_id"] = "apartment-a"
    store.invoices.rows.append({**store.invoices.rows[0], "id": "invoice-b", "apartment_id": "apartment-b"})
    store.apartments.rows.append({"id": "apartment-b", "company_id": "company-a", "number": "B-202"})
    asyncio.run(checkout.send_checkout(checkout.CheckoutIn(invoice_ids=["invoice-a", "invoice-b"]), USER))
    result = asyncio.run(checkout.checkout(TOKEN, Response()))
    assert set(result["apartment_numbers"]) == {"A-101", "B-202"}
    assert result["apartment_label"] == "Appartementen"


def test_checkout_never_exposes_apartment_from_another_company(store):
    store.invoices.rows[0]["apartment_id"] = "foreign-apartment"
    store.apartments.rows.append({"id": "foreign-apartment", "company_id": "company-b", "number": "Private foreign"})
    asyncio.run(send())
    result = asyncio.run(checkout.checkout(TOKEN, Response()))
    assert result["apartment_numbers"] == []
    assert "Private foreign" not in str(result)


@pytest.mark.parametrize("paid_amount", [0, 40, 100])
def test_pending_uni5pay_shows_current_invoice_balance_and_hides_old_link_when_lower(store, paid_amount):
    asyncio.run(send())
    link = store.rent_checkouts.rows[0]
    link.update({
        "status": "pending", "method": "uni5pay_link", "provider_id": "provider-old", "amount_cents": 10000,
        "payment": {"url": "https://payment.uni5pay.sr/example", "mode": "test"},
    })
    store.invoices.rows[0]["paid_amount"] = paid_amount
    result = asyncio.run(checkout._summary(copy.deepcopy(link)))
    assert result["amount"] == 100
    assert result["invoices"][0]["remaining_amount"] == 100
    assert result["current_invoices"][0]["remaining_amount"] == 100 - paid_amount
    assert result["current_invoice_amount"] == 100 - paid_amount
    if paid_amount:
        assert result["payment_link_hidden_reason"] == "lower_balance"
        assert "url" not in result["payment"]
        assert result["can_start_new_payment"] is (paid_amount < 100)
    else:
        assert result["payment"]["url"] == "https://payment.uni5pay.sr/example"
        assert "payment_link_hidden_reason" not in result
        assert result["can_start_new_payment"] is True
    assert result["payment"]["mode"] == "test"
    assert link["status"] == "pending"


def test_pending_uni5pay_hides_old_link_when_invoice_balance_increases(store):
    asyncio.run(send())
    link = store.rent_checkouts.rows[0]
    link.update({
        "status": "pending", "method": "uni5pay_link", "provider_id": "provider-old", "amount_cents": 10000,
        "payment": {"url": "https://payment.uni5pay.sr/example"},
    })
    store.invoices.rows[0]["amount"] = 120
    result = asyncio.run(checkout._summary(copy.deepcopy(link)))
    assert result["current_invoice_amount"] == 120
    assert result["payment_link_hidden_reason"] == "balance_changed"
    assert "url" not in result["payment"]
    assert result["can_start_new_payment"] is True


@pytest.mark.parametrize("cash_amount,legacy", [(40, False), (100, False), (40, True)])
def test_cash_retires_uni5pay_and_keeps_same_checkout_for_remaining_balance(store, monkeypatch, cash_amount, legacy):
    async def scenario():
        checkout._methods.return_value = [{"id": "uni5pay_link", "label": "Uni5Pay+"}]
        monkeypatch.setattr(checkout.uni5pay, "_create_request", AsyncMock(return_value={
            "id": "provider-old", "payment_link": "https://payment.uni5pay.sr/old",
        }))
        await send()
        await start("uni5pay_link")
        link = store.rent_checkouts.rows[0]
        if legacy:
            store.invoices.rows[0]["rent_checkout_reservation"] = link["id"]
            link.pop("attempt_id")
        original_attempt = link.get("attempt_id") or link["id"]
        body = PaymentIn(tenant_id="tenant-a", amount=cash_amount, method="contant", currency="SRD",
                         invoice_ids=["invoice-a"], acknowledge_online_payment_risk=True,
                         cash_request_id="cash-request-retire")
        async with checkout.cash_payment_claims(body, "company-a"):
            store.invoices.rows[0]["paid_amount"] = cash_amount
            store.payments.rows.append({
                "id": "cash", "company_id": "company-a", "tenant_id": "tenant-a",
                "cash_request_id": body.cash_request_id, "status": "approved",
                "allocations": [{"invoice_id": "invoice-a", "amount": cash_amount}],
            })
        link = store.rent_checkouts.rows[0]
        assert link["status"] == "open"
        assert link["superseded_pending"] is True
        assert link["superseded_attempts"][0]["provider_id"] == "provider-old"
        assert link["superseded_attempts"][0]["reservation_id"] == original_attempt
        assert "provider_id" not in link and "payment" not in link
        assert store.invoices.rows[0]["rent_checkout_reservation"] == original_attempt
        summary = await checkout._summary(copy.deepcopy(link))
        assert summary["status"] == ("settled" if cash_amount == 100 else "open")
        assert summary["has_previous_uni5pay"] is True
        assert _deps.send_company_sms.await_count == 1
        with pytest.raises(HTTPException):
            async with checkout.cash_payment_claims(body, "company-a"):
                pytest.fail("A cash retry must not be booked again")
    asyncio.run(scenario())


@pytest.mark.parametrize("paid_amount", [0, 40])
def test_existing_uni5pay_can_be_retired_once_without_sending_sms(store, monkeypatch, paid_amount):
    async def scenario():
        checkout._methods.return_value = [{"id": "uni5pay_link", "label": "Uni5Pay+"}]
        monkeypatch.setattr(checkout.uni5pay, "_create_request", AsyncMock(return_value={
            "id": "provider-old", "payment_link": "https://payment.uni5pay.sr/old",
        }))
        checkout._provider_tx.return_value = {"status": "pending", "original_amount": "100.00", "currency": "SRD"}
        await send()
        await start("uni5pay_link")
        store.invoices.rows[0]["paid_amount"] = paid_amount
        result = await checkout.new_payment(TOKEN, Response())
        assert result["status"] == "open" and result["amount"] == 100 - paid_amount
        assert result["has_previous_uni5pay"]
        assert (await checkout.new_payment(TOKEN, Response()))["status"] == "open"
        assert len(store.rent_checkouts.rows[0]["superseded_attempts"]) == 1
        assert _deps.send_company_sms.await_count == 1
    asyncio.run(scenario())


@pytest.mark.parametrize("failure", ["provider", "settled"])
def test_new_payment_keeps_existing_attempt_when_unsafe(store, monkeypatch, failure):
    async def scenario():
        checkout._methods.return_value = [{"id": "uni5pay_link", "label": "Uni5Pay+"}]
        create = AsyncMock(return_value={"id": "provider-old", "payment_link": "https://payment.uni5pay.sr/old"})
        monkeypatch.setattr(checkout.uni5pay, "_create_request", create)
        await send()
        await start("uni5pay_link")
        if failure == "provider":
            checkout._provider_tx.side_effect = HTTPException(502, "Provider niet bereikbaar")
        else:
            checkout._provider_tx.return_value = {"status": "pending", "original_amount": "100.00", "currency": "SRD"}
            store.invoices.rows[0]["paid_amount"] = 100
        with pytest.raises(HTTPException) as error:
            await checkout.new_payment(TOKEN, Response())
        assert error.value.status_code == (502 if failure == "provider" else 409)
        link = store.rent_checkouts.rows[0]
        assert link["status"] == "pending" and link["provider_id"] == "provider-old"
        assert not link.get("superseded_attempts")
        assert create.await_count == 1
    asyncio.run(scenario())


@pytest.mark.parametrize("rate_limited", [False, True])
def test_new_payment_retires_unverifiable_uni5pay_attempt_without_losing_it(store, monkeypatch, rate_limited):
    async def scenario():
        checkout._methods.return_value = [{"id": "uni5pay_link", "label": "Uni5Pay+"}]
        create = AsyncMock(side_effect=[
            {"id": "provider-old", "payment_link": "https://payment.uni5pay.sr/old"},
            {"id": "provider-new", "payment_link": "https://payment.uni5pay.sr/new"},
        ])
        monkeypatch.setattr(checkout.uni5pay, "_create_request", create)
        await send()
        await start("uni5pay_link")
        error = (checkout.uni5pay.provider.ProviderRateLimited("HTTP 429") if rate_limited
                 else checkout.uni5pay.provider.ProviderUnavailable(502, "Provider tijdelijk niet bereikbaar"))
        checkout._provider_tx.side_effect = error
        monkeypatch.setattr(checkout, "_superseded_provider_tx", AsyncMock(
            side_effect=error))
        assert (await checkout.checkout(TOKEN, Response()))["status"] == "pending"
        assert (await checkout.new_payment(TOKEN, Response()))["status"] == "open"
        link = store.rent_checkouts.rows[0]
        assert link["superseded_pending"] and link["superseded_attempts"][0]["provider_id"] == "provider-old"
        assert (await start("uni5pay_link"))["status"] == "pending"
        assert link["provider_id"] == "provider-new"
        assert link["superseded_attempts"][0]["provider_id"] == "provider-old"

    asyncio.run(scenario())


@pytest.mark.parametrize("legacy", [False, True])
@pytest.mark.parametrize("failure", ["timeout", "provider-429"])
def test_unconfirmed_uni5pay_start_allows_retry_and_preserves_review(store, monkeypatch, legacy, failure):
    async def scenario():
        checkout._methods.return_value = [{"id": "uni5pay_link", "label": "Uni5Pay+"}]
        start_error = (TimeoutError("provider response missing") if failure == "timeout"
                       else checkout.uni5pay.provider.ProviderUnavailable(502, "Uni5Pay HTTP 429"))
        create = AsyncMock(side_effect=[
            start_error,
            {"id": "provider-new", "payment_link": "https://payment.uni5pay.sr/new"},
        ])
        monkeypatch.setattr(checkout.uni5pay, "_create_request", create)
        await send()
        with pytest.raises(HTTPException) as error:
            await start("uni5pay_link")
        assert error.value.status_code == 502
        link = store.rent_checkouts.rows[0]
        old_attempt = link["attempt_id"]
        old_order = link["provider_order_no"]
        assert create.await_args.kwargs["order_no"] == old_order
        if legacy:
            link.pop("review_reason")
            link.pop("provider_order_no")
        summary = await checkout.checkout(TOKEN, Response())
        assert summary["status"] == "review"
        assert summary["can_start_new_payment"]
        assert (await checkout.new_payment(TOKEN, Response()))["status"] == "open"
        archived = link["superseded_attempts"][0]
        assert archived["attempt_id"] == old_attempt
        assert archived["status"] == "review"
        history = next(row for row in store.online_rent_review_history.rows
                       if row["_id"]["claim_id"] == f"checkout-attempt:{old_attempt}")
        assert history["provider_reference"] == (None if legacy else old_order)
        assert history["amount_cents"] == 10000
        assert (await start("uni5pay_link"))["status"] == "pending"
        assert link["provider_id"] == "provider-new"
        assert link["superseded_attempts"][0] == archived
        assert create.await_count == 2
        assert not store.payments.rows

    asyncio.run(scenario())


def test_unconfirmed_uni5pay_start_stays_on_review_if_history_cannot_be_saved(store, monkeypatch):
    async def scenario():
        checkout._methods.return_value = [{"id": "uni5pay_link", "label": "Uni5Pay+"}]
        create = AsyncMock(side_effect=TimeoutError("provider response missing"))
        monkeypatch.setattr(checkout.uni5pay, "_create_request", create)
        await send()
        with pytest.raises(HTTPException):
            await start("uni5pay_link")
        link = store.rent_checkouts.rows[0]
        old_attempt = link["attempt_id"]
        monkeypatch.setattr(store.online_rent_review_history, "update_one",
                            AsyncMock(side_effect=RuntimeError("history unavailable")))
        with pytest.raises(RuntimeError, match="history unavailable"):
            await checkout.new_payment(TOKEN, Response())
        assert link["status"] == "review"
        assert link["attempt_id"] == old_attempt
        assert store.invoices.rows[0]["rent_checkout_reservation"] == old_attempt
        assert create.await_count == 1

    asyncio.run(scenario())


def test_legacy_link_can_retry_unconfirmed_uni5pay_start(store, monkeypatch):
    async def scenario():
        checkout._methods.return_value = [{"id": "uni5pay_link", "label": "Uni5Pay+"}]
        create = AsyncMock(return_value={"id": "provider-new", "payment_link": "https://payment.uni5pay.sr/new"})
        monkeypatch.setattr(checkout.uni5pay, "_create_request", create)
        checkout._provider_tx.return_value = {"status": "pending", "original_amount": "100.00", "currency": "SRD"}
        await send()
        source = store.rent_checkouts.rows[0]
        target = {
            **copy.deepcopy(source), "id": "personal", "token_hash": checkout._hash("b" * 32),
            "permanent_link": True, "status": "review", "review_reason": "provider_start_unconfirmed",
            "method": "uni5pay_link", "attempt_id": "old-attempt", "provider_order_no": "old-order",
            "selected_invoice_ids": ["invoice-a"], "legacy_initiator": source["id"],
        }
        source.update({"status": "transferred", "transfer_target": "personal"})
        store.rent_checkouts.rows.append(target)
        store.invoices.rows[0]["rent_checkout_reservation"] = "old-attempt"
        assert (await checkout.checkout(TOKEN, Response()))["can_start_new_payment"]
        assert (await checkout.new_payment(TOKEN, Response()))["status"] == "open"
        result = await checkout.start_payment(
            TOKEN, checkout.StartIn(method="uni5pay_link", invoice_ids=["invoice-a"]), Response(),
        )
        assert result["status"] == "pending"
        assert target["provider_id"] == "provider-new"
        assert target["superseded_attempts"][0]["attempt_id"] == "old-attempt"
        assert target["superseded_attempts"][0]["source_checkout_id"] == source["id"]
        assert source["status"] == "transferred"

    asyncio.run(scenario())


def test_expired_checkout_serializes_cash_against_earlier_request_without_warning(store, monkeypatch):
    async def scenario():
        checkout._methods.return_value = [{"id": "uni5pay_link", "label": "Uni5Pay+"}]
        monkeypatch.setattr(checkout.uni5pay, "_create_request", AsyncMock(return_value={
            "id": "provider-old", "payment_link": "https://payment.uni5pay.sr/old",
        }))
        await send()
        await start("uni5pay_link")
        link = copy.deepcopy(store.rent_checkouts.rows[0])
        await checkout._retire_uni5pay_attempt(link, "pending")
        store.rent_checkouts.rows[0].pop("permanent_link")
        store.rent_checkouts.rows[0]["expires_at"] = checkout._now() - timedelta(seconds=1)
        link = await checkout._expire_superseded_reservations(copy.deepcopy(store.rent_checkouts.rows[0]))
        assert link["superseded_reservations_released"]
        assert "rent_checkout_reservation" not in store.invoices.rows[0]
        body = PaymentIn(tenant_id="tenant-a", amount=40, method="contant", currency="SRD",
                         invoice_ids=["invoice-a"], cash_request_id="cash-request-expired")
        async with checkout.cash_payment_claims(body, "company-a") as reservations:
            assert reservations["invoice-a"].startswith("invoice-change:cash:")
            assert store.invoices.rows[0]["rent_checkout_reservation"] == reservations["invoice-a"]
            assert store.rent_checkouts.rows[0]["status"] == "cash_processing"
            assert (await checkout._sync_superseded(copy.deepcopy(store.rent_checkouts.rows[0])))["status"] == "cash_processing"
        assert store.rent_checkouts.rows[0]["status"] == "open"
        assert "rent_checkout_reservation" not in store.invoices.rows[0]
    asyncio.run(scenario())


def test_nonfinal_uni5pay_status_requires_review_instead_of_releasing(store, monkeypatch):
    async def scenario():
        checkout._methods.return_value = [{"id": "uni5pay_link", "label": "Uni5Pay+"}]
        monkeypatch.setattr(checkout.uni5pay, "_create_request", AsyncMock(return_value={
            "id": "provider-old", "payment_link": "https://payment.uni5pay.sr/old",
        }))
        checkout._provider_tx.return_value = {"status": "failed", "original_amount": "100.00", "currency": "SRD"}
        await send()
        await start("uni5pay_link")
        result = await checkout._sync(copy.deepcopy(store.rent_checkouts.rows[0]), force=True)
        assert result["status"] == "review"
        assert result["review_reason"] == "uni5pay_finality_unconfirmed"
        assert store.invoices.rows[0]["rent_checkout_reservation"] == result["attempt_id"]
    asyncio.run(scenario())


def test_nonfinal_uni5pay_review_can_be_replaced_without_losing_old_attempt(store, monkeypatch):
    async def scenario():
        checkout._methods.return_value = [{"id": "uni5pay_link", "label": "Uni5Pay+"}]
        create = AsyncMock(side_effect=[
            {"id": "provider-old", "payment_link": "https://payment.uni5pay.sr/old"},
            {"id": "provider-new", "payment_link": "https://payment.uni5pay.sr/new"},
        ])
        monkeypatch.setattr(checkout.uni5pay, "_create_request", create)
        monkeypatch.setattr(checkout, "_superseded_provider_tx", AsyncMock(return_value={
            "status": "pending", "original_amount": "100.00", "currency": "SRD",
        }))
        await send()
        await start("uni5pay_link")
        checkout._provider_tx.return_value = {"status": "failed", "original_amount": "100.00", "currency": "SRD"}
        review = await checkout._sync(copy.deepcopy(store.rent_checkouts.rows[0]), force=True)
        assert (await checkout._summary(review))["can_start_new_payment"] is True
        assert (await checkout.new_payment(TOKEN, Response()))["status"] == "open"
        link = store.rent_checkouts.rows[0]
        assert link["superseded_attempts"][0]["provider_id"] == "provider-old"
        assert link["superseded_attempts"][0]["review_reason"] == "uni5pay_finality_unconfirmed"
        assert "review_reason" not in link
        assert (await start("uni5pay_link"))["status"] == "pending"
        assert link["provider_id"] == "provider-new"
        assert link["superseded_attempts"][0]["status"] == "pending"
        assert create.await_count == 2
    asyncio.run(scenario())


@pytest.mark.parametrize("reason", ["cash_payment_unconfirmed", "superseded_payment_unconfirmed", None])
def test_other_review_reasons_do_not_allow_replacing_checkout(store, monkeypatch, reason):
    async def scenario():
        checkout._methods.return_value = [{"id": "uni5pay_link", "label": "Uni5Pay+"}]
        monkeypatch.setattr(checkout.uni5pay, "_create_request", AsyncMock(return_value={
            "id": "provider-old", "payment_link": "https://payment.uni5pay.sr/old",
        }))
        await send()
        await start("uni5pay_link")
        link = store.rent_checkouts.rows[0]
        link.update({"status": "review", "review_reason": reason})
        summary = await checkout.new_payment(TOKEN, Response())
        assert summary["status"] == "review"
        assert not summary.get("can_start_new_payment")
        assert link["provider_id"] == "provider-old"
        assert not link.get("superseded_attempts")
    asyncio.run(scenario())


def test_review_replacement_does_not_override_changed_reason(store, monkeypatch):
    async def scenario():
        checkout._methods.return_value = [{"id": "uni5pay_link", "label": "Uni5Pay+"}]
        monkeypatch.setattr(checkout.uni5pay, "_create_request", AsyncMock(return_value={
            "id": "provider-old", "payment_link": "https://payment.uni5pay.sr/old",
        }))
        await send()
        await start("uni5pay_link")
        link = store.rent_checkouts.rows[0]
        link.update({"status": "review", "review_reason": "uni5pay_finality_unconfirmed"})
        stale = copy.deepcopy(link)
        link["review_reason"] = "cash_payment_unconfirmed"
        with pytest.raises(HTTPException) as error:
            await checkout._retire_uni5pay_attempt(stale, "review")
        assert error.value.status_code == 409
        assert link["provider_id"] == "provider-old"
        assert not link.get("superseded_attempts")
    asyncio.run(scenario())


@pytest.mark.parametrize("balance", ["settled", "missing"])
def test_nonfinal_review_does_not_offer_replacement_without_open_invoice(store, monkeypatch, balance):
    async def scenario():
        checkout._methods.return_value = [{"id": "uni5pay_link", "label": "Uni5Pay+"}]
        monkeypatch.setattr(checkout.uni5pay, "_create_request", AsyncMock(return_value={
            "id": "provider-old", "payment_link": "https://payment.uni5pay.sr/old",
        }))
        await send()
        await start("uni5pay_link")
        link = store.rent_checkouts.rows[0]
        link.update({"status": "review", "review_reason": "uni5pay_finality_unconfirmed"})
        if balance == "settled":
            store.invoices.rows[0]["paid_amount"] = 100
        else:
            store.invoices.rows.clear()
        assert not (await checkout._summary(copy.deepcopy(link))).get("can_start_new_payment")
        with pytest.raises(HTTPException):
            await checkout.new_payment(TOKEN, Response())
        assert link["status"] == "review" and link["provider_id"] == "provider-old"
    asyncio.run(scenario())


def test_missing_cash_confirmation_keeps_uni5pay_checkout_on_review(store, monkeypatch):
    async def scenario():
        checkout._methods.return_value = [{"id": "uni5pay_link", "label": "Uni5Pay+"}]
        monkeypatch.setattr(checkout.uni5pay, "_create_request", AsyncMock(return_value={
            "id": "provider-old", "payment_link": "https://payment.uni5pay.sr/old",
        }))
        await send()
        await start("uni5pay_link")
        body = PaymentIn(tenant_id="tenant-a", amount=40, method="contant", currency="SRD",
                         invoice_ids=["invoice-a"], acknowledge_online_payment_risk=True,
                         cash_request_id="cash-request-unconfirmed")
        with pytest.raises(HTTPException) as error:
            async with checkout.cash_payment_claims(body, "company-a"):
                pass
        assert error.value.status_code == 502
        assert "Registreer niet opnieuw" in error.value.detail
        assert store.rent_checkouts.rows[0]["status"] == "review"
        assert store.rent_checkouts.rows[0]["provider_id"] == "provider-old"
    asyncio.run(scenario())


def test_new_payment_is_not_created_when_previous_provider_check_has_nontransient_error(store, monkeypatch):
    async def scenario():
        checkout._methods.return_value = [{"id": "uni5pay_link", "label": "Uni5Pay+"}]
        create = AsyncMock(return_value={"id": "provider-old", "payment_link": "https://payment.uni5pay.sr/old"})
        monkeypatch.setattr(checkout.uni5pay, "_create_request", create)
        monkeypatch.setattr(checkout, "_superseded_provider_tx", AsyncMock(
            side_effect=HTTPException(502, "Provider bevestigde de transactiegegevens niet")))
        await send()
        await start("uni5pay_link")
        store.invoices.rows[0]["paid_amount"] = 40
        await checkout._retire_uni5pay_attempt(copy.deepcopy(store.rent_checkouts.rows[0]), "pending")
        with pytest.raises(HTTPException) as error:
            await start("uni5pay_link")
        assert error.value.status_code == 502
        assert create.await_count == 1
        assert store.rent_checkouts.rows[0]["status"] == "open"
        assert store.rent_checkouts.rows[0]["superseded_pending"]
    asyncio.run(scenario())


@pytest.mark.parametrize("new_method", ["uni5pay_link", "mope"])
def test_new_payment_can_start_while_previous_provider_is_temporarily_unavailable(store, monkeypatch, new_method):
    async def scenario():
        checkout._methods.return_value = [
            {"id": "uni5pay_link", "label": "Uni5Pay+"}, {"id": "mope", "label": "Mopé"},
        ]
        create = AsyncMock(side_effect=[
            {"id": "provider-old", "payment_link": "https://payment.uni5pay.sr/old"},
            {"id": "provider-new", "payment_link": "https://payment.uni5pay.sr/new"},
        ])
        monkeypatch.setattr(checkout.uni5pay, "_create_request", create)
        old_status = AsyncMock(side_effect=checkout.uni5pay.provider.ProviderUnavailable(502, "Provider tijdelijk niet bereikbaar"))
        monkeypatch.setattr(checkout, "_superseded_provider_tx", old_status)
        await send()
        await start("uni5pay_link")
        store.invoices.rows[0]["paid_amount"] = 40
        await checkout._retire_uni5pay_attempt(copy.deepcopy(store.rent_checkouts.rows[0]), "pending")
        result = await start(new_method)
        link = store.rent_checkouts.rows[0]
        assert result["status"] == "pending"
        assert link["provider_id"] == ("provider-new" if new_method == "uni5pay_link" else "provider-a")
        assert link["superseded_pending"] and link["superseded_attempts"][0]["provider_id"] == "provider-old"
        assert create.await_count == (2 if new_method == "uni5pay_link" else 1)
        with pytest.raises(checkout.uni5pay.provider.ProviderUnavailable):
            await checkout._sync_superseded(copy.deepcopy(link))
        assert link["superseded_pending"]

    asyncio.run(scenario())


def test_failed_replacement_restores_only_original_reservations(store, monkeypatch):
    async def scenario():
        checkout._methods.return_value = [{"id": "uni5pay_link", "label": "Uni5Pay+"}]
        create = AsyncMock(return_value={"id": "provider-old", "payment_link": "https://payment.uni5pay.sr/old"})
        monkeypatch.setattr(checkout.uni5pay, "_create_request", create)
        monkeypatch.setattr(checkout, "_superseded_provider_tx", AsyncMock(return_value={
            "status": "pending", "original_amount": "100.00", "currency": "SRD",
        }))
        await send()
        store.invoices.rows.extend([
            {**store.invoices.rows[0], "id": "invoice-b", "amount": 20},
            {**store.invoices.rows[0], "id": "invoice-c", "amount": 30, "rent_checkout_reservation": "other"},
        ])
        store.rent_checkouts.rows[0]["invoice_ids"] = ["invoice-a", "invoice-b", "invoice-c"]
        await checkout.start_payment(TOKEN, checkout.StartIn(method="uni5pay_link", invoice_ids=["invoice-a"]), Response())
        old_attempt = store.rent_checkouts.rows[0]["attempt_id"]
        await checkout._retire_uni5pay_attempt(copy.deepcopy(store.rent_checkouts.rows[0]), "pending")
        with pytest.raises(HTTPException) as error:
            await checkout.start_payment(TOKEN, checkout.StartIn(
                method="uni5pay_link", invoice_ids=["invoice-a", "invoice-b", "invoice-c"],
                acknowledge_previous_payment=True,
            ), Response())
        assert error.value.status_code == 409
        assert "Neem contact op met uw verhuurder" in error.value.detail
        assert store.rent_checkouts.rows[0]["status"] == "open"
        assert store.invoices.rows[0]["rent_checkout_reservation"] == old_attempt
        assert "rent_checkout_reservation" not in store.invoices.rows[1]
        assert store.invoices.rows[2]["rent_checkout_reservation"] == "other"
        assert create.await_count == 1
    asyncio.run(scenario())


def test_admin_sees_and_refreshes_earlier_uni5pay_after_checkout_reopens(store, monkeypatch):
    async def scenario():
        checkout._methods.return_value = [{"id": "uni5pay_link", "label": "Uni5Pay+"}]
        monkeypatch.setattr(checkout.uni5pay, "_create_request", AsyncMock(return_value={
            "id": "provider-old", "payment_link": "https://payment.uni5pay.sr/old",
        }))
        old_provider = AsyncMock(return_value={"status": "pending", "original_amount": "100.00", "currency": "SRD"})
        monkeypatch.setattr(checkout, "_superseded_provider_tx", old_provider)
        store.kiosk_uni5pay_payments = Collection([{
            "id": "provider-old", "company_id": "company-a", "tenant_id": "tenant-a", "ext_order_no": "order-old",
        }])
        await send()
        await start("uni5pay_link")
        await checkout._retire_uni5pay_attempt(copy.deepcopy(store.rent_checkouts.rows[0]), "pending")
        result = await checkout.admin_active_checkouts(Response(), user=USER)
        assert len(result["items"]) == 1
        previous = result["items"][0]["previous_attempts"][0]
        assert previous["provider_reference"] == "provider-old"
        assert previous["uni5pay_order_no"] == "order-old"
        assert previous["status"] == "pending"
        assert "token_hash" not in str(result) and "payment.uni5pay.sr" not in str(result)
        refreshed = await checkout.admin_refresh_checkout(store.rent_checkouts.rows[0]["id"], user=USER)
        assert refreshed["status"] == "open"
        old_provider.assert_awaited_once()
    asyncio.run(scenario())


def test_pending_uni5pay_hides_link_if_current_invoices_unavailable(store):
    asyncio.run(send())
    link = store.rent_checkouts.rows[0]
    link.update({
        "status": "pending", "method": "uni5pay_link", "amount_cents": 10000,
        "payment": {"url": "https://payment.uni5pay.sr/example"},
    })
    store.invoices.rows.clear()
    result = asyncio.run(checkout._summary(copy.deepcopy(link)))
    assert result["payment_link_hidden_reason"] == "invoice_unavailable"
    assert "current_invoice_amount" not in result
    assert "url" not in result["payment"]
    assert result["status"] == "pending"


def test_pending_uni5pay_current_balance_uses_only_selected_invoices(store):
    asyncio.run(send())
    link = store.rent_checkouts.rows[0]
    link.update({
        "status": "pending", "method": "uni5pay_link", "amount_cents": 10000,
        "selected_invoice_ids": ["invoice-a"],
        "payment": {"url": "https://payment.uni5pay.sr/example"},
    })
    store.invoices.rows.append({**store.invoices.rows[0], "id": "invoice-b", "amount": 500})
    result = asyncio.run(checkout._summary(copy.deepcopy(link)))
    assert result["current_invoice_amount"] == 100
    assert [row["id"] for row in result["current_invoices"]] == ["invoice-a"]
    assert result["payment"]["url"] == "https://payment.uni5pay.sr/example"


def test_new_payment_remains_available_for_other_original_invoices(store):
    asyncio.run(send())
    link = store.rent_checkouts.rows[0]
    link.update({
        "status": "pending", "method": "uni5pay_link", "provider_id": "provider-old", "amount_cents": 10000,
        "invoice_ids": ["invoice-a", "invoice-b"], "selected_invoice_ids": ["invoice-a"],
        "payment": {"url": "https://payment.uni5pay.sr/example"},
    })
    store.invoices.rows[0]["paid_amount"] = 100
    store.invoices.rows.append({**store.invoices.rows[0], "id": "invoice-b", "amount": 50, "paid_amount": 0})
    result = asyncio.run(checkout._summary(copy.deepcopy(link)))
    assert result["current_invoice_amount"] == 0
    assert result["can_start_new_payment"] is True


def test_paid_receipt_details_use_only_the_scoped_payment_and_its_allocations(store):
    asyncio.run(send())
    store.rent_checkouts.rows[0].update({
        "status": "paid", "attempt_id": "attempt-a", "payment_id": "payment-a",
        "receipt_number": "B001", "method": "uni5pay_link", "provider_id": "private-provider-id",
    })
    store.payments.rows.append({
        "id": "payment-a", "company_id": "company-a", "tenant_id": "tenant-a",
        "rent_checkout_id": "attempt-a", "status": "approved", "apartment_id": "apartment-a",
        "allocations": [{"invoice_id": "invoice-a", "amount": 75},
                        {"invoice_id": "unrelated-invoice", "amount": 25}],
        "client_secret": "private-secret",
    })
    response = Response()
    result = asyncio.run(checkout.checkout(TOKEN, response))
    assert result["receipt_details"] == {
        "tenant_name": "Private tenant", "apartment_number": "A-101", "method": "Uni5Pay+",
    }
    assert result["invoices"][0]["paid_amount"] == 75
    assert "private-secret" not in str(result) and "private-provider-id" not in str(result)
    assert "+5978123456" not in str(result)
    assert response.headers["Cache-Control"] == "no-store"

    payment = store.payments.rows[0]
    for key, wrong in (("tenant_id", "different-tenant"), ("company_id", "different-company"),
                       ("rent_checkout_id", "different-attempt"), ("status", "pending")):
        original = payment[key]
        payment[key] = wrong
        result = asyncio.run(checkout.checkout(TOKEN, Response()))
        assert "apartment_number" not in result["receipt_details"]
        assert "paid_amount" not in result["invoices"][0]
        payment[key] = original

    store.apartments.rows[0]["company_id"] = "different-company"
    result = asyncio.run(checkout.checkout(TOKEN, Response()))
    assert "apartment_number" not in result["receipt_details"]
    assert result["invoices"][0]["paid_amount"] == 75


def test_receipt_details_are_not_returned_for_an_unconfirmed_payment(store):
    asyncio.run(send())
    result = asyncio.run(checkout.checkout(TOKEN, Response()))
    assert "receipt_details" not in result
    assert result["tenant_name"] == "Private tenant"


def test_start_uses_current_server_balance_and_resumes_one_request(store):
    asyncio.run(send())
    store.invoices.rows[0]["paid_amount"] = 20
    checkout._provider_tx.return_value["amount_cents"] = 8000
    first = asyncio.run(start())
    second = asyncio.run(start())
    assert first["amount"] == second["amount"] == 80
    assert first["status"] == second["status"] == "pending"
    checkout.mope._create_request.assert_awaited_once_with(
        "company-a", "tenant-a", 80.0, "SRD", "rent_checkout",
        return_url=f"https://app.example.test/huur/{TOKEN}",
    )
    _deps.book_rent_checkout.assert_not_awaited()
    _deps.broadcast_company_event.assert_not_awaited()


@pytest.mark.parametrize("ids", [["outside"], ["invoice-a", "invoice-a"]])
def test_checkout_rejects_invoice_selection_outside_link_or_duplicates(store, ids):
    asyncio.run(send())
    with pytest.raises(HTTPException):
        asyncio.run(checkout.start_payment(TOKEN, checkout.StartIn(method="mope", invoice_ids=ids), Response()))
    assert store.rent_checkouts.rows[0]["status"] == "open"
    checkout.mope._create_request.assert_not_awaited()


def test_selection_rechecks_balances_after_reservation(store, monkeypatch):
    asyncio.run(send())
    original = store.invoices.find_one_and_update

    async def reserve_then_change(query, update, **kwargs):
        result = await original(query, update, **kwargs)
        store.invoices.rows[0]["paid_amount"] = 20
        return result

    monkeypatch.setattr(store.invoices, "find_one_and_update", reserve_then_change)
    with pytest.raises(HTTPException, match="gewijzigd"):
        asyncio.run(start())
    assert store.rent_checkouts.rows[0]["status"] == "open"
    assert "rent_checkout_reservation" not in store.invoices.rows[0]
    checkout.mope._create_request.assert_not_awaited()


@pytest.mark.parametrize("change", ["missing", "currency", "paid"])
def test_changed_invoice_cannot_start_selected_payment(store, change):
    asyncio.run(send())
    if change == "missing":
        store.invoices.rows.clear()
    elif change == "currency":
        store.invoices.rows[0]["currency"] = "USD"
    else:
        store.invoices.rows[0]["paid_amount"] = 100
    with pytest.raises(HTTPException):
        asyncio.run(checkout.start_payment(TOKEN, checkout.StartIn(method="mope", invoice_ids=["invoice-a"]), Response()))
    assert store.rent_checkouts.rows[0]["status"] == "open"
    checkout.mope._create_request.assert_not_awaited()


def test_currency_change_after_provider_start_requires_review(store, monkeypatch):
    asyncio.run(send())
    asyncio.run(start())
    store.invoices.rows[0]["currency"] = "USD"
    book = server_function("_book_rent_checkout", {"db": store, "HTTPException": HTTPException})
    monkeypatch.setattr(_deps, "book_rent_checkout", AsyncMock(side_effect=book))
    checkout._provider_tx.return_value["status"] = "paid"
    with pytest.raises(HTTPException, match="controle"):
        asyncio.run(checkout._sync(copy.deepcopy(store.rent_checkouts.rows[0])))
    assert store.rent_checkouts.rows[0]["status"] == "review"
    assert store.invoices.rows[0]["rent_checkout_reservation"] == store.rent_checkouts.rows[0]["attempt_id"]
    assert not store.payments.rows


def test_concurrent_selections_start_only_one_provider_request(store):
    first = store.invoices.rows[0]
    store.invoices.rows.append({**first, "id": "invoice-b"})
    asyncio.run(checkout.send_checkout(checkout.CheckoutIn(invoice_ids=["invoice-a", "invoice-b"]), USER))

    async def scenario():
        started = asyncio.Event()
        finish = asyncio.Event()

        async def create(*args, **kwargs):
            started.set()
            await finish.wait()
            return {"payment_id": "provider-a", "url": "https://pay.example.test/a"}

        checkout.mope._create_request.side_effect = create
        first_call = asyncio.create_task(checkout.start_payment(
            TOKEN, checkout.StartIn(method="mope", invoice_ids=["invoice-a"]), Response(),
        ))
        await started.wait()
        other = await checkout.start_payment(TOKEN, checkout.StartIn(method="mope", invoice_ids=["invoice-b"]), Response())
        assert other["status"] == "creating"
        finish.set()
        assert (await first_call)["status"] == "pending"

    asyncio.run(scenario())
    checkout.mope._create_request.assert_awaited_once()
    assert first["rent_checkout_reservation"] == store.rent_checkouts.rows[0]["attempt_id"]
    assert "rent_checkout_reservation" not in store.invoices.rows[1]


def test_slow_provider_status_does_not_return_old_attempt_link(store):
    asyncio.run(send())
    asyncio.run(start())
    old_attempt = copy.deepcopy(store.rent_checkouts.rows[0])

    async def delayed_status(link):
        store.rent_checkouts.rows[0].update(
            attempt_id="new-attempt", provider_id="provider-b", payment={"url": "https://pay.example.test/b"},
        )
        return {"status": "pending", "amount_cents": 10000, "currency": "SRD"}

    checkout._provider_tx.side_effect = delayed_status
    result = asyncio.run(checkout._sync(old_attempt))
    assert result["attempt_id"] == "new-attempt"
    assert result["payment"]["url"] == "https://pay.example.test/b"


@pytest.mark.parametrize("status", ["pending", "processing", "review", "failed"])
def test_continue_never_reopens_unconfirmed_attempt(store, status):
    asyncio.run(send())
    asyncio.run(start())
    store.rent_checkouts.rows[0]["status"] = status
    result = asyncio.run(checkout.continue_checkout(TOKEN, Response()))
    assert result["status"] == status
    assert store.invoices.rows[0]["rent_checkout_reservation"] == store.rent_checkouts.rows[0]["attempt_id"]
    checkout.mope._create_request.assert_awaited_once()


def test_selected_payments_reuse_link_without_reusing_booking_identity(store, monkeypatch):
    first = store.invoices.rows[0]
    first.update(amount=40, period_month=11)
    store.invoices.rows.extend([
        {**first, "id": "invoice-b", "amount": 60, "period_month": 12},
        {**first, "id": "outside", "amount": 500},
    ])
    asyncio.run(checkout.send_checkout(checkout.CheckoutIn(invoice_ids=["invoice-a", "invoice-b"]), USER))
    ids = iter(["payment-a", "payment-b"])
    context = {
        "db": store, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
        "Optional": Optional, "List": List, "asyncio": asyncio,
        "_next_receipt_number": AsyncMock(side_effect=["B001", "B002"]), "new_id": lambda: next(ids),
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "_notify_tenant_payment": AsyncMock(), "_reconcile_power_after_payment": AsyncMock(),
        "_sync_plan_installments_with_invoice": AsyncMock(),
    }
    for function in ("_apply_payment_to_invoice", "_allocate_payment_to_invoices",
                     "_create_payment_doc", "_book_rent_checkout"):
        server_function(function, context)
    monkeypatch.setattr(_deps, "book_rent_checkout", AsyncMock(side_effect=context["_book_rent_checkout"]))
    checkout.mope._create_request.side_effect = [
        {"payment_id": "provider-a", "url": "https://pay.example.test/a"},
        {"payment_id": "provider-b", "url": "https://pay.example.test/b"},
    ]

    async def paid_provider(link):
        return {"status": "paid", "amount_cents": link["amount_cents"], "currency": "SRD"}

    checkout._provider_tx.side_effect = paid_provider
    result = asyncio.run(checkout.start_payment(TOKEN, checkout.StartIn(method="mope", invoice_ids=["invoice-b"]), Response()))
    assert result["amount"] == 60
    assert "rent_checkout_reservation" not in first
    assert store.invoices.rows[1]["rent_checkout_reservation"] == store.rent_checkouts.rows[0]["attempt_id"]
    old_pending = copy.deepcopy(store.rent_checkouts.rows[0])
    paid = asyncio.run(checkout._sync(copy.deepcopy(old_pending)))
    assert asyncio.run(checkout._summary(paid))["can_continue"] is True
    assert first["paid_amount"] == 0 and store.invoices.rows[1]["paid_amount"] == 60
    reopened = asyncio.run(checkout.continue_checkout(TOKEN, Response()))
    assert reopened["status"] == "open" and reopened["amount"] == 540
    assert {row["id"] for row in reopened["invoices"]} == {"invoice-a", "outside"}
    assert store.rent_checkouts.rows[0]["completed_payments"][0]["receipt_number"] == "B001"

    second = asyncio.run(checkout.start_payment(TOKEN, checkout.StartIn(method="mope", invoice_ids=["invoice-a"]), Response()))
    assert second["amount"] == 40
    current_attempt = store.rent_checkouts.rows[0]["attempt_id"]
    assert current_attempt != old_pending["attempt_id"]
    assert asyncio.run(checkout._sync(old_pending))["status"] == "pending"
    assert store.rent_checkouts.rows[0]["attempt_id"] == current_attempt
    assert first["rent_checkout_reservation"] == current_attempt
    asyncio.run(checkout._release_invoices(old_pending))
    assert first["rent_checkout_reservation"] == current_attempt
    final = asyncio.run(checkout._sync(copy.deepcopy(store.rent_checkouts.rows[0])))
    assert final["status"] == "paid"
    assert first["paid_amount"] == 40 and store.invoices.rows[2]["paid_amount"] == 0
    assert [payment["receipt_number"] for payment in store.payments.rows] == ["B001", "B002"]
    assert len({payment["rent_checkout_id"] for payment in store.payments.rows}) == 2
    assert all(payment["rent_checkout_link_id"] == "checkout-0" for payment in store.payments.rows)
    assert [payment["allocations"][0]["invoice_id"] for payment in store.payments.rows] == ["invoice-b", "invoice-a"]


def test_overlapping_links_cannot_start_second_provider_payment(store):
    asyncio.run(send())
    asyncio.run(start())
    second = {**store.rent_checkouts.rows[0], "id": "checkout-other", "status": "open",
              "token_hash": checkout._hash("b" * 32)}
    store.rent_checkouts.rows.append(second)
    with pytest.raises(HTTPException) as conflict:
        asyncio.run(checkout.start_payment("b" * 32, checkout.StartIn(method="mope"), Response()))
    assert conflict.value.status_code == 409
    checkout.mope._create_request.assert_awaited_once()
    assert store.invoices.rows[0]["rent_checkout_reservation"] == store.rent_checkouts.rows[0]["attempt_id"]


def test_previous_checkout_transfer_does_not_require_acknowledgement(store, monkeypatch):
    asyncio.run(send())
    monkeypatch.setattr(checkout, "_foreign_reservations", AsyncMock(return_value=["old-attempt"]))
    transfer = AsyncMock(side_effect=HTTPException(418, "transfer reached"))
    monkeypatch.setattr(checkout, "_transfer_expired_uni5pay", transfer)

    with pytest.raises(HTTPException) as error:
        asyncio.run(start())

    assert error.value.status_code == 418
    transfer.assert_awaited_once()


def test_uncertain_creation_blocks_retries(store):
    asyncio.run(send())
    checkout.mope._create_request.side_effect = TimeoutError()
    with pytest.raises(HTTPException, match="geen tweede betaling"):
        asyncio.run(start())
    result = asyncio.run(start())
    assert result["status"] == "review"
    checkout.mope._create_request.assert_awaited_once()


def test_late_provider_response_does_not_expose_link_after_checkout_enters_review(store):
    asyncio.run(send())

    async def delayed_provider(*args, **kwargs):
        store.rent_checkouts.rows[0]["status"] = "review"
        return {"payment_id": "provider-late", "url": "https://pay.example.test/late"}

    checkout.mope._create_request.side_effect = delayed_provider
    with pytest.raises(HTTPException, match="geen tweede betaling"):
        asyncio.run(start())

    link = store.rent_checkouts.rows[0]
    assert link["status"] == "review"
    assert link["provider_id"] == "provider-late"
    assert "payment" not in link
    assert store.invoices.rows[0]["rent_checkout_reservation"] == link["attempt_id"]
    result = asyncio.run(start())
    assert result["status"] == "review"
    assert "payment" not in result
    checkout.mope._create_request.assert_awaited_once()


def test_verified_payment_books_once_even_after_link_expires(store):
    asyncio.run(send())
    asyncio.run(start())
    store.rent_checkouts.rows[0].pop("permanent_link")
    store.rent_checkouts.rows[0]["expires_at"] = checkout._now() - checkout.timedelta(days=1)
    checkout._provider_tx.return_value["status"] = "paid"
    async def sync_twice():
        link = copy.deepcopy(store.rent_checkouts.rows[0])
        return await asyncio.gather(checkout._sync(link), checkout._sync(link))
    asyncio.run(sync_twice())
    assert store.rent_checkouts.rows[0]["status"] == "paid"
    assert store.rent_checkouts.rows[0]["receipt_number"] == "B001"
    assert "rent_checkout_reservation" not in store.invoices.rows[0]
    _deps.book_rent_checkout.assert_awaited_once()
    checkout.mope.consume_mope_payment.assert_awaited_once()
    _deps.broadcast_company_event.assert_awaited_once_with(
        "company-a", {"type": "change", "path": "/api/payments", "method": "POST"},
    )
    assert store.rent_checkouts.rows[0]["live_update_sent"] is True
    asyncio.run(checkout._sync(copy.deepcopy(store.rent_checkouts.rows[0])))
    _deps.broadcast_company_event.assert_awaited_once()


@pytest.mark.parametrize("change", [
    {"amount_cents": 1}, {"amount_cents": None}, {"currency": "USD"}, {"status": None},
])
def test_mismatched_provider_data_never_books(store, change):
    asyncio.run(send())
    asyncio.run(start())
    checkout._provider_tx.return_value.update({"status": "paid", **change})
    with pytest.raises(HTTPException, match="niet overeen"):
        asyncio.run(checkout._sync(store.rent_checkouts.rows[0]))
    assert store.rent_checkouts.rows[0]["status"] == "review"
    assert store.invoices.rows[0]["rent_checkout_reservation"] == store.rent_checkouts.rows[0]["attempt_id"]
    assert asyncio.run(start())["status"] == "review"
    _deps.book_rent_checkout.assert_not_awaited()
    checkout.mope.consume_mope_payment.assert_not_awaited()
    _deps.broadcast_company_event.assert_not_awaited()


def test_provider_connection_failure_keeps_pending_checkout_for_retry(store):
    asyncio.run(send())
    asyncio.run(start())
    checkout._provider_tx.side_effect = TimeoutError("provider unavailable")

    with pytest.raises(TimeoutError):
        asyncio.run(checkout._sync(store.rent_checkouts.rows[0]))

    assert store.rent_checkouts.rows[0]["status"] == "pending"
    assert store.invoices.rows[0]["rent_checkout_reservation"] == store.rent_checkouts.rows[0]["attempt_id"]
    _deps.book_rent_checkout.assert_not_awaited()


def test_stripe_verification_mismatch_marks_checkout_for_review(store):
    asyncio.run(send())
    asyncio.run(start())
    checkout._provider_tx.side_effect = checkout._ProviderMismatch(502, "Stripe mismatch")

    with pytest.raises(HTTPException, match="Betaal niet opnieuw"):
        asyncio.run(checkout._sync(store.rent_checkouts.rows[0]))

    assert store.rent_checkouts.rows[0]["status"] == "review"
    assert store.invoices.rows[0]["rent_checkout_reservation"] == store.rent_checkouts.rows[0]["attempt_id"]
    _deps.book_rent_checkout.assert_not_awaited()


def test_booking_failure_keeps_reservation_and_requires_review(store):
    asyncio.run(send())
    asyncio.run(start())
    checkout._provider_tx.return_value["status"] = "paid"
    _deps.book_rent_checkout.side_effect = RuntimeError("allocation unavailable")
    with pytest.raises(HTTPException, match="Betaal niet opnieuw"):
        asyncio.run(checkout._sync(store.rent_checkouts.rows[0]))
    assert store.rent_checkouts.rows[0]["status"] == "review"
    assert store.invoices.rows[0]["rent_checkout_reservation"] == store.rent_checkouts.rows[0]["attempt_id"]
    asyncio.run(start())
    _deps.book_rent_checkout.assert_awaited_once()
    _deps.broadcast_company_event.assert_not_awaited()


def test_cancelled_payment_releases_invoice_reservation(store):
    asyncio.run(send())
    asyncio.run(start())
    checkout._provider_tx.return_value["status"] = "cancelled"
    result = asyncio.run(checkout._sync(store.rent_checkouts.rows[0]))
    assert result["status"] == "failed"
    assert "rent_checkout_reservation" not in store.invoices.rows[0]
    _deps.book_rent_checkout.assert_not_awaited()
    _deps.broadcast_company_event.assert_not_awaited()


def test_confirmed_cancelled_payment_can_restart_on_same_permanent_link(store):
    async def scenario():
        await send()
        await start()
        checkout._provider_tx.return_value["status"] = "cancelled"
        failed = await checkout.checkout(TOKEN, Response())
        assert failed["status"] == "failed" and failed["can_retry"]
        result = await checkout.continue_checkout(TOKEN, Response())
        assert result["status"] == "open"
        assert store.rent_checkouts.rows[0]["token_hash"] == checkout._hash(TOKEN)
        assert "failure_confirmed" not in store.rent_checkouts.rows[0]
        assert "rent_checkout_reservation" not in store.invoices.rows[0]
        assert not _deps.book_rent_checkout.await_count
    asyncio.run(scenario())


def test_unconfirmed_payment_does_not_publish_a_live_update(store):
    asyncio.run(send())
    asyncio.run(start())
    result = asyncio.run(checkout._sync(copy.deepcopy(store.rent_checkouts.rows[0])))
    assert result["status"] == "pending"
    _deps.book_rent_checkout.assert_not_awaited()
    _deps.broadcast_company_event.assert_not_awaited()


def test_live_update_failure_retries_without_rebooking_or_reconsuming_payment(store):
    asyncio.run(send())
    asyncio.run(start())
    checkout._provider_tx.return_value["status"] = "paid"
    _deps.broadcast_company_event.side_effect = RuntimeError("event bus unavailable")
    result = asyncio.run(checkout._sync(copy.deepcopy(store.rent_checkouts.rows[0])))
    assert result["status"] == store.rent_checkouts.rows[0]["status"] == "paid"
    assert store.rent_checkouts.rows[0]["live_update_sent"] is False
    _deps.broadcast_company_event.side_effect = None
    store.rent_checkouts.rows[0]["last_checked"] = 0
    result = asyncio.run(checkout._sync(copy.deepcopy(store.rent_checkouts.rows[0])))
    assert result["live_update_sent"] is True
    assert _deps.broadcast_company_event.await_count == 2
    _deps.book_rent_checkout.assert_awaited_once()
    checkout.mope.consume_mope_payment.assert_awaited_once()
    checkout._provider_tx.assert_awaited_once()


def test_background_poll_books_without_browser_and_retries_unsent_live_update(store, monkeypatch):
    asyncio.run(send())
    asyncio.run(start())
    checkout._provider_tx.return_value["status"] = "paid"
    store.rent_checkouts.rows.append({
        **store.rent_checkouts.rows[0], "id": "paid-before-restart", "status": "paid", "last_checked": 0,
    })
    sleep = AsyncMock(side_effect=asyncio.CancelledError)
    monkeypatch.setattr(checkout.asyncio, "sleep", sleep)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(checkout.poll_pending())
    assert all(link["status"] == "paid" and link["live_update_sent"] for link in store.rent_checkouts.rows)
    assert _deps.broadcast_company_event.await_count == 2
    _deps.book_rent_checkout.assert_awaited_once()
    assert sleep.await_args.args[0] <= 5


def test_slow_or_failing_provider_does_not_block_other_checks_and_concurrency_is_bounded(store, monkeypatch):
    store.rent_checkouts.rows = [{"id": str(index), "status": "pending"} for index in range(8)]
    checked = []
    active = maximum = 0

    async def scenario():
        fast_started = asyncio.Event()

        async def sync(link):
            nonlocal active, maximum
            active += 1
            maximum = max(maximum, active)
            try:
                if link["id"] == "0":
                    await fast_started.wait()
                    raise RuntimeError("provider unavailable")
                fast_started.set()
                await REAL_SLEEP(0)
            finally:
                checked.append(link["id"])
                active -= 1

        monkeypatch.setattr(checkout, "_sync", sync)
        await asyncio.wait_for(checkout.poll_pending(), timeout=1)

    monkeypatch.setattr(checkout.asyncio, "sleep", AsyncMock(side_effect=asyncio.CancelledError))
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(scenario())
    assert set(checked) == {str(index) for index in range(8)}
    assert 1 < maximum <= 5


def test_methods_require_company_license_and_exclude_direct_qr(store, monkeypatch):
    monkeypatch.setattr(_deps, "company_has_plan_feature", AsyncMock(return_value=True))
    monkeypatch.setattr(checkout.cards, "_cfg_doc", AsyncMock(return_value={"stripe_config": {}}))
    monkeypatch.setattr(checkout.cards, "_active", lambda cfg: {"enabled": True, "methods": ["card", "ideal"], "mode": "test"})
    monkeypatch.setattr(checkout.mope, "_config", AsyncMock(return_value={}))
    monkeypatch.setattr(checkout.mope, "_active", lambda cfg: True)
    monkeypatch.setattr(checkout.uni5pay, "_config", AsyncMock(return_value={}))
    monkeypatch.setattr(checkout.uni5pay, "_active", lambda cfg: {"enabled": True, "mode": "test"})
    methods = asyncio.run(METHODS("company-a", "SRD"))
    assert {method["id"] for method in methods} == {"creditcard", "ideal", "mope", "uni5pay_link"}
    assert "uni5pay_link" not in {method["id"] for method in asyncio.run(METHODS("company-a", "EUR"))}
    assert "uni5pay_link" not in {method["id"] for method in asyncio.run(METHODS("company-a", "USD"))}
    _deps.company_has_plan_feature.return_value = False
    assert asyncio.run(METHODS("company-a", "SRD")) == []
    checkout.cards._cfg_doc.assert_awaited_with("company-a")


@pytest.mark.parametrize("method", ["creditcard", "ideal", "uni5pay_link"])
def test_online_methods_use_the_scoped_company_and_return_to_same_checkout(store, monkeypatch, method):
    asyncio.run(send())
    checkout._methods.return_value = [{"id": method}]
    if method == "uni5pay_link":
        create = AsyncMock(return_value={"id": "uni-a", "payment_link": "https://payment.uni5pay.sr/pay/fixture", "mode": "test"})
        monkeypatch.setattr(checkout.uni5pay, "_create_request", create)
    else:
        create = AsyncMock(return_value={"payment_intent_id": "pi_fixture", "client_secret": "fixture",
                                        "publishable_key": "pk_test_fixture", "amount_eur_cents": 250, "mode": "test"})
        monkeypatch.setattr(checkout.cards, "_create_intent", create)
    result = asyncio.run(start(method))
    args, kwargs = create.await_args
    assert args[0].tenant_id == "tenant-a" and args[0].amount == 100
    assert args[1] == "company-a"
    assert kwargs["return_url"] == f"https://app.example.test/huur/{TOKEN}"
    assert result["status"] == "pending"


@pytest.mark.parametrize("change", [
    {}, {"amount": 1}, {"currency": "usd"}, {"amount_received": 1}, {"livemode": True},
    {"metadata": {"company_id": "company-b", "tenant_id": "tenant-a"}},
    {"metadata": {"company_id": "company-a", "tenant_id": "tenant-b"}},
])
def test_stripe_verifies_original_mode_company_tenant_amount_and_currency(store, monkeypatch, change):
    link = {"method": "creditcard", "company_id": "company-a", "tenant_id": "tenant-a", "provider_id": "pi_fixture"}
    store.kiosk_stripe_payments.rows.append({
        "payment_intent_id": "pi_fixture", "company_id": "company-a", "tenant_id": "tenant-a",
        "mode": "test", "amount_eur_cents": 250, "amount": 100, "currency": "SRD",
    })
    monkeypatch.setattr(checkout.cards, "_cfg_doc", AsyncMock(return_value={
        "stripe_config": {"mode": "live", "test": {"secret_key": "sk_test_fixture"}, "live": {"secret_key": "sk_live_fixture"}},
    }))
    intent = SimpleNamespace(**{
        "id": "pi_fixture", "amount": 250, "currency": "eur", "livemode": False,
        "amount_received": 250, "status": "succeeded",
        "metadata": {"company_id": "company-a", "tenant_id": "tenant-a"}, **change,
    })
    retrieve = Mock(return_value=intent)
    monkeypatch.setattr(checkout.stripe.PaymentIntent, "retrieve", retrieve)
    if change:
        with pytest.raises(checkout._ProviderMismatch, match="transactiegegevens"):
            asyncio.run(PROVIDER_TX(link))
    else:
        assert asyncio.run(PROVIDER_TX(link))["status"] == "paid"
    retrieve.assert_called_once_with("pi_fixture", api_key="sk_test_fixture")


def server_function(name, namespace):
    namespace.setdefault("payment_audit", payment_audit)
    namespace.setdefault("deposit_audit", deposit_audit)
    namespace.setdefault("pos_payment_dispatch", pos_payment_dispatch)
    tree = ast.parse((Path(__file__).parents[1] / "server.py").read_text(encoding="utf-8-sig"))
    fn = next(node for node in tree.body
              if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node.name == name)
    fn.decorator_list = []
    exec(compile(ast.Module(body=[fn], type_ignores=[]), "server.py", "exec"), namespace)
    return namespace[name]


@pytest.fixture
def debt_store(store):
    store.tenants.rows[0].update({
        "status": "archived", "move_out_deposit_id": "departure-a",
        "outstanding_after_move_out": 100, "currency_at_move_out": "SRD",
    })
    store.invoices.rows[0].update({"status": "archived", "archived": True})
    return store


def send_debt():
    return asyncio.run(checkout.send_debt_checkout("tenant-a", USER))


def test_debt_sms_is_bound_to_departure_and_sending_does_not_collect_or_charge(debt_store):
    before = copy.deepcopy(debt_store.tenants.rows)
    result = send_debt()
    link = debt_store.rent_checkouts.rows[0]
    assert link["kind"] == "restschuld" and link["move_out_deposit_id"] == "departure-a"
    assert link["amount_cents"] == 10000 and link["invoice_ids"] == []
    assert result["ok"] and link["sms_status"] == "accepted"
    assert TOKEN not in str(link) and TOKEN not in str(result)
    assert _deps.send_company_sms.await_args.args[3].startswith("Beste Private tenant, Restschuld SRD 100.00.")
    assert debt_store.tenants.rows == before and not debt_store.payments.rows
    checkout.mope._create_request.assert_not_awaited()
    _deps.book_debt_checkout.assert_not_awaited()
    summary = asyncio.run(checkout.checkout(TOKEN, Response()))
    assert summary["kind"] == "restschuld" and summary["amount"] == 100
    assert summary["invoices"] == [] and summary["methods"]


def test_debt_checkout_uses_archived_apartment_not_current_occupant(debt_store):
    debt_store.tenants.rows[0].update({
        "apartment_id": None, "archived_apartment_id": "apartment-a",
        "archived_apartment_number": "Oud A-101",
    })
    debt_store.apartments.rows[0].update({"number": "Gewijzigd", "tenant_id": "new-tenant"})
    send_debt()
    result = asyncio.run(checkout.checkout(TOKEN, Response()))
    assert result["tenant_name"] == "Private tenant"
    assert result["apartment_numbers"] == ["Oud A-101"]
    assert result["apartment_label"] == "Voormalig appartement"


@pytest.mark.parametrize("change", [
    {"company_id": "another-company"}, {"status": "active"}, {"outstanding_after_move_out": 0},
    {"phone": None}, {"move_out_deposit_id": None}, {"debt_checkout_reservation": "existing-payment"},
])
def test_unavailable_debt_cannot_send_sms(debt_store, change):
    debt_store.tenants.rows[0].update(change)
    with pytest.raises(HTTPException):
        send_debt()
    _deps.send_company_sms.assert_not_awaited()
    assert not debt_store.rent_checkouts.rows


@pytest.mark.parametrize("user", [
    {"role": "admin", "company_id": "company-a", "staff": True},
    {"role": "tenant", "company_id": "company-a"}, {"role": "superadmin"},
])
def test_debt_sms_requires_authorized_nonstaff_company_user(debt_store, user):
    with pytest.raises(HTTPException) as error:
        asyncio.run(checkout.send_debt_checkout("tenant-a", user))
    assert error.value.status_code == 403
    _deps.send_company_sms.assert_not_awaited()


def test_debt_sms_requires_online_method_and_company_sms_configuration(debt_store):
    checkout._methods.return_value = []
    with pytest.raises(HTTPException, match="online betaalmethode"):
        send_debt()
    checkout._methods.return_value = [{"id": "mope"}]
    _deps.get_company_section.return_value = {"enabled": False}
    with pytest.raises(HTTPException, match="SMS-verzending"):
        send_debt()
    _deps.send_company_sms.assert_not_awaited()


def test_debt_sms_uncertain_delivery_is_not_reported_as_success(debt_store):
    _deps.send_company_sms.side_effect = TimeoutError()
    with pytest.raises(HTTPException, match="niet bevestigd"):
        send_debt()
    assert debt_store.rent_checkouts.rows[0]["sms_status"] == "unconfirmed"
    assert debt_store.tenants.rows[0]["outstanding_after_move_out"] == 100


@pytest.mark.parametrize("change", [
    {"status": "active"}, {"move_out_deposit_id": "another-departure"}, {"currency_at_move_out": "USD"},
    {"company_id": "another-company"},
])
def test_debt_link_cannot_be_reused_after_reactivation_or_new_departure(debt_store, change):
    send_debt()
    debt_store.tenants.rows[0].update(change)
    with pytest.raises(HTTPException) as error:
        asyncio.run(start())
    assert error.value.status_code == 410
    checkout.mope._create_request.assert_not_awaited()


def test_paid_or_written_off_debt_link_cannot_start_a_payment(debt_store):
    send_debt()
    debt_store.tenants.rows[0]["outstanding_after_move_out"] = 0
    summary = asyncio.run(checkout.checkout(TOKEN, Response()))
    assert summary["status"] == "settled" and summary["amount"] == 0
    with pytest.raises(HTTPException) as error:
        asyncio.run(start())
    assert error.value.status_code == 409
    checkout.mope._create_request.assert_not_awaited()


def test_multiple_debt_links_reserve_one_balance_and_only_book_once(debt_store, monkeypatch):
    send_debt()
    monkeypatch.setattr(checkout.secrets, "token_urlsafe", lambda size: "b" * 32)
    send_debt()
    assert asyncio.run(start())["status"] == "pending"
    assert debt_store.tenants.rows[0]["debt_checkout_reservation"] == "checkout-0"
    with pytest.raises(HTTPException) as duplicate:
        asyncio.run(checkout.start_payment("b" * 32, checkout.StartIn(method="mope"), Response()))
    assert duplicate.value.status_code == 409
    checkout.mope._create_request.assert_awaited_once()
    checkout._provider_tx.return_value["status"] = "paid"
    result = asyncio.run(checkout.checkout(TOKEN, Response()))
    assert result["status"] == "paid" and result["receipt_number"] == "B002"
    asyncio.run(checkout.checkout(TOKEN, Response()))
    _deps.book_debt_checkout.assert_awaited_once()
    _deps.book_rent_checkout.assert_not_awaited()
    # Debt booking verifies/consumes internally; the rent checkout must not consume again.
    checkout.mope.consume_mope_payment.assert_not_awaited()
    assert "debt_checkout_reservation" not in debt_store.tenants.rows[0]


def test_sms_payment_confirmation_clears_archived_debt_and_invoice_with_one_verified_payment(debt_store, monkeypatch):
    namespace = {
        "__name__": __name__, "db": debt_store, "BaseModel": BaseModel, "Field": checkout.Field,
        "Literal": Literal, "Optional": Optional,
        "HTTPException": HTTPException, "new_id": lambda: "payment-debt",
        "now_utc": checkout._now, "iso": lambda value: value.isoformat(),
        "_next_receipt_number": AsyncMock(return_value="B002"),
        "_company_mope_routes": checkout.mope, "_company_uni5pay_routes": checkout.uni5pay,
        "_company_stripe_routes": checkout.cards,
    }
    for name in ("SettleDebtIn", "_consume_archived_debt_payment", "_settle_archived_debt", "_book_debt_checkout"):
        server_function(name, namespace)
    monkeypatch.setattr(_deps, "book_debt_checkout", namespace["_book_debt_checkout"])
    send_debt()
    asyncio.run(start())
    assert debt_store.tenants.rows[0]["outstanding_after_move_out"] == 100
    assert not debt_store.payments.rows
    checkout._provider_tx.return_value["status"] = "paid"
    result = asyncio.run(checkout.checkout(TOKEN, Response()))
    assert result["status"] == "paid" and result["receipt_number"] == "B002"
    assert debt_store.tenants.rows[0]["outstanding_after_move_out"] == 0
    assert "debt_checkout_reservation" not in debt_store.tenants.rows[0]
    invoice = debt_store.invoices.rows[0]
    assert invoice["archived"] and invoice["status"] == "paid" and invoice["paid_amount"] == 100
    assert len(debt_store.payments.rows) == 1
    payment = debt_store.payments.rows[0]
    assert payment["kind"] == "restschuld" and payment["amount"] == 100 and payment["method"] == "mope"
    assert payment["rent_checkout_id"] == debt_store.rent_checkouts.rows[0]["id"]
    asyncio.run(checkout.checkout(TOKEN, Response()))
    assert len(debt_store.payments.rows) == 1
    checkout.mope.consume_mope_payment.assert_awaited_once()
    _deps.book_rent_checkout.assert_not_awaited()


@pytest.mark.parametrize("method", ["contant", "bank"])
def test_manual_debt_then_late_online_receipt_is_flagged_for_manual_refund(debt_store, monkeypatch, method):
    async def scenario():
        ids = iter(["cash-debt", "online-debt"])
        receipts = iter(["B001", "B002"])
        namespace = {
            "__name__": __name__, "db": debt_store, "BaseModel": BaseModel, "Field": checkout.Field,
            "Literal": Literal, "Optional": Optional, "HTTPException": HTTPException,
            "new_id": lambda: next(ids), "now_utc": checkout._now, "iso": lambda value: value.isoformat(),
            "_next_receipt_number": AsyncMock(side_effect=lambda: next(receipts)),
            "_company_mope_routes": checkout.mope, "_company_uni5pay_routes": checkout.uni5pay,
            "_company_stripe_routes": checkout.cards,
        }
        for name in ("SettleDebtIn", "_consume_archived_debt_payment", "_settle_archived_debt", "_book_debt_checkout"):
            server_function(name, namespace)
        monkeypatch.setattr(_deps, "book_debt_checkout", namespace["_book_debt_checkout"])
        await checkout.send_debt_checkout("tenant-a", USER)
        await start()
        body = namespace["SettleDebtIn"](
            method=method, cash_request_id="cash-debt-request-0001" if method == "contant" else None,
            expected_amount=100,
        )
        assert debt_store.tenants.rows[0]["outstanding_after_move_out"] == 100
        async with checkout.cash_debt_checkout_claim(body, "tenant-a", "company-a") as link:
            result = await namespace["_settle_archived_debt"](
                "tenant-a", body, "company-a", cash_checkout=link,
            )
        assert result["payment_id"] == "cash-debt"
        assert debt_store.tenants.rows[0]["outstanding_after_move_out"] == 0
        assert debt_store.tenants.rows[0]["debt_checkout_reservation"] == link["id"]
        assert "rent_checkout_id" not in debt_store.payments.rows[0]
        checkout._provider_tx.return_value["status"] = "paid"
        result = await checkout._sync(copy.deepcopy(debt_store.rent_checkouts.rows[0]), force=True)
        assert result["status"] == "paid"
        cash, online = debt_store.payments.rows
        assert cash["amount"] == 100 and online["amount"] == 100
        assert cash["method"] == method and cash["debt_checkout_id"] == link["id"]
        if method == "bank":
            assert "cash_request_id" not in cash
        assert online["duplicate_receipt_state"] == "review"
        assert online["duplicate_receipt_amount"] == 100
        assert not online.get("credit_remaining")
        assert debt_store.invoices.rows[0]["paid_amount"] == 100
        assert debt_store.tenants.rows[0]["outstanding_after_move_out"] == 0
        assert "debt_checkout_reservation" not in debt_store.tenants.rows[0]
        await checkout.confirm_duplicate_refund(
            online["id"], checkout.ConfirmDuplicateRefundIn(amount=100, currency="SRD"), USER,
        )
        assert online["duplicate_receipt_state"] == "refund_reported"
    asyncio.run(scenario())


@pytest.mark.parametrize("change", [
    {"debt_checkout_id": "other-checkout"}, {"amount": 99}, {"currency": "USD"},
])
def test_bank_debt_with_mismatched_receipt_requires_review(debt_store, monkeypatch, change):
    async def scenario():
        namespace = {
            "__name__": __name__, "db": debt_store, "BaseModel": BaseModel, "Field": checkout.Field,
            "Literal": Literal, "Optional": Optional, "HTTPException": HTTPException,
            "new_id": lambda: "bank-debt", "now_utc": checkout._now, "iso": lambda value: value.isoformat(),
            "_next_receipt_number": AsyncMock(return_value="B001"),
            "_company_mope_routes": checkout.mope, "_company_uni5pay_routes": checkout.uni5pay,
            "_company_stripe_routes": checkout.cards,
        }
        for name in ("SettleDebtIn", "_consume_archived_debt_payment", "_settle_archived_debt", "_book_debt_checkout"):
            server_function(name, namespace)
        monkeypatch.setattr(_deps, "book_debt_checkout", namespace["_book_debt_checkout"])
        await checkout.send_debt_checkout("tenant-a", USER)
        await start()
        body = namespace["SettleDebtIn"](method="bank", expected_amount=100)
        async with checkout.cash_debt_checkout_claim(body, "tenant-a", "company-a") as link:
            await namespace["_settle_archived_debt"]("tenant-a", body, "company-a", cash_checkout=link)
        debt_store.payments.rows[0].update(change)
        checkout._provider_tx.return_value["status"] = "paid"
        with pytest.raises(HTTPException):
            await checkout._sync(copy.deepcopy(debt_store.rent_checkouts.rows[0]), force=True)
        assert debt_store.rent_checkouts.rows[0]["status"] == "review"
        assert len(debt_store.payments.rows) == 1
        checkout.mope.consume_mope_payment.assert_not_awaited()

    asyncio.run(scenario())


@pytest.mark.parametrize("method", ["contant", "bank"])
def test_manual_debt_requires_current_amount(debt_store, method):
    async def scenario():
        await checkout.send_debt_checkout("tenant-a", USER)
        await start()
        body = SimpleNamespace(method=method, cash_request_id="cash-debt-request-0001" if method == "contant" else None,
                               expected_amount=99, acknowledge_online_payment_risk=True)
        with pytest.raises(HTTPException, match="gewijzigd"):
            async with checkout.cash_debt_checkout_claim(body, "tenant-a", "company-a"):
                pytest.fail("Changed amount must not be booked")
        assert debt_store.rent_checkouts.rows[0]["status"] == "pending"
        assert debt_store.tenants.rows[0]["debt_checkout_reservation"] == "checkout-0"
    asyncio.run(scenario())


def test_cash_debt_claim_blocks_inflight_online_booking(debt_store, monkeypatch):
    async def scenario():
        await checkout.send_debt_checkout("tenant-a", USER)
        await start()
        link = copy.deepcopy(debt_store.rent_checkouts.rows[0])
        started, release = asyncio.Event(), asyncio.Event()
        async def provider(_link):
            started.set()
            await release.wait()
            return {"status": "paid", "amount_cents": 10000, "currency": "SRD"}
        monkeypatch.setattr(checkout, "_provider_tx", provider)
        body = SimpleNamespace(method="contant", cash_request_id="cash-debt-request-0001",
                               expected_amount=100, acknowledge_online_payment_risk=True)
        online = asyncio.create_task(checkout._sync(link, force=True))
        await started.wait()
        async with checkout.cash_debt_checkout_claim(body, "tenant-a", "company-a"):
            release.set()
            assert (await online)["status"] == "cash_processing"
            _deps.book_debt_checkout.assert_not_awaited()
        assert debt_store.rent_checkouts.rows[0]["status"] == "pending"
    asyncio.run(scenario())


def test_cash_debt_exception_requires_review_and_keeps_reservation(debt_store):
    async def scenario():
        await checkout.send_debt_checkout("tenant-a", USER)
        await start()
        body = SimpleNamespace(method="contant", cash_request_id="cash-debt-request-0001",
                               expected_amount=100, acknowledge_online_payment_risk=True)
        with pytest.raises(RuntimeError):
            async with checkout.cash_debt_checkout_claim(body, "tenant-a", "company-a"):
                raise RuntimeError("cash booking interrupted")
        assert debt_store.rent_checkouts.rows[0]["status"] == "review"
        assert debt_store.tenants.rows[0]["debt_checkout_reservation"] == "checkout-0"
    asyncio.run(scenario())


def test_cash_debt_attempts_stripe_cancellation_after_recording(debt_store, monkeypatch):
    async def scenario():
        await checkout.send_debt_checkout("tenant-a", USER)
        await start()
        debt_store.rent_checkouts.rows[0]["method"] = "creditcard"
        cancel = AsyncMock()
        monkeypatch.setattr(checkout, "admin_cancel_checkout", cancel)
        body = SimpleNamespace(method="contant", cash_request_id="cash-debt-request-0001",
                               expected_amount=100, acknowledge_online_payment_risk=True)
        async with checkout.cash_debt_checkout_claim(body, "tenant-a", "company-a"):
            debt_store.payments.rows.append({
                "id": "cash-debt", "company_id": "company-a", "tenant_id": "tenant-a",
                "cash_request_id": body.cash_request_id, "kind": "restschuld", "status": "approved",
            })
        await asyncio.sleep(0)
        cancel.assert_awaited_once()
        assert cancel.await_args.args[1]["active_company_id"] == "company-a"
    asyncio.run(scenario())


def test_bank_debt_does_not_cancel_pending_stripe_attempt(debt_store, monkeypatch):
    async def scenario():
        await checkout.send_debt_checkout("tenant-a", USER)
        await start()
        debt_store.rent_checkouts.rows[0]["method"] = "creditcard"
        cancel = AsyncMock()
        monkeypatch.setattr(checkout, "admin_cancel_checkout", cancel)
        body = SimpleNamespace(method="bank", cash_request_id=None, expected_amount=100)
        async with checkout.cash_debt_checkout_claim(body, "tenant-a", "company-a"):
            pass
        await asyncio.sleep(0)
        cancel.assert_not_awaited()
        assert debt_store.rent_checkouts.rows[0]["status"] == "pending"
    asyncio.run(scenario())


def test_cash_debt_retries_are_blocked_after_online_checkout_closes(debt_store):
    debt_store.payments.rows.append({
        "id": "cash-debt", "company_id": "company-a", "cash_request_id": "cash-debt-request-0001",
    })
    body = SimpleNamespace(method="contant", cash_request_id="cash-debt-request-0001",
                           expected_amount=100, acknowledge_online_payment_risk=True)
    async def scenario():
        with pytest.raises(HTTPException, match="al geregistreerd"):
            async with checkout.cash_debt_checkout_claim(body, "tenant-a", "company-a"):
                pytest.fail("The same cash request must not be booked again")
    asyncio.run(scenario())


@pytest.mark.parametrize("status", ["cancelled", "failed"])
def test_failed_debt_provider_payment_releases_balance_without_booking(debt_store, status):
    send_debt()
    asyncio.run(start())
    checkout._provider_tx.return_value["status"] = status
    assert asyncio.run(checkout.checkout(TOKEN, Response()))["status"] == "failed"
    assert "debt_checkout_reservation" not in debt_store.tenants.rows[0]
    assert debt_store.tenants.rows[0]["outstanding_after_move_out"] == 100
    _deps.book_debt_checkout.assert_not_awaited()


def test_mope_local_expiry_requires_review_and_keeps_reservation(store):
    asyncio.run(send())
    asyncio.run(start())
    link = store.rent_checkouts.rows[0]
    checkout._provider_tx.return_value["status"] = "expired"
    assert asyncio.run(checkout.admin_refresh_checkout(link["id"], USER))["status"] == "review"
    assert link["review_reason"] == "mope_expiry_unconfirmed"
    assert store.invoices.rows[0]["rent_checkout_reservation"] == link["attempt_id"]


def test_uncertain_debt_booking_keeps_reservation_for_review_without_second_charge(debt_store):
    send_debt()
    asyncio.run(start())
    checkout._provider_tx.return_value["status"] = "paid"
    _deps.book_debt_checkout.side_effect = RuntimeError("booking unavailable")
    with pytest.raises(HTTPException, match="Betaal niet opnieuw"):
        asyncio.run(checkout.checkout(TOKEN, Response()))
    assert debt_store.rent_checkouts.rows[0]["status"] == "review"
    assert debt_store.tenants.rows[0]["debt_checkout_reservation"] == "checkout-0"
    assert asyncio.run(start())["status"] == "review"
    checkout.mope._create_request.assert_awaited_once()


@pytest.mark.parametrize("month", [1, 12])
def test_demo_seed_and_every_reset_restore_both_departures_without_sms_or_cash_refund(month):
    class SeedDB(dict):
        def __missing__(self, key):
            self[key] = Collection()
            return self[key]

        def __getattr__(self, key):
            return self[key]

    db = SeedDB()
    now = datetime(2026, month, 4, tzinfo=timezone.utc)
    namespace = {
        "db": db, "uuid": uuid, "new_id": lambda: str(uuid.uuid4()),
        "now_utc": lambda: now, "iso": lambda value: value.isoformat(),
        "timedelta": timedelta, "hash_password": lambda value: "fixture-hash",
        "_MONTHS_NL": ["", "jan", "feb", "mrt", "apr", "mei", "jun", "jul", "aug", "sep", "okt", "nov", "dec"],
        "_UNPAID_STATUSES": {"open", "partial", "pending_payment"},
        "List": List, "Optional": Optional,
    }
    for name in (
        "_settle_deposit", "_seed_demo_data", "_seed_demo_departures", "_allocate_payment_to_invoices",
        "_apply_payment_to_invoice", "_sync_plan_installments_with_invoice", "_demo_reset_tick",
    ):
        server_function(name, namespace)
    cid = "demo-company-fixed-uuid-00000000000"
    db.tenants.rows.append({"id": "foreign", "company_id": "foreign-company"})
    asyncio.run(namespace["_seed_demo_data"](cid))
    for iteration in range(3):
        archived = [t for t in db.tenants.rows if t.get("status") == "archived"]
        assert {t["name"]: t["outstanding_after_move_out"] for t in archived} == {
            "Roy van der Berg": 1000, "Dennis Linger": 9000,
        }
        for tenant in archived:
            apartment = next(a for a in db.apartments.rows if a["id"] == tenant["archived_apartment_id"])
            assert apartment["status"] == "vacant" and apartment["tenant_id"] is None
            contract = next(c for c in db.contracts.rows if c["tenant_id"] == tenant["id"])
            assert contract["status"] == "ended" and not contract["active"]
            deposit = next(d for d in db.deposits.rows if d["id"] == tenant["move_out_deposit_id"])
            assert deposit["status"] == "partial" and deposit["amount_due"] == tenant["outstanding_after_move_out"]
            assert deposit["refund_amount"] == 0
            rows = [i for i in db.invoices.rows if i["tenant_id"] == tenant["id"]]
            assert all(i["archived"] and i["status"] in {"paid", "archived"} for i in rows)
            remaining_rent = sum(i["amount"] - i["paid_amount"] for i in rows)
            assert remaining_rent == (0 if tenant["name"] == "Roy van der Berg" else 9000)
        assert len(db.tenants.rows) == 21
        assert all(i.get("company_id") == cid for i in db.payment_plan_installments.rows)
        roy = next(t for t in archived if t["name"] == "Roy van der Berg")
        plan = next(p for p in db.payment_plans.rows if p["tenant_id"] == roy["id"])
        assert plan["status"] == "completed" and plan["paid_installments"] == 2
        assert not [k for k in db.kasgeld.rows if k.get("category") == "borg"]
        if iteration < 2:
            db.rent_checkouts.rows.append({"id": "old-link", "company_id": cid})
            asyncio.run(namespace["_demo_reset_tick"]())
            assert not db.rent_checkouts.rows


def reminder_function(store):
    store.company_settings = Collection()
    send_plain = AsyncMock()
    namespace = {
        "db": store, "HTTPException": HTTPException, "Body": Body, "Depends": Depends,
        "get_current_user": lambda: USER, "scope": lambda user: {"company_id": user["company_id"]},
        "company_id_of": _deps.company_id_of, "now_utc": checkout._now,
        "_classify_invoice_bucket": lambda month, year, *args, **kwargs: "future" if year == 2027 else "current",
        "_messente_or_400": AsyncMock(return_value={}), "_brand_name_of": AsyncMock(return_value="Landlord A"),
        "_tenant_sms_identity": AsyncMock(return_value="Private tenant"),
        "_messente_send": send_plain, "whatsapp_variables": lambda *args: {}, "_public_url": lambda path: path,
        "Decimal": Decimal, "InvalidOperation": InvalidOperation,
    }
    return server_function("tenant_payment_reminder", namespace), send_plain


def test_sms_reminder_adds_one_scoped_checkout_for_only_due_open_invoices(store):
    first = store.invoices.rows[0]
    store.invoices.rows.extend([
        {**first, "id": "future", "period_year": 2027},
        {**first, "id": "paid", "status": "paid", "paid_amount": 100},
        {**first, "id": "foreign", "company_id": "company-b"},
    ])
    reminder, plain = reminder_function(store)
    result = asyncio.run(reminder("tenant-a", {
        "channel": "sms", "include_payment_link": True, "message": "Graag betalen.",
    }, USER))
    assert result["sent"] is True and result["count"] == 1
    assert store.rent_checkouts.rows[0]["invoice_ids"] == ["invoice-a"]
    _deps.send_company_sms.assert_awaited_once()
    sent = _deps.send_company_sms.await_args
    assert sent.args[2] == "+5978123456"
    assert sent.args[3].startswith("Beste Private tenant, Graag betalen.\nHuurbetaling SRD 100.00.")
    assert f"/huur/{TOKEN}" in sent.args[3]
    assert sent.args[4] == "Betalingsherinnering" and sent.kwargs["max_segments"] == 2
    plain.assert_not_awaited()
    checkout.mope._create_request.assert_not_awaited()


@pytest.mark.parametrize("include_link", [None, False])
def test_plain_or_legacy_reminder_keeps_existing_sms_behavior(store, include_link):
    reminder, plain = reminder_function(store)
    body = {"channel": "sms"}
    if include_link is not None:
        body["include_payment_link"] = include_link
    result = asyncio.run(reminder("tenant-a", body, USER))
    assert result["sent"] is True
    plain.assert_awaited_once()
    assert plain.await_args.args[3] == "Herinnering voor Private tenant: 1 openstaande factuur, totaal SRD 100.00."
    _deps.send_company_sms.assert_not_awaited()
    assert store.rent_checkouts.rows == []


def test_reminder_without_online_methods_does_not_send_a_linkless_success(store):
    reminder, plain = reminder_function(store)
    checkout._methods.return_value = []
    with pytest.raises(HTTPException, match="online betaalmethode"):
        asyncio.run(reminder("tenant-a", {"channel": "sms", "include_payment_link": True}, USER))
    plain.assert_not_awaited()
    _deps.send_company_sms.assert_not_awaited()


def test_reminder_link_covers_all_sixty_invoices_without_truncation(store):
    template = store.invoices.rows[0]
    store.invoices.rows = [{**template, "id": f"invoice-{index}"} for index in range(60)]
    reminder, _ = reminder_function(store)
    result = asyncio.run(reminder("tenant-a", {"channel": "sms", "include_payment_link": True}, USER))
    assert result["count"] == 60
    link = store.rent_checkouts.rows[0]
    assert len(link["invoice_ids"]) == len(link["invoice_snapshot"]) == 60
    assert len(asyncio.run(checkout._invoices(link["invoice_ids"], "company-a", "tenant-a"))) == 60


def test_overlong_reminder_text_fails_before_sending_or_storing_checkout(store):
    reminder, _ = reminder_function(store)
    with pytest.raises(HTTPException) as error:
        asyncio.run(reminder("tenant-a", {
            "channel": "sms", "include_payment_link": True, "message": "x" * 300,
        }, USER))
    assert error.value.status_code == 400
    _deps.send_company_sms.assert_not_awaited()
    assert store.rent_checkouts.rows == []


@pytest.mark.parametrize("remaining,allocated,duplicate", [(100, 100, 0), (20, 20, 80), (0, 0, 100)])
def test_booking_preserves_selection_and_flags_duplicate_receipt(store, remaining, allocated, duplicate):
    asyncio.run(send())
    store.invoices.rows[0]["paid_amount"] = 100 - remaining
    link = {**store.rent_checkouts.rows[0], "method": "mope", "provider_id": "provider-a"}
    async def create(body, **kwargs):
        assert body.invoice_ids == ["invoice-a"] and body.amount == 100
        assert body.mope_payment_request_id == "provider-a"
        assert kwargs["company_id"] == "company-a"
        assert kwargs["bank_statement_metadata"]["rent_checkout_overpayment_review"] is True
        payment = {"id": "payment-a", "receipt_number": "B001", "company_id": "company-a",
                   "allocations": [{"amount": allocated}], "duplicate_receipt_amount": duplicate}
        await store.payments.insert_one(payment)
        return payment
    book = server_function("_book_rent_checkout", {
        "db": store, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
        "_create_payment_doc": create,
    })
    assert asyncio.run(book(link))["receipt_number"] == "B001"


@pytest.mark.parametrize("allocated,duplicate", [(100, 0), (80, 20), (0, 100)])
def test_checkout_overpayment_is_reviewed_without_credit(store, allocated, duplicate):
    async def allocate(_ids, _amount, *, payment_id, **_kwargs):
        if allocated:
            await store.payments.update_one({"id": payment_id}, {"$push": {"allocations": {"amount": allocated}}})
        return allocated

    create = server_function("_create_payment_doc", {
        "Optional": Optional, "PaymentIn": PaymentIn, "db": store, "HTTPException": HTTPException,
        "_next_receipt_number": AsyncMock(return_value="B001"), "new_id": lambda: "payment-a",
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now, "asyncio": asyncio,
        "_allocate_payment_to_invoices": allocate,
        "_notify_tenant_payment": AsyncMock(), "_reconcile_power_after_payment": AsyncMock(),
    })
    asyncio.run(create(PaymentIn(tenant_id="tenant-a", amount=100, currency="SRD",
                                method="mope", invoice_ids=["invoice-a"]), company_id="company-a",
                       bank_statement_metadata={"rent_checkout_overpayment_review": True}))
    payment = store.payments.rows[0]
    assert payment.get("credit_remaining", 0) == 0
    assert payment.get("duplicate_receipt_amount", 0) == duplicate
    assert payment.get("duplicate_receipt_state") == ("review" if duplicate else None)


def test_booking_does_not_report_success_for_silently_failed_allocations(store):
    asyncio.run(send())
    book = server_function("_book_rent_checkout", {
        "db": store, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
        "_create_payment_doc": AsyncMock(return_value={"id": "payment-a", "receipt_number": "B001"}),
    })
    with pytest.raises(HTTPException, match="niet volledig"):
        asyncio.run(book({**store.rent_checkouts.rows[0], "method": "mope", "provider_id": "provider-a"}))


def test_explicit_paid_invoices_never_create_a_different_invoice(store):
    store.invoices.rows[0].update({"status": "paid", "paid_amount": 100})
    store.apartments = SimpleNamespace(find_one=AsyncMock(return_value={"rent_amount": 500}))
    create = server_function("_create_payment_doc", {
        "Optional": Optional, "PaymentIn": PaymentIn, "db": store, "HTTPException": HTTPException,
        "_next_receipt_number": AsyncMock(return_value="B001"), "new_id": lambda: "payment-a",
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now, "asyncio": asyncio,
        "_notify_tenant_payment": AsyncMock(), "_reconcile_power_after_payment": AsyncMock(),
        "_allocate_payment_to_invoices": AsyncMock(return_value=0),
    })
    asyncio.run(create(PaymentIn(tenant_id="tenant-a", amount=100, currency="SRD",
                                method="mope", invoice_ids=["invoice-a"]), company_id="company-a"))
    store.apartments.find_one.assert_not_awaited()
    assert len(store.invoices.rows) == 1
    assert store.payments.rows[0]["credit_remaining"] == 100


@pytest.mark.parametrize("ids,currency,status", [
    ([], "SRD", 400),
    (["invoice-a", "invoice-a"], "SRD", 400),
    (["missing"], "SRD", 404),
    (["invoice-a"], "EUR", 400),
])
def test_tenant_invoice_selection_rejects_invalid_or_foreign_invoices(store, ids, currency, status):
    validate = server_function("_validate_tenant_payment_invoices", {"db": store, "HTTPException": HTTPException})
    with pytest.raises(HTTPException) as error:
        asyncio.run(validate(ids, {"id": "tenant-a", "company_id": "company-a"}, currency))
    assert error.value.status_code == status
    with pytest.raises(HTTPException) as foreign:
        asyncio.run(validate(["invoice-a"], {"id": "other-tenant", "company_id": "company-a"}, "SRD"))
    assert foreign.value.status_code == 404


@pytest.mark.parametrize("paid_before_approval,expected_credit", [(False, 0), (True, 60)])
def test_tenant_pending_payment_approval_allocates_only_selected_invoices(store, paid_before_approval, expected_credit):
    first = store.invoices.rows[0]
    first.update({"id": "unselected", "amount": 100, "period_month": 1})
    store.invoices.rows.extend([
        {**first, "id": "invoice-b", "amount": 40, "period_month": 2},
        {**first, "id": "invoice-c", "amount": 60, "period_month": 3,
         "paid_amount": 60 if paid_before_approval else 0,
         "status": "paid" if paid_before_approval else "open"},
    ])
    payment = {
        "id": "payment-a", "company_id": "company-a", "tenant_id": "tenant-a",
        "status": "approving", "category": "huur", "method": "pin", "currency": "SRD",
        "amount": 100, "invoice_ids": ["invoice-b", "invoice-c"], "receipt_number": "B001",
    }
    store.payments.rows.append(copy.deepcopy(payment))
    context = {
        "db": store, "Optional": Optional, "List": List, "asyncio": asyncio,
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "_notify_tenant_payment": AsyncMock(), "_reconcile_power_after_payment": AsyncMock(),
        "_sync_plan_installments_with_invoice": AsyncMock(),
        "_enrich_payment": AsyncMock(side_effect=lambda p: p),
    }
    for function in ("_apply_payment_to_invoice", "_allocate_payment_to_invoices", "_approve_claimed"):
        server_function(function, context)
    asyncio.run(context["_approve_claimed"](payment, None, "admin", "Beheerder", None))
    result = store.payments.rows[0]
    assert result["status"] == "approved"
    assert result.get("credit_remaining", 0) == expected_credit
    assert sum(a["amount"] for a in result["allocations"]) + expected_credit == 100
    assert {a["invoice_id"] for a in result["allocations"]} <= {"invoice-b", "invoice-c"}
    assert store.invoices.rows[0]["paid_amount"] == 0


def test_tenant_pending_payment_does_not_approve_untracked_allocation(store):
    payment = {
        "id": "payment-a", "company_id": "company-a", "tenant_id": "tenant-a",
        "status": "approving", "category": "huur", "method": "pin", "currency": "SRD",
        "amount": 100, "invoice_ids": ["invoice-a"],
    }
    store.payments.rows.append(copy.deepcopy(payment))
    approve = server_function("_approve_claimed", {
        "db": store, "HTTPException": HTTPException, "iso": lambda date: date.isoformat(),
        "now_utc": checkout._now, "_allocate_payment_to_invoices": AsyncMock(return_value=100),
    })
    with pytest.raises(HTTPException, match="onvolledig"):
        asyncio.run(approve(payment, None, "admin", "Beheerder", None))
    assert store.payments.rows[0]["status"] == "approving"


def test_pending_duplicate_counts_only_approved_receipts_for_same_invoice_and_company(store):
    store.payments.rows.extend([
        {"company_id": "company-a", "tenant_id": "tenant-a", "status": "approved", "currency": "SRD",
         "method": "mope", "rent_checkout_id": "attempt-a",
         "allocations": [{"invoice_id": "invoice-a", "amount": 30}]},
        {"company_id": "company-a", "tenant_id": "tenant-a", "status": "approved", "currency": "SRD",
         "method": "mope", "payment_claim_id": "attempt-a", "allocations": [{"invoice_id": "other", "amount": 50}]},
        {"company_id": "other-company", "tenant_id": "tenant-a", "status": "approved", "currency": "SRD",
         "method": "mope", "rent_checkout_id": "attempt-a", "allocations": [{"invoice_id": "invoice-a", "amount": 80}]},
        {"company_id": "company-a", "tenant_id": "tenant-a", "status": "allocation_review", "currency": "SRD",
         "method": "mope", "rent_checkout_id": "attempt-a", "allocations": [{"invoice_id": "invoice-a", "amount": 80}]},
        {"company_id": "company-a", "tenant_id": "tenant-a", "status": "approved", "currency": "SRD",
         "method": "contant", "payment_claim_id": "attempt-a",
         "allocations": [{"invoice_id": "invoice-a", "amount": 70}]},
    ])
    find_duplicate = server_function("_pending_online_duplicate_amount", {"db": store})
    payment = {"company_id": "company-a", "tenant_id": "tenant-a", "currency": "SRD",
               "pending_online_reservations": {"invoice-a": "attempt-a"}}
    assert asyncio.run(find_duplicate(payment, 100)) == 30
    assert asyncio.run(find_duplicate(payment, 10)) == 10


def test_pending_duplicate_counts_matching_replaced_attempts_once(store):
    store.payments.rows.extend([
        {"company_id": "company-a", "tenant_id": "tenant-a", "status": "approved", "currency": "SRD",
         "method": "uni5pay_link", "rent_checkout_id": "old-a", "payment_claim_id": "current",
         "allocations": [{"invoice_id": "invoice-a", "amount": 30}]},
        {"company_id": "company-a", "tenant_id": "tenant-a", "status": "approved", "currency": "SRD",
         "method": "uni5pay_link", "rent_checkout_id": "old-b",
         "allocations": [{"invoice_id": "invoice-a", "amount": 20}, {"invoice_id": "other", "amount": 90}]},
        {"company_id": "company-a", "tenant_id": "tenant-a", "status": "approved", "currency": "USD",
         "method": "uni5pay_link", "rent_checkout_id": "old-a",
         "allocations": [{"invoice_id": "invoice-a", "amount": 100}]},
        {"company_id": "company-a", "tenant_id": "tenant-a", "status": "allocation_review", "currency": "SRD",
         "method": "uni5pay_link", "rent_checkout_id": "old-a",
         "allocations": [{"invoice_id": "invoice-a", "amount": 100}]},
    ])
    find_duplicate = server_function("_pending_online_duplicate_amount", {"db": store})
    payment = {"company_id": "company-a", "tenant_id": "tenant-a", "currency": "SRD",
               "pending_online_reservations": {"invoice-a": "current"},
               "pending_online_attempts": {"invoice-a": ["old-a", "old-b", "old-a"]}}
    assert asyncio.run(find_duplicate(payment, 100)) == 50
    assert asyncio.run(find_duplicate(payment, 40)) == 40


def test_pending_duplicate_counts_later_online_receipts_only_with_matching_evidence(store):
    common = {"company_id": "company-a", "tenant_id": "tenant-a", "status": "approved",
              "currency": "SRD", "method": "mope"}
    store.payments.rows.extend([
        {**common, "rent_checkout_id": "new", "created_at": "2026-03-01T12:01:00+00:00",
         "allocations": [{"invoice_id": "invoice-a", "amount": 30}]},
        {**common, "payment_claim_id": "plan", "category": "betalingsregeling",
         "paid_at": "2026-03-01T12:02:00+00:00", "allocations": [{"invoice_id": "invoice-a", "amount": 20}]},
        {**common, "rent_checkout_id": "zone", "created_at": "2026-03-01T07:01:00-05:00",
         "allocations": [{"invoice_id": "invoice-a", "amount": 10}]},
        {**common, "rent_checkout_id": "older", "created_at": "2026-03-01T11:59:00+00:00",
         "allocations": [{"invoice_id": "invoice-a", "amount": 100}]},
        {**common, "rent_checkout_id": "same", "created_at": "2026-03-01T12:00:00+00:00",
         "allocations": [{"invoice_id": "invoice-a", "amount": 100}]},
        {**common, "rent_checkout_id": "other-invoice", "created_at": "2026-03-01T12:01:00+00:00",
         "allocations": [{"invoice_id": "other", "amount": 100}]},
        {**common, "created_at": "2026-03-01T12:01:00+00:00",
         "allocations": [{"invoice_id": "invoice-a", "amount": 100}]},
        {**common, "rent_checkout_id": "other-tenant", "tenant_id": "other",
         "created_at": "2026-03-01T12:01:00+00:00", "allocations": [{"invoice_id": "invoice-a", "amount": 100}]},
    ])
    find_duplicate = server_function("_pending_online_duplicate_amount", {"db": store})
    payment = {"company_id": "company-a", "tenant_id": "tenant-a", "currency": "SRD",
               "invoice_ids": ["invoice-a"], "created_at": "2026-03-01T12:00:00+00:00"}
    assert asyncio.run(find_duplicate(payment, 100)) == 60
    assert asyncio.run(find_duplicate(payment, 40)) == 40
    for timestamp in (None, "invalid", "2026-03-01T12:00:00"):
        assert asyncio.run(find_duplicate({**payment, "created_at": timestamp}, 100)) == 0


@pytest.mark.parametrize(("method", "via"), [("bank", None), ("bank", "ocr"), ("pin", None)])
def test_unallocated_advance_without_target_becomes_credit_on_approval(store, method, via):
    payment = {
        "id": "advance", "company_id": "company-a", "tenant_id": "tenant-a",
        "status": "pending_approval", "category": "vooruitbetaling", "method": method,
        "currency": "SRD", "amount": 100, "receipt_number": "B001",
    }
    store.payments.rows.append(payment)
    context = {
        "db": store, "HTTPException": HTTPException, "math": math, "asyncio": asyncio,
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "_notify_tenant_payment": AsyncMock(), "_reconcile_power_after_payment": AsyncMock(),
        "_enrich_payment": AsyncMock(side_effect=lambda p: p),
    }
    for function in ("_approve_claimed", "_approve_payment_core"):
        server_function(function, context)
    asyncio.run(context["_approve_payment_core"]({"id": "advance"}, None, "admin", "Beheer", via=via))
    result = store.payments.rows[0]
    assert result["status"] == "approved"
    assert result["credit_remaining"] == 100
    assert result["credit_applied_at"] is None
    assert not result.get("allocations")


@pytest.mark.parametrize("invoice_ids", [None, []])
def test_ocr_approval_of_unallocated_advance_uses_shared_approval(store, invoice_ids):
    store.payments.rows.append({
        "id": "advance", "company_id": "company-a", "tenant_id": "tenant-a",
        "status": "pending_approval", "category": "vooruitbetaling", "method": "bank",
        "currency": "SRD", "amount": 100, "invoice_ids": invoice_ids,
    })
    approve = AsyncMock()
    context = {
        "db": store, "Optional": Optional, "HTTPException": HTTPException,
        "_ocr_bank_statement": AsyncMock(return_value={"amount": 100, "currency": "SRD"}),
        "_ocr_match_ok": lambda *args, **kwargs: (True, []), "_approve_payment_core": approve,
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
    }
    ocr = server_function("_ocr_and_auto_approve_payment", context)
    asyncio.run(ocr(payment_id="advance", statement_id="statement", expected_amount=100,
                    expected_currency="SRD", tenant_name="Huurder", company_id="company-a"))
    approve.assert_awaited_once_with(
        {"id": "advance", "method": "bank", "category": "vooruitbetaling", "invoice_ids": invoice_ids,
         "invoice_id": None, "period_month": None, "period_year": None},
        None, "ocr", "OCR auto-approve", via="ocr",
    )
    assert store.payments.rows[0]["auto_approved"] is True


@pytest.mark.parametrize("old_state", [
    {"allocations": [{"invoice_id": "invoice-a", "amount": 20}]},
    {"credit_remaining": 20},
    {"credit_application_claim": "previous-claim"},
    {"pending_online_attempts": {"invoice-a": ["attempt"]}},
    {"amount": 0},
])
def test_unallocated_advance_with_uncertain_history_requires_review(store, old_state):
    payment = {
        "id": "advance", "company_id": "company-a", "tenant_id": "tenant-a",
        "status": "pending_approval", "category": "vooruitbetaling", "method": "bank",
        "currency": "SRD", "amount": 100, **old_state,
    }
    store.payments.rows.append(payment)
    context = {
        "db": store, "HTTPException": HTTPException, "math": math, "asyncio": asyncio,
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
    }
    for function in ("_approve_claimed", "_approve_payment_core"):
        server_function(function, context)
    with pytest.raises(HTTPException) as error:
        asyncio.run(context["_approve_payment_core"]({"id": "advance"}, None, "admin", "Beheer"))
    assert error.value.status_code == 409
    result = store.payments.rows[0]
    assert result["status"] == "allocation_review"
    for key, value in old_state.items():
        assert result[key] == value
    if "credit_remaining" not in old_state:
        assert "credit_remaining" not in result


def test_ocr_never_approves_pin_advance(store):
    store.payments.rows.append({
        "id": "advance", "company_id": "company-a", "tenant_id": "tenant-a",
        "status": "pending_approval", "category": "vooruitbetaling", "method": "pin",
        "currency": "SRD", "amount": 100,
    })
    approve = AsyncMock()
    context = {
        "db": store, "Optional": Optional, "HTTPException": HTTPException,
        "_ocr_bank_statement": AsyncMock(return_value={"amount": 100, "currency": "SRD"}),
        "_ocr_match_ok": lambda *args, **kwargs: (True, []), "_approve_payment_core": approve,
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
    }
    ocr = server_function("_ocr_and_auto_approve_payment", context)
    asyncio.run(ocr(payment_id="advance", statement_id="statement", expected_amount=100,
                    expected_currency="SRD", tenant_name="Huurder", company_id="company-a"))
    approve.assert_not_awaited()
    assert store.payments.rows[0]["status"] == "pending_approval"


@pytest.mark.parametrize("change", [
    {"currency": "USD"}, {"status": "paid", "paid_amount": 100}, {"status": "cancelled"},
    {"archived": True}, {"amount": 0}, {"paid_amount": None}, {"kind": "servicekosten"},
])
def test_period_advance_does_not_infer_unusable_invoice(store, change):
    store.invoices.rows.append({
        "_id": "document", "id": "invoice", "company_id": "company-a", "tenant_id": "tenant-a",
        "currency": "SRD", "status": "open", "amount": 100, "paid_amount": 0,
        "period_month": 3, "period_year": 2027, **change,
    })
    find = server_function("_pending_advance_period_invoice", {"db": store, "math": math})
    assert asyncio.run(find({"id": "tenant-a", "company_id": "company-a"}, "SRD", 3, 2027)) is None


def test_period_advance_inference_requires_unique_scoped_invoice(store):
    invoice = {
        "_id": "document", "id": "invoice", "company_id": "company-a", "tenant_id": "tenant-a",
        "currency": "SRD", "status": "open", "amount": 100, "paid_amount": 0,
        "period_month": 3, "period_year": 2027,
    }
    store.invoices.rows.extend([invoice, {**invoice, "_id": "other", "company_id": "other"}])
    find = server_function("_pending_advance_period_invoice", {"db": store, "math": math})
    tenant = {"id": "tenant-a", "company_id": "company-a"}
    result = asyncio.run(find(tenant, "SRD", 3, 2027))
    assert result["id"] == "invoice" and result["document_id"] == "document"
    assert result["invoice_guard"]["period_month"] == 3
    store.invoices.rows.append({**invoice, "_id": "duplicate", "id": "other-invoice"})
    assert asyncio.run(find(tenant, "SRD", 3, 2027)) is None


@pytest.mark.parametrize("change", [
    {"period_month": 4}, {"currency": "USD"}, {"_id": "replacement"},
    {"archived": True}, {"status": "cancelled"},
])
def test_approval_of_inferred_advance_checks_target_still_matches(store, change):
    store.invoices.rows.append({
        "_id": "document", "id": "invoice", "company_id": "company-a", "tenant_id": "tenant-a",
        "currency": "SRD", "status": "open", "amount": 100, "paid_amount": 0,
        "period_month": 3, "period_year": 2027, **change,
    })
    payment = {
        "id": "advance", "company_id": "company-a", "tenant_id": "tenant-a",
        "status": "pending_approval", "category": "vooruitbetaling", "method": "bank",
        "currency": "SRD", "amount": 100, "period_month": 3, "period_year": 2027,
        "invoice_ids": ["invoice"], "invoice_selection_source": "period",
        "period_invoice_document_id": "document",
    }
    context = {
        "db": store, "HTTPException": HTTPException, "math": math,
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
    }
    server_function("_pending_advance_period_invoice", context)
    approve = server_function("_approve_claimed", context)
    with pytest.raises(HTTPException) as error:
        asyncio.run(approve(payment, None, "admin", "Beheer", None))
    assert error.value.status_code == 409
    assert not store.invoices.rows[0].get("allocations")


@pytest.mark.parametrize(("method", "via"), [("bank", None), ("bank", "ocr"), ("pin", None)])
@pytest.mark.parametrize("target", [
    {"period_month": 3, "period_year": 2027},
    {"period_month": 3},
    {"invoice_id": "old-invoice"},
])
def test_targeted_advance_without_selection_is_not_silently_approved(store, method, via, target):
    store.payments.rows.append({
        "id": "advance", "company_id": "company-a", "tenant_id": "tenant-a",
        "status": "pending_approval", "category": "vooruitbetaling", "method": method,
        "currency": "SRD", "amount": 100, **target,
    })
    context = {
        "db": store, "HTTPException": HTTPException, "math": math, "asyncio": asyncio,
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "_notify_tenant_payment": AsyncMock(), "_reconcile_power_after_payment": AsyncMock(),
        "_enrich_payment": AsyncMock(side_effect=lambda p: p),
    }
    for function in ("_approve_claimed", "_approve_payment_core"):
        server_function(function, context)
    with pytest.raises(HTTPException) as error:
        asyncio.run(context["_approve_payment_core"]({"id": "advance"}, None, "admin", "Beheer", via=via))
    assert error.value.status_code == 409
    result = store.payments.rows[0]
    assert result["status"] == "allocation_review"
    assert result["allocation_review_reason"] == "advance_target_unallocated"
    assert "credit_remaining" not in result and not result.get("allocations")


def test_ocr_advance_with_target_uses_safe_approval_route(store):
    store.payments.rows.append({
        "id": "advance", "company_id": "company-a", "tenant_id": "tenant-a",
        "status": "pending_approval", "category": "vooruitbetaling", "method": "bank",
        "currency": "SRD", "amount": 100, "period_month": 3, "period_year": 2027,
    })
    approve = AsyncMock(side_effect=HTTPException(409, "Vooruitbetaling vereist controle."))
    context = {
        "db": store, "Optional": Optional, "HTTPException": HTTPException,
        "_ocr_bank_statement": AsyncMock(return_value={"amount": 100, "currency": "SRD"}),
        "_ocr_match_ok": lambda *args, **kwargs: (True, []), "_approve_payment_core": approve,
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
    }
    ocr = server_function("_ocr_and_auto_approve_payment", context)
    with pytest.raises(HTTPException) as error:
        asyncio.run(ocr(payment_id="advance", statement_id="statement", expected_amount=100,
                        expected_currency="SRD", tenant_name="Huurder", company_id="company-a"))
    assert error.value.status_code == 409
    approve.assert_awaited_once()
    assert not store.payments.rows[0].get("auto_approved")


def test_online_selected_payment_with_untracked_allocation_is_saved_for_review(store):
    create = server_function("_create_payment_doc", {
        "Optional": Optional, "PaymentIn": PaymentIn, "db": store, "HTTPException": HTTPException,
        "_next_receipt_number": AsyncMock(return_value="B001"), "new_id": lambda: "payment-a",
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now, "asyncio": asyncio,
        "_allocate_payment_to_invoices": AsyncMock(return_value=100),
    })
    with pytest.raises(HTTPException, match="onvolledig"):
        asyncio.run(create(PaymentIn(tenant_id="tenant-a", amount=100, currency="SRD",
                                    method="mope", invoice_ids=["invoice-a"]), company_id="company-a"))
    assert store.payments.rows[0]["status"] == "allocation_review"
    assert store.payments.rows[0]["invoice_ids"] == ["invoice-a"]


def test_new_cash_payment_is_rejected_before_creation_when_invoice_reserved(store):
    store.invoices.rows[0]["rent_checkout_reservation"] = "checkout-a"
    create = server_function("_create_payment_doc", {
        "Optional": Optional, "PaymentIn": PaymentIn, "db": store, "HTTPException": HTTPException,
        "_next_receipt_number": AsyncMock(return_value="B001"), "new_id": lambda: "payment-a",
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now, "asyncio": asyncio,
    })
    with pytest.raises(HTTPException, match="online betaling"):
        asyncio.run(create(PaymentIn(tenant_id="tenant-a", amount=100, currency="SRD",
                                    method="contant", invoice_ids=["invoice-a"]), company_id="company-a"))
    assert not store.payments.rows


def test_pending_plan_approval_does_not_succeed_with_incomplete_allocation(store):
    store.payment_plans = Collection([{"id": "plan-a", "invoice_ids": ["invoice-a"]}])
    store.payment_plan_installments = Collection([
        {"id": "term-1", "plan_id": "plan-a", "sequence": 1, "status": "pending_payment"},
    ])
    store.payments.rows.append({
        "id": "payment-a", "tenant_id": "tenant-a", "company_id": "company-a",
        "status": "pending_approval", "category": "betalingsregeling", "amount": 100,
        "metadata": {"plan_id": "plan-a", "installment_seq": 1},
    })
    context = {
        "db": store, "HTTPException": HTTPException, "iso": lambda date: date.isoformat(),
        "now_utc": checkout._now, "_allocate_payment_to_invoices": AsyncMock(return_value=50),
    }
    server_function("_approve_claimed", context)
    approve = server_function("_approve_payment_core", context)
    with pytest.raises(HTTPException, match="controle"):
        asyncio.run(approve({"id": "payment-a"}, None, "admin", "Beheerder"))
    assert store.payments.rows[0]["status"] == "allocation_review"
    assert store.payment_plan_installments.rows[0]["status"] == "pending_payment"


def test_review_payments_are_visible_but_excluded_from_payment_totals(store):
    from models import PaymentOut

    common = {"tenant_id": "tenant-a", "company_id": "company-a", "currency": "SRD",
              "method": "contant", "category": "huur", "paid_at": "2026-01-15T12:00:00Z",
              "receipt_number": "B001"}
    store.payments.rows.extend([
        {**common, "id": "approved", "amount": 50, "status": "approved"},
        {**common, "id": "review", "amount": 100, "status": "allocation_review"},
    ])

    def aggregate(pipeline):
        selected = [row for row in store.payments.rows if matches(row, pipeline[0]["$match"])]
        return Cursor([{"sum": sum(row["amount"] for row in selected)}])

    async def cached(_name, _user, compute, *_args):
        return await compute()

    store.payments.aggregate = aggregate
    context = {
        "db": store, "asyncio": asyncio, "Depends": Depends, "get_current_user": lambda: None,
        "scope": lambda _user: {"company_id": "company-a"}, "_list_cached": cached,
        "_enrich_payments_bulk": AsyncMock(side_effect=lambda rows: rows), "PaymentOut": PaymentOut,
    }
    paged = server_function("list_payments_paged", context)
    result = asyncio.run(paged("2026-01-01", "2026-02-01", "2026-01-01", user=USER))
    assert {row["id"] for row in result["items"]} == {"approved", "review"}
    assert result["summary"]["monthSum"] == 50
    assert result["summary"]["todaySum"] == 50


def test_invoice_allocation_applies_partial_payments_and_fees_without_losing_cents(store):
    invoice = store.invoices.rows[0]
    invoice.update(amount=100, amount_due=120, paid_amount=90, status="partial")
    store.payments.rows.extend([{"id": "p1"}, {"id": "p2"}])
    context = {
        "db": store, "Optional": Optional, "List": List,
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "_sync_plan_installments_with_invoice": AsyncMock(),
    }
    server_function("_apply_payment_to_invoice", context)
    allocate = server_function("_allocate_payment_to_invoices", context)
    assert asyncio.run(allocate(["invoice-a"], 15, "p1")) == 15
    assert invoice["paid_amount"] == 105 and invoice["status"] == "partial"
    assert asyncio.run(allocate(["invoice-a"], 15, "p2")) == 15
    assert invoice["paid_amount"] == 120 and invoice["status"] == "paid"
    assert sum(p["allocations"][0]["amount"] for p in store.payments.rows) == 30


def test_concurrent_invoice_allocations_do_not_overwrite_each_other(store):
    store.payments.rows.extend([{"id": "p1"}, {"id": "p2"}])
    context = {
        "db": store, "Optional": Optional, "HTTPException": HTTPException,
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "_sync_plan_installments_with_invoice": AsyncMock(),
    }
    apply = server_function("_apply_payment_to_invoice", context)
    original_find = store.invoices.find_one

    async def scenario():
        both_read = asyncio.Event()
        count = 0

        async def synchronized_find(*args, **kwargs):
            nonlocal count
            row = await original_find(*args, **kwargs)
            count += 1
            if count == 2:
                both_read.set()
            await both_read.wait()
            return row

        store.invoices.find_one = synchronized_find
        results = await asyncio.gather(
            apply("invoice-a", 30, payment_id="p1"),
            apply("invoice-a", 40, payment_id="p2"),
            return_exceptions=True,
        )
        assert sum(isinstance(result, HTTPException) for result in results) == 1
        assert store.invoices.rows[0]["paid_amount"] in (30, 40)
        assert sum(len(payment.get("allocations", [])) for payment in store.payments.rows) == 1

    asyncio.run(scenario())


def test_invoice_reservation_blocks_other_payments_and_permits_checkout_owner(store):
    invoice = store.invoices.rows[0]
    invoice["rent_checkout_reservation"] = "checkout-a"
    store.payments.rows.extend([{"id": "cash"}, {"id": "online"}])
    context = {
        "db": store, "Optional": Optional, "HTTPException": HTTPException,
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "_sync_plan_installments_with_invoice": AsyncMock(),
    }
    apply = server_function("_apply_payment_to_invoice", context)
    with pytest.raises(HTTPException, match="online betaling"):
        asyncio.run(apply("invoice-a", 30, payment_id="cash"))
    assert invoice["paid_amount"] == 0
    asyncio.run(apply("invoice-a", 30, payment_id="online", reservation_id="checkout-a"))
    assert invoice["paid_amount"] == 30


def test_invoice_correction_claim_blocks_payment_until_released(store):
    context = {
        "db": store, "uuid": uuid, "HTTPException": HTTPException, "Optional": Optional,
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "_sync_plan_installments_with_invoice": AsyncMock(),
    }
    claim = asynccontextmanager(server_function("_claim_invoice_changes", context))
    apply = server_function("_apply_payment_to_invoice", context)
    store.payments.rows.append({"id": "cash"})

    async def scenario():
        async with claim("company-a", ["invoice-a"]):
            with pytest.raises(HTTPException, match="online betaling"):
                await apply("invoice-a", 30, payment_id="cash")
            assert store.invoices.rows[0]["paid_amount"] == 0
        assert "rent_checkout_reservation" not in store.invoices.rows[0]
        await apply("invoice-a", 30, payment_id="cash")
        assert store.invoices.rows[0]["paid_amount"] == 30

    asyncio.run(scenario())


def test_invoice_correction_releases_claim_if_reservation_response_fails(store):
    original = store.invoices.find_one_and_update
    lost = False

    async def lost_response(*args, **kwargs):
        nonlocal lost
        result = await original(*args, **kwargs)
        if not lost:
            lost = True
            raise RuntimeError("reservation response lost")
        return result

    store.invoices.find_one_and_update = lost_response
    context = {
        "db": store, "uuid": uuid, "HTTPException": HTTPException,
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
    }
    claim = asynccontextmanager(server_function("_claim_invoice_changes", context))

    async def scenario():
        with pytest.raises(RuntimeError, match="response lost"):
            async with claim("company-a", ["invoice-a"]):
                pytest.fail("claim should not complete")

    asyncio.run(scenario())
    assert "rent_checkout_reservation" not in store.invoices.rows[0]


def test_failed_claim_cleanup_still_releases_other_invoices(store):
    store.invoices.rows.append({
        "id": "invoice-b", "company_id": "company-a", "tenant_id": "tenant-a",
    })
    original = store.invoices.update_one

    async def fail_one(query, update):
        if query["id"] == "invoice-a":
            raise RuntimeError("cleanup failed")
        return await original(query, update)

    store.invoices.update_one = fail_one
    context = {
        "db": store, "uuid": uuid, "HTTPException": HTTPException,
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "_logging": SimpleNamespace(exception=Mock()),
    }
    claim = asynccontextmanager(server_function("_claim_invoice_changes", context))

    async def scenario():
        with pytest.raises(HTTPException, match="vereist controle"):
            async with claim("company-a", ["invoice-a", "invoice-b"]):
                pass

    asyncio.run(scenario())
    assert store.invoices.rows[0]["rent_checkout_reservation"].startswith("invoice-change:")
    assert "rent_checkout_reservation" not in store.invoices.rows[1]


def test_failed_invoice_correction_keeps_reservations_for_manual_review(store):
    store.payment_plans = Collection([{
        "id": "plan-a", "company_id": "company-a", "tenant_id": "tenant-a", "status": "active",
    }])
    context = {
        "db": store, "uuid": uuid, "HTTPException": HTTPException,
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
    }
    claim = asynccontextmanager(server_function("_claim_invoice_changes", context))

    async def scenario():
        with pytest.raises(HTTPException, match="mogelijk gedeeltelijk"):
            async with claim("company-a", ["invoice-a"], ["plan-a"], operation="betaling verwijderen") as locked:
                locked["started"] = True
                store.invoices.rows[0]["paid_amount"] = 20
                raise RuntimeError("payment update failed")

    asyncio.run(scenario())
    invoice = store.invoices.rows[0]
    assert invoice["paid_amount"] == 20
    assert invoice["rent_invoice_change_state"] == "review"
    assert invoice["rent_invoice_change_type"] == "betaling verwijderen"
    assert invoice["rent_checkout_reservation"].startswith("invoice-change:")
    assert store.payment_plans.rows[0]["payment_claim_state"] == "review"
    assert store.payment_plans.rows[0]["payment_claim_id"] == invoice["rent_checkout_reservation"]


def test_review_overview_is_company_scoped_and_excludes_normal_pending_checkout(store):
    store.online_rent_review_history.rows.extend([
        {"id": "history-review", "company_id": "company-a", "tenant_id": "tenant-a",
         "provider": "uni5pay", "method": "uni5pay_link", "provider_reference": "order-review",
         "amount_cents": 10000, "currency": "SRD",
         "started_at": "2000-01-01T00:00:00+00:00", "claim_id": "private-claim"},
        {"id": "other-history", "company_id": "company-b", "tenant_id": "other"},
    ])
    store.direct_rent_provider_attempts.rows.extend([
        {"id": "attempt-review", "company_id": "company-a", "tenant_id": "tenant-a",
         "provider_reference": "order-review", "method": "uni5pay_link", "state": "starting",
         "amount_cents": 10000, "currency": "SRD", "created_at": "2000-01-01T00:00:00+00:00"},
        {"id": "attempt-recent", "company_id": "company-a", "state": "starting",
         "created_at": "2999-01-01T00:00:00+00:00"},
        {"id": "attempt-notified", "company_id": "company-a", "tenant_id": "tenant-a",
         "provider": "uni5pay", "provider_reference": "order-notified", "state": "starting",
         "unverified_paid_notification": True, "created_at": "2999-01-01T00:00:00+00:00"},
        {"id": "attempt-notified-created", "company_id": "company-a", "tenant_id": "tenant-a",
         "provider": "uni5pay", "provider_reference": "order-created", "state": "created",
         "unverified_paid_notification": True, "created_at": "2999-01-01T00:00:00+00:00"},
        {"id": "attempt-created", "company_id": "company-a", "state": "created",
         "created_at": "2000-01-01T00:00:00+00:00"},
        {"id": "attempt-paid", "company_id": "company-a", "tenant_id": "tenant-a",
         "provider": "stripe", "state": "paid_unbooked", "created_at": "2000-01-01T00:00:00+00:00",
         "provider_reference": "attempt-ref", "transaction_id": "pi-paid",
         "amount_cents": 10000, "recorded_amount_cents": 4000, "currency": "SRD"},
        {"id": "attempt-unavailable", "company_id": "company-a", "tenant_id": "tenant-a",
         "provider": "uni5pay", "state": "created", "verification_state": "unavailable",
         "created_at": "2000-01-01T00:00:00+00:00"},
        {"id": "other-attempt", "company_id": "company-b", "state": "starting",
         "created_at": "2000-01-01T00:00:00+00:00"},
    ])
    store.rent_checkouts.rows.extend([
        {"id": "checkout-review", "company_id": "company-a", "tenant_id": "tenant-a",
         "status": "review", "token_hash": "secret-hash", "payment": {"client_secret": "secret"}},
        {"id": "checkout-pending", "company_id": "company-a", "tenant_id": "tenant-a", "status": "pending"},
        {"id": "checkout-interrupted", "company_id": "company-a", "tenant_id": "tenant-a",
         "status": "processing", "attempted_at": datetime(2000, 1, 1, tzinfo=timezone.utc)},
        {"id": "checkout-creating", "company_id": "company-a", "tenant_id": "tenant-a",
         "status": "creating", "attempted_at": datetime(2000, 1, 1, tzinfo=timezone.utc)},
        {"id": "checkout-recent", "company_id": "company-a", "tenant_id": "tenant-a",
         "status": "processing", "attempted_at": datetime.now(timezone.utc)},
        {"id": "other-checkout", "company_id": "company-b", "tenant_id": "other", "status": "review"},
    ])
    store.payments.rows.extend([
        {"id": "payment-review", "company_id": "company-a", "tenant_id": "tenant-a",
         "status": "allocation_review", "receipt_number": "B123"},
        {"id": "advance-review", "company_id": "company-a", "tenant_id": "tenant-a",
         "status": "allocation_review", "allocation_review_reason": "advance_target_unallocated",
         "amount": 1000, "currency": "SRD", "method": "bank", "period_month": 6, "period_year": 2027},
        {"id": "payment-duplicate", "company_id": "company-a", "tenant_id": "tenant-a",
         "status": "approved", "receipt_number": "B124", "duplicate_receipt_state": "review",
         "duplicate_receipt_amount": 20, "currency": "SRD", "method": "ideal",
         "stripe_payment_intent_id": "pi-duplicate"},
        {"id": "other-payment", "company_id": "company-b", "status": "allocation_review"},
    ])
    store.invoices.rows[0].update(
        rent_invoice_change_state="review", rent_invoice_change_type="betaling verwijderen",
        rent_invoice_change_started_at="2000-01-01T00:00:00+00:00",
    )
    store.invoices.rows.append({
        "id": "in-progress", "company_id": "company-a", "tenant_id": "tenant-a",
        "rent_invoice_change_state": "reserved", "rent_invoice_change_type": "factuurcorrectie",
        "rent_invoice_change_started_at": "2999-01-01T00:00:00+00:00",
    })
    store.invoices.rows.append({
        "id": "interrupted-invoice", "company_id": "company-a", "tenant_id": "tenant-a",
        "rent_invoice_change_state": "reserved", "rent_invoice_change_type": "factuurcorrectie",
        "rent_invoice_change_started_at": "2000-01-01T00:00:00+00:00",
    })
    store.invoices.rows.append({
        "id": "legacy-lock", "company_id": "company-a", "tenant_id": "tenant-a",
        "rent_checkout_reservation": "invoice-change:legacy",
    })
    store.invoices.rows.append({
        "id": "non-string-lock", "company_id": "company-a", "tenant_id": "tenant-a",
        "rent_checkout_reservation": 123,
    })
    store.payment_plans = Collection([
        {"id": "plan-pending", "company_id": "company-a", "tenant_id": "tenant-a",
         "payment_claim_id": "checkout-pending", "payment_claim_state": "preparing",
         "payment_claim_started_at": "2000-01-01T00:00:00+00:00"},
        {"id": "plan-review", "company_id": "company-a", "tenant_id": "tenant-a",
         "payment_claim_id": "claim-review", "payment_claim_state": "review"},
        {"id": "interrupted-plan", "company_id": "company-a", "tenant_id": "tenant-a",
         "payment_claim_id": "old-claim", "payment_claim_state": "external_payment",
         "payment_claim_started_at": "2000-01-01T00:00:00+00:00"},
        {"id": "other-plan", "company_id": "company-b", "payment_claim_state": "review"},
    ])
    store.tenants.rows[0].update({
        "cash_rent_claim_id": "cash-rent:review", "cash_rent_claim_state": "review",
        "cash_rent_claim_started_at": "2000-01-01T00:00:00+00:00",
    })
    context = {
        "db": store, "HTTPException": HTTPException, "Response": Response, "Depends": Depends,
        "get_current_user": lambda: None, "company_id_of": lambda user: user["company_id"],
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now, "timedelta": timedelta,
    }
    overview = server_function("payment_review_needed", context)
    response = Response()
    result = asyncio.run(overview(response, USER))
    assert {row["id"] for row in result["items"]} == {
        "checkout-review", "payment-review", "payment-duplicate", "invoice-a", "plan-review",
        "interrupted-invoice", "interrupted-plan", "checkout-interrupted", "checkout-creating", "legacy-lock",
        "tenant-a", "attempt-review", "attempt-paid", "attempt-unavailable", "history-review", "advance-review",
        "attempt-notified", "attempt-notified-created",
    }
    assert "secret" not in str(result) and "other-" not in str(result)
    advance = next(row for row in result["items"] if row["id"] == "advance-review")
    assert advance["advance_details"] == {
        "amount": 1000, "currency": "SRD", "method": "bank", "period_month": 6, "period_year": 2027,
    }
    assert "advance_details" not in next(row for row in result["items"] if row["id"] == "payment-review")
    history = next(row for row in result["items"] if row["id"] == "history-review")
    assert history["provider"] == "uni5pay"
    assert history["method"] == "uni5pay_link"
    assert history["provider_reference"] == "order-review"
    assert history["amount_cents"] == 10000
    assert "private-claim" not in str(result)
    duplicate = next(row for row in result["items"] if row["id"] == "payment-duplicate")
    assert duplicate["duplicate_receipt_amount"] == 20
    assert duplicate["provider_reference"] == "pi-duplicate"
    assert "handmatig terug" in duplicate["reason"]
    attempt = next(row for row in result["items"] if row["id"] == "attempt-review")
    assert attempt["provider_reference"] == "order-review"
    assert attempt["amount_cents"] == 10000
    assert "niet bevestigd" in attempt["reason"]
    paid_attempt = next(row for row in result["items"] if row["id"] == "attempt-paid")
    assert "ontvangen betaling" in paid_attempt["reason"]
    assert paid_attempt["provider_reference"] == "attempt-ref"
    assert paid_attempt["provider_transaction_id"] == "pi-paid"
    assert paid_attempt["recorded_amount_cents"] == 4000
    unavailable = next(row for row in result["items"] if row["id"] == "attempt-unavailable")
    assert "status kon niet worden bevestigd" in unavailable["reason"]
    for notified_id in ("attempt-notified", "attempt-notified-created"):
        notified = next(row for row in result["items"] if row["id"] == notified_id)
        assert "niet-geverifieerde" in notified["reason"]
        assert "bevestigt geen betaling" in notified["reason"]
    assert response.headers["Cache-Control"] == "no-store"
    assert result["truncated"] is False


@pytest.mark.parametrize("provider,expected", [
    ("uni5pay", "uni5pay"), ("mope", "mope"), ("stripe", "stripe"),
    (None, None), ("secret-token", None), (["uni5pay"], None),
])
def test_online_review_only_exposes_recognized_provider(store, provider, expected):
    store.payment_plans = Collection()
    store.tenants.rows[0].update({
        "online_rent_claim_id": "online-rent:private", "online_rent_claim_state": "review",
        "online_rent_claim_provider": provider,
    })
    context = {
        "db": store, "HTTPException": HTTPException, "Response": Response, "Depends": Depends,
        "get_current_user": lambda: None, "company_id_of": lambda user: user["company_id"],
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now, "timedelta": timedelta,
    }
    overview = server_function("payment_review_needed", context)
    result = asyncio.run(overview(Response(), USER))
    review = next(row for row in result["items"] if row["kind"] == "online-huurbetaling")
    assert review["provider"] == expected
    assert "private" not in str(review) and "secret-token" not in str(review)


def test_pos_preparation_review_is_scoped_and_restricted_to_nonstaff_admins(store):
    store.payment_plans = Collection()
    store.pos_invoice_preparations = Collection([
        {"_id": "safe-id", "company_id": "company-a", "tenant_id": "tenant-a", "invoice_id": "invoice-a",
         "state": "prepared_not_dispatchable", "created_at": "2026-01-01", "reservation_id": "secret-token"},
        {"_id": "invalid-id", "company_id": "company-a", "tenant_id": "tenant-a", "state": "unknown"},
        {"_id": "cancelled-id", "company_id": "company-a", "state": "cancelled_not_dispatchable"},
        {"_id": "other-id", "company_id": "company-b", "state": "prepared_not_dispatchable"},
    ])
    context = {
        "db": store, "HTTPException": HTTPException, "Response": Response, "Depends": Depends,
        "get_current_user": lambda: None, "company_id_of": server_function("company_id_of", {"Optional": Optional}),
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now, "timedelta": timedelta,
    }
    overview = server_function("payment_review_needed", context)
    for role in ("admin", "owner", "superadmin"):
        result = asyncio.run(overview(Response(), {"company_id": "company-b", "active_company_id": "company-a", "role": role}))
        pos = [row for row in result["items"] if row["kind"] == "pos-voorbereiding"]
        assert {row["id"] for row in pos} == {"safe-id", "invalid-id"}
        assert next(row for row in pos if row["id"] == "safe-id")["reference"] == "Factuur invoice-a"
        assert "kan zelf niet pinnen" in next(row for row in pos if row["id"] == "safe-id")["reason"]
        assert "onbekend" in next(row for row in pos if row["id"] == "invalid-id")["reason"]
        assert "secret-token" not in str(result) and "other-id" not in str(result)

    for user in ({"role": "admin", "staff": True}, {"role": "boekhouder"},
                 {"role": "tenant"}, {"role": "employee"}):
        result = asyncio.run(overview(Response(), {"company_id": "company-b", "active_company_id": "company-a", **user}))
        assert not any(row["kind"] == "pos-voorbereiding" for row in result["items"])

    store.pos_invoice_preparations.rows.extend([
        {"_id": f"more-{index}", "company_id": "company-a", "state": "prepared_not_dispatchable"}
        for index in range(100)
    ])
    result = asyncio.run(overview(Response(), {**USER, "active_company_id": "company-a"}))
    assert result["truncated"] is True
    assert len([row for row in result["items"] if row["kind"] == "pos-voorbereiding"]) == 100


def test_pos_operation_review_is_scoped_and_never_exposes_connector_details(store):
    store.payment_plans = Collection()
    store.invoices.rows.extend([
        {"id": "invoice-a", "company_id": "company-b", "invoice_number": "OTHER", "tenant_id": "other-tenant"},
        {"id": "duplicate", "company_id": "company-a", "invoice_number": "FIRST", "tenant_id": "first-tenant"},
        {"id": "duplicate", "company_id": "company-a", "invoice_number": "SECOND", "tenant_id": "second-tenant"},
        {"id": "other-only", "company_id": "company-b", "invoice_number": "OTHER-ONLY", "tenant_id": "other-tenant"},
    ])
    store.pos_terminal_operations = Collection([
        {"_id": "queued", "company_id": "company-a", "mode": "live", "state": "queued",
         "obligation_kind": "invoice", "obligation_id": "invoice-a", "transaction_id": "secret-transaction",
         "connector_id": "secret-connector", "amount_cents": 12345, "currency": "SRD"},
        {"_id": "dispatched", "company_id": "company-a", "mode": "live", "state": "dispatched"},
        {"_id": "review", "company_id": "company-a", "mode": "live", "state": "review",
         "terminal_report": "unverified_terminal_success"},
        {"_id": "unexpected", "company_id": "company-a", "mode": "live", "state": ["unexpected"]},
        {"_id": "invalid-mode", "company_id": "company-a", "state": "queued"},
        {"_id": "coordinated", "company_id": "company-a", "mode": "live",
         "state": "coordinated_not_dispatchable"},
        {"_id": "cancelled", "company_id": "company-a", "mode": "live",
         "state": "cancelled_not_dispatchable", "cancelled_invoice_reservation": "secret-old-lock",
         "cancelled_by": "secret-actor"},
        {"_id": "duplicate-invoice", "company_id": "company-a", "mode": "live", "state": "review",
         "obligation_kind": "invoice", "obligation_id": "duplicate", "amount_cents": True, "currency": "SRD"},
        {"_id": "foreign-invoice", "company_id": "company-a", "mode": "live", "state": "review",
         "obligation_kind": "invoice", "obligation_id": "other-only", "amount_cents": 123, "currency": ["SRD"]},
        {"_id": "non-invoice", "company_id": "company-a", "mode": "live", "state": "review",
         "obligation_kind": "other", "obligation_id": "invoice-a", "amount_cents": 9007199254740992, "currency": "SRD"},
        {"_id": "other", "company_id": "company-b", "mode": "live", "state": "review"},
    ])
    context = {
        "db": store, "HTTPException": HTTPException, "Response": Response, "Depends": Depends,
        "get_current_user": lambda: None, "company_id_of": server_function("company_id_of", {"Optional": Optional}),
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now, "timedelta": timedelta,
    }
    overview = server_function("payment_review_needed", context)
    for role in ("admin", "owner", "superadmin"):
        user = {"company_id": "company-b", "active_company_id": "company-a", "role": role}
        result = asyncio.run(overview(Response(), user))
        pos = {row["id"]: row for row in result["items"] if row["kind"] == "pos-opdracht"}
        assert set(pos) == {"queued", "dispatched", "review", "unexpected", "invalid-mode",
                            "duplicate-invoice", "foreign-invoice", "non-invoice", "coordinated", "cancelled"}
        assert pos["queued"]["reference"] == "Opgegeven factuurreferentie invoice-a"
        assert pos["queued"]["possible_invoice_number"] == "F2026-001"
        assert pos["queued"]["possible_tenant_id"] == "tenant-a"
        assert (pos["queued"]["amount_cents"], pos["queued"]["currency"]) == (12345, "SRD")
        for key in ("duplicate-invoice", "foreign-invoice", "non-invoice"):
            assert "possible_invoice_number" not in pos[key]
            assert "possible_tenant_id" not in pos[key]
            assert "amount_cents" not in pos[key] and "currency" not in pos[key]
        assert "wacht" in pos["queued"]["reason"]
        assert "uitkomst is onzeker" in pos["dispatched"]["reason"]
        assert "kan niet worden uitgegeven" in pos["coordinated"]["reason"]
        assert "intern geannuleerd" in pos["cancelled"]["reason"]
        assert "niet geverifieerd" in pos["review"]["reason"]
        assert "onbekend" in pos["unexpected"]["reason"] and "onbekend" in pos["invalid-mode"]["reason"]
        assert "secret-transaction" not in str(result) and "secret-connector" not in str(result)
        assert "secret-old-lock" not in str(result) and "secret-actor" not in str(result)
        assert "other-tenant" not in str(result) and "OTHER-ONLY" not in str(result)

    for user in ({"role": "admin", "staff": True}, {"role": "boekhouder"}, {"role": "tenant"}):
        result = asyncio.run(overview(Response(), {"active_company_id": "company-a", **user}))
        assert not any(row["kind"] == "pos-opdracht" for row in result["items"])

    store.pos_terminal_operations.rows.extend([
        {"_id": f"more-{index}", "company_id": "company-a", "mode": "live", "state": "review"}
        for index in range(100)
    ])
    result = asyncio.run(overview(Response(), {**USER, "active_company_id": "company-a"}))
    assert result["truncated"] is True
    assert len([row for row in result["items"] if row["kind"] == "pos-opdracht"]) == 100

    store.invoices.rows.extend([
        {"id": "duplicate", "company_id": "company-a", "tenant_id": f"extra-{index}"}
        for index in range(201)
    ])
    result = asyncio.run(overview(Response(), {**USER, "active_company_id": "company-a"}))
    pos = {row["id"]: row for row in result["items"] if row["kind"] == "pos-opdracht"}
    assert "possible_invoice_number" not in pos["queued"] and "possible_tenant_id" not in pos["queued"]


def test_pos_invoice_review_diagnostic_requires_admin_and_active_company(store, monkeypatch):
    import pos_connector_registry
    import pos_payment_dispatch

    operation_id = pos_payment_dispatch._key("company-a", "invoice", "invoice-a")
    other_id = pos_payment_dispatch._key("company-b", "invoice", "invoice-b")
    invalid_id = "a" * 64
    store.pos_terminal_operations = Collection([
        {"_id": operation_id, "company_id": "company-a", "obligation_kind": "invoice",
         "obligation_id": "invoice-a", "transaction_id": "secret"},
        {"_id": other_id, "company_id": "company-b", "obligation_kind": "invoice", "obligation_id": "invoice-b"},
        {"_id": invalid_id, "company_id": "company-a", "obligation_kind": "invoice", "obligation_id": "invoice-a"},
    ])
    inspect = AsyncMock(return_value={"dispatch_allowed": False, "release_allowed": False})
    monkeypatch.setattr(pos_payment_dispatch, "inspect_invoice_coordination", inspect)
    context = {
        "db": store, "HTTPException": HTTPException, "Response": Response, "Depends": Depends, "re": re,
        "get_current_user": lambda: None, "company_id_of": server_function("company_id_of", {"Optional": Optional}),
        "pos_connector_registry": pos_connector_registry, "pos_payment_dispatch": pos_payment_dispatch,
    }
    diagnose = server_function("pos_invoice_review_diagnostic", context)
    for role in ("admin", "owner", "superadmin"):
        response = Response()
        result = asyncio.run(diagnose(operation_id, response, {
            "role": role, "company_id": "company-b", "active_company_id": "company-a",
        }))
        assert result == {"dispatch_allowed": False, "release_allowed": False}
        assert response.headers["Cache-Control"] == "no-store"
        inspect.assert_awaited_with(store, company_id="company-a", invoice_id="invoice-a")

    inspect.reset_mock()
    for identifier, user, status in (
        (operation_id, {"role": "admin", "staff": True, "active_company_id": "company-a"}, 403),
        (operation_id, {"role": "tenant", "active_company_id": "company-a"}, 403),
        (operation_id, {"role": "admin", "company_id": "company-a"}, 400),
        (operation_id, {"role": "admin", "active_company_id": "company-b"}, 404),
        ("not-a-hash", {"role": "admin", "active_company_id": "company-a"}, 404),
        (invalid_id, {"role": "admin", "active_company_id": "company-a"}, 409),
    ):
        with pytest.raises(HTTPException) as error:
            asyncio.run(diagnose(identifier, Response(), user))
        assert error.value.status_code == status
    inspect.assert_not_awaited()


def test_manual_duplicate_refund_confirmation_is_scoped_audited_and_atomic(store):
    store.payments.rows.append({
        "id": "duplicate-a", "company_id": "company-a", "status": "approved",
        "duplicate_receipt_state": "review", "duplicate_receipt_amount": 20, "currency": "SRD",
    })
    body = checkout.ConfirmDuplicateRefundIn(amount=20, currency="SRD")
    for user in ({"company_id": "company-a", "role": "admin", "staff": True},
                 {"company_id": "company-a", "role": "boekhouder"},
                 {"company_id": "company-b", "role": "admin"}):
        with pytest.raises(HTTPException):
            asyncio.run(checkout.confirm_duplicate_refund("duplicate-a", body, user))
    with pytest.raises(HTTPException):
        asyncio.run(checkout.confirm_duplicate_refund(
            "duplicate-a", checkout.ConfirmDuplicateRefundIn(amount=19, currency="SRD"), USER,
        ))
    assert store.payments.rows[0]["duplicate_receipt_state"] == "review"
    assert asyncio.run(checkout.confirm_duplicate_refund("duplicate-a", body, {**USER, "id": "admin-a"})) == {"ok": True}
    payment = store.payments.rows[0]
    assert payment["duplicate_receipt_state"] == "refund_reported"
    assert payment["duplicate_refund_reported_by"] == "admin-a"
    assert payment["payment_audit"][-1]["action"] == "duplicate_refund_reported"
    assert payment["payment_audit"][-1]["details"]["amount"] == 20
    with pytest.raises(HTTPException):
        asyncio.run(checkout.confirm_duplicate_refund("duplicate-a", body, USER))


def test_invoice_correction_validation_error_releases_reservations(store):
    context = {
        "db": store, "uuid": uuid, "HTTPException": HTTPException,
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
    }
    claim = asynccontextmanager(server_function("_claim_invoice_changes", context))

    async def scenario():
        with pytest.raises(HTTPException, match="ongeldig"):
            async with claim("company-a", ["invoice-a"]):
                raise HTTPException(400, "ongeldig")

    asyncio.run(scenario())
    assert "rent_checkout_reservation" not in store.invoices.rows[0]
    assert "rent_invoice_change_state" not in store.invoices.rows[0]


def test_delete_payment_leaves_invoice_untouched_when_checkout_is_active(store):
    store.invoices.rows[0]["rent_checkout_reservation"] = "checkout-a"
    store.payments.rows.append({
        "id": "payment-a", "company_id": "company-a", "tenant_id": "tenant-a",
        "invoice_id": "invoice-a", "amount": 30, "status": "approved",
    })
    context = {
        "db": store, "uuid": uuid, "HTTPException": HTTPException, "Depends": Depends, "Query": Query,
        "require_role": lambda *roles: lambda: None, "scope": lambda user: {"company_id": user["company_id"]},
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
    }
    context["_claim_invoice_changes"] = asynccontextmanager(server_function("_claim_invoice_changes", context))
    delete = server_function("delete_payment", context)
    with pytest.raises(HTTPException, match="loopt een betaling"):
        asyncio.run(delete("payment-a", True, USER))
    assert len(store.payments.rows) == 1
    assert len(store.invoices.rows) == 1
    assert store.invoices.rows[0]["rent_checkout_reservation"] == "checkout-a"


def test_delete_payment_without_checkout_releases_invoice_claim(store):
    store.invoices.rows[0].update(paid_amount=30, status="partial")
    store.payments.rows.append({
        "id": "payment-a", "company_id": "company-a", "tenant_id": "tenant-a",
        "invoice_id": "invoice-a", "amount": 30, "status": "approved",
    })
    context = {
        "db": store, "uuid": uuid, "HTTPException": HTTPException, "Depends": Depends, "Query": Query,
        "require_role": lambda *roles: lambda: None, "scope": lambda user: {"company_id": user["company_id"]},
        "company_id_of": lambda user: user["company_id"], "_kiosk_overview_invalidate": AsyncMock(),
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "payment_audit": payment_audit,
    }
    context["_claim_invoice_changes"] = asynccontextmanager(server_function("_claim_invoice_changes", context))
    server_function("_delete_payment_claimed", context)
    delete = server_function("delete_payment", context)
    result = asyncio.run(delete("payment-a", False, USER))
    assert result["ok"] and not store.payments.rows
    assert store.invoices.rows[0]["paid_amount"] == 0
    assert "rent_checkout_reservation" not in store.invoices.rows[0]
    audit = store.payment_audit.rows[0]
    assert audit["state"] == "completed"
    assert audit["company_id"] == "company-a"
    assert audit["before"]["amount"] == 30
    assert audit["report"]["reverted_invoices"][0]["id"] == "invoice-a"


def test_delete_payment_does_not_change_invoices_when_audit_insert_fails(store):
    store.invoices.rows[0].update(paid_amount=30, status="partial")
    store.payments.rows.append({
        "id": "payment-a", "company_id": "company-a", "tenant_id": "tenant-a",
        "invoice_id": "invoice-a", "amount": 30, "status": "approved",
    })
    store.payment_audit.insert_one = AsyncMock(side_effect=RuntimeError("audit unavailable"))
    context = {
        "db": store, "uuid": uuid, "HTTPException": HTTPException, "Depends": Depends, "Query": Query,
        "require_role": lambda *roles: lambda: None, "scope": lambda user: {"company_id": user["company_id"]},
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now, "payment_audit": payment_audit,
    }
    context["_claim_invoice_changes"] = asynccontextmanager(server_function("_claim_invoice_changes", context))
    delete = server_function("delete_payment", context)
    with pytest.raises(RuntimeError, match="audit unavailable"):
        asyncio.run(delete("payment-a", False, USER))
    assert store.invoices.rows[0]["paid_amount"] == 30
    assert len(store.payments.rows) == 1
    assert "credit_application_claim" not in store.payments.rows[0]


def test_delete_payment_failure_leaves_audit_in_review(store):
    store.invoices.rows[0].update(paid_amount=30, status="partial")
    store.payments.rows.append({
        "id": "payment-a", "company_id": "company-a", "tenant_id": "tenant-a",
        "invoice_id": "invoice-a", "amount": 30, "status": "approved",
    })
    store.payments.delete_one = AsyncMock(side_effect=RuntimeError("delete failed"))
    context = {
        "db": store, "uuid": uuid, "HTTPException": HTTPException, "Depends": Depends, "Query": Query,
        "require_role": lambda *roles: lambda: None, "scope": lambda user: {"company_id": user["company_id"]},
        "company_id_of": lambda user: user["company_id"], "_kiosk_overview_invalidate": AsyncMock(),
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "payment_audit": payment_audit, "_logging": SimpleNamespace(exception=Mock()),
    }
    context["_claim_invoice_changes"] = asynccontextmanager(server_function("_claim_invoice_changes", context))
    server_function("_delete_payment_claimed", context)
    delete = server_function("delete_payment", context)
    with pytest.raises(HTTPException, match="gedeeltelijk uitgevoerd"):
        asyncio.run(delete("payment-a", False, USER))
    assert store.payment_audit.rows[0]["state"] == "started"
    assert store.payments.rows[0]["credit_application_state"] == "review"
    events = asyncio.run(payment_audit.recorded_corrections(store, "company-a"))
    assert events[0]["action"] == "payment_deletion_review"
    assert asyncio.run(payment_audit.recorded_corrections(store, "company-b")) == []


def test_delete_payment_cannot_modify_a_claimed_payment_plan(store):
    store.payment_plans = Collection([{
        "id": "plan-a", "company_id": "company-a", "payment_claim_id": "checkout-a",
    }])
    store.payments.rows.append({
        "id": "payment-a", "company_id": "company-a", "tenant_id": "tenant-a",
        "amount": 30, "status": "approved", "plan_items": [{"plan_id": "plan-a", "sequence": 1}],
    })
    context = {
        "db": store, "uuid": uuid, "HTTPException": HTTPException, "Depends": Depends, "Query": Query,
        "require_role": lambda *roles: lambda: None, "scope": lambda user: {"company_id": user["company_id"]},
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
    }
    context["_claim_invoice_changes"] = asynccontextmanager(server_function("_claim_invoice_changes", context))
    delete = server_function("delete_payment", context)
    with pytest.raises(HTTPException, match="betalingsregeling"):
        asyncio.run(delete("payment-a", True, USER))
    assert len(store.payments.rows) == 1
    assert store.payment_plans.rows[0]["payment_claim_id"] == "checkout-a"


def test_reassign_payment_rejects_reserved_destination_before_modifying_payment(store):
    store.invoices.rows.append({
        "id": "invoice-b", "company_id": "company-a", "tenant_id": "tenant-a",
        "amount": 100, "paid_amount": 0, "status": "open", "rent_checkout_reservation": "checkout-a",
    })
    store.payments.rows.append({
        "id": "payment-a", "company_id": "company-a", "tenant_id": "tenant-a",
        "invoice_id": "invoice-a", "amount": 30, "status": "approved",
    })
    context = {
        "db": store, "uuid": uuid, "HTTPException": HTTPException, "Depends": Depends,
        "require_role": lambda *roles: lambda: None, "scope": lambda user: {"company_id": user["company_id"]},
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "_reassign_payment_invoice_claimed": AsyncMock(), "Decimal": Decimal, "InvalidOperation": InvalidOperation,
    }
    context["_claim_invoice_changes"] = asynccontextmanager(server_function("_claim_invoice_changes", context))
    reassign = server_function("reassign_payment_invoice", context)
    with pytest.raises(HTTPException, match="loopt een betaling"):
        asyncio.run(reassign("payment-a", {"invoice_id": "invoice-b"}, USER))
    context["_reassign_payment_invoice_claimed"].assert_not_awaited()
    assert store.payments.rows[0]["invoice_id"] == "invoice-a"
    assert "rent_checkout_reservation" not in store.invoices.rows[0]
    assert store.invoices.rows[1]["rent_checkout_reservation"] == "checkout-a"


def test_reassign_payment_to_same_invoice_is_rejected(store):
    store.invoices.rows[0].update(paid_amount=30, status="partial")
    store.payments.rows.append({
        "id": "payment-a", "company_id": "company-a", "tenant_id": "tenant-a",
        "invoice_id": "invoice-a", "amount": 30, "status": "approved",
    })
    context = {
        "db": store, "HTTPException": HTTPException, "Depends": Depends,
        "require_role": lambda *roles: lambda: None, "scope": lambda user: {"company_id": user["company_id"]},
    }
    reassign = server_function("reassign_payment_invoice", context)
    with pytest.raises(HTTPException, match="al aan deze factuur gekoppeld"):
        asyncio.run(reassign("payment-a", {"invoice_id": "invoice-a"}, USER))
    assert store.invoices.rows[0]["paid_amount"] == 30
    assert store.payment_audit.rows == []


@pytest.mark.parametrize("extra", [
    {"allocations": [{"invoice_id": "invoice-a", "amount": 20}, {"invoice_id": "other", "amount": 10}]},
    {"allocations": [{"invoice_id": "invoice-a", "amount": 20}]},
    {"credit_remaining": 10},
    {"invoice_ids": ["invoice-a"]},
    {"invoice_ids": ["invoice-a", "other"]},
])
def test_reassign_payment_rejects_split_allocations_and_credit(store, extra):
    store.invoices.rows[0].update(paid_amount=30, status="partial")
    store.invoices.rows.append({
        "id": "invoice-b", "company_id": "company-a", "tenant_id": "tenant-a",
        "amount": 100, "paid_amount": 0, "status": "open",
    })
    store.payments.rows.append({
        "id": "payment-a", "company_id": "company-a", "tenant_id": "tenant-a",
        "invoice_id": "invoice-a", "amount": 30, "status": "approved", **extra,
    })
    context = {
        "db": store, "HTTPException": HTTPException, "Depends": Depends, "Decimal": Decimal,
        "InvalidOperation": InvalidOperation,
        "require_role": lambda *roles: lambda: None, "scope": lambda user: {"company_id": user["company_id"]},
    }
    reassign = server_function("reassign_payment_invoice", context)
    with pytest.raises(HTTPException, match="verdeeld of bevat tegoed"):
        asyncio.run(reassign("payment-a", {"invoice_id": "invoice-b"}, USER))
    assert [invoice["paid_amount"] for invoice in store.invoices.rows] == [30, 0]
    assert store.payment_audit.rows == []


def test_reassign_payment_without_checkout_updates_both_invoices(store):
    store.invoices.rows[0].update(paid_amount=30, status="partial")
    store.invoices.rows.append({
        "id": "invoice-b", "company_id": "company-a", "tenant_id": "tenant-a",
        "amount": 100, "paid_amount": 0, "status": "open", "invoice_number": "F2",
    })
    store.payments.rows.append({
        "id": "payment-a", "company_id": "company-a", "tenant_id": "tenant-a",
        "invoice_id": "invoice-a", "amount": 30, "status": "approved",
    })
    context = {
        "db": store, "uuid": uuid, "HTTPException": HTTPException, "Depends": Depends,
        "require_role": lambda *roles: lambda: None, "scope": lambda user: {"company_id": user["company_id"]},
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "company_id_of": lambda user: user["company_id"], "_kiosk_overview_invalidate": AsyncMock(),
        "_enrich_payment": AsyncMock(side_effect=lambda payment: payment),
        "payment_audit": payment_audit, "Decimal": Decimal, "InvalidOperation": InvalidOperation,
    }
    context["_claim_invoice_changes"] = asynccontextmanager(server_function("_claim_invoice_changes", context))
    server_function("_reassign_payment_invoice_claimed", context)
    reassign = server_function("reassign_payment_invoice", context)
    result = asyncio.run(reassign("payment-a", {"invoice_id": "invoice-b"}, USER))
    assert result["payment"]["invoice_id"] == "invoice-b"
    assert [row["paid_amount"] for row in store.invoices.rows] == [0, 30]
    assert all("rent_checkout_reservation" not in row for row in store.invoices.rows)
    audit = store.payment_audit.rows[0]
    assert audit["state"] == "completed" and audit["action"] == "reassign"
    assert audit["before"]["invoice_id"] == "invoice-a"
    assert audit["after"]["invoice_id"] == "invoice-b"


def test_invoice_deletion_is_blocked_by_checkout_reservation(store):
    store.payment_plans = Collection()
    store.invoices.rows[0]["rent_checkout_reservation"] = "checkout-a"
    context = {
        "db": store, "HTTPException": HTTPException, "Depends": Depends, "get_current_user": lambda: None,
        "scope": lambda user: {"company_id": user["company_id"]},
    }
    delete = server_function("delete_invoice", context)
    with pytest.raises(HTTPException, match="loopt een betaling"):
        asyncio.run(delete("invoice-a", USER))
    assert len(store.invoices.rows) == 1


def test_invoice_recomputation_does_not_overwrite_new_reservation(store):
    store.invoices.rows[0].update(paid_amount=10, status="partial")
    store.payments.rows.append({
        "id": "p1", "invoice_id": "invoice-a", "tenant_id": "tenant-a",
        "company_id": "company-a", "amount": 20, "status": "approved",
    })
    original_update = store.invoices.update_one

    async def reserve_before_update(*args, **kwargs):
        store.invoices.rows[0]["rent_checkout_reservation"] = "checkout-a"
        return await original_update(*args, **kwargs)

    store.invoices.update_one = reserve_before_update
    context = {
        "db": store, "HTTPException": HTTPException, "Depends": Depends,
        "require_role": lambda *roles: lambda: None, "scope": lambda user: {"company_id": user["company_id"]},
    }
    recompute = server_function("recompute_tenant_invoices", context)
    with pytest.raises(HTTPException, match="wordt betaald"):
        asyncio.run(recompute("tenant-a", USER))
    assert store.invoices.rows[0]["paid_amount"] == 10
    assert store.invoices.rows[0]["rent_checkout_reservation"] == "checkout-a"


def test_move_out_does_not_change_tenant_when_invoice_is_reserved(store):
    store.payment_plans = Collection([{
        "id": "plan-a", "company_id": "company-a", "tenant_id": "tenant-a", "status": "active",
    }])
    store.invoices.rows[0]["rent_checkout_reservation"] = "checkout-a"
    context = {
        "db": store, "uuid": uuid, "HTTPException": HTTPException, "Depends": Depends, "MoveOutIn": dict,
        "require_role": lambda *roles: lambda: None, "scope": lambda user: {"company_id": user["company_id"]},
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "_tenant_move_out_claimed": AsyncMock(),
    }
    context["_claim_invoice_changes"] = asynccontextmanager(server_function("_claim_invoice_changes", context))
    move_out = server_function("tenant_move_out", context)
    with pytest.raises(HTTPException, match="loopt een betaling"):
        asyncio.run(move_out("tenant-a", {}, USER))
    context["_tenant_move_out_claimed"].assert_not_awaited()
    assert "payment_claim_id" not in store.payment_plans.rows[0]
    assert store.invoices.rows[0]["rent_checkout_reservation"] == "checkout-a"


def test_move_out_releases_claims_after_successful_processing(store):
    store.payment_plans = Collection([{
        "id": "plan-a", "company_id": "company-a", "tenant_id": "tenant-a", "status": "active",
    }])
    context = {
        "db": store, "uuid": uuid, "HTTPException": HTTPException, "Depends": Depends, "MoveOutIn": dict,
        "require_role": lambda *roles: lambda: None, "scope": lambda user: {"company_id": user["company_id"]},
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "_tenant_move_out_claimed": AsyncMock(return_value={"ok": True}),
        "_sync_plan_installments_with_invoice": AsyncMock(),
    }
    context["_claim_invoice_changes"] = asynccontextmanager(server_function("_claim_invoice_changes", context))
    move_out = server_function("tenant_move_out", context)
    assert asyncio.run(move_out("tenant-a", {}, USER)) == {"ok": True}
    context["_tenant_move_out_claimed"].assert_awaited_once()
    context["_sync_plan_installments_with_invoice"].assert_awaited_once()
    assert "payment_claim_id" not in store.payment_plans.rows[0]
    assert "rent_checkout_reservation" not in store.invoices.rows[0]


def test_move_out_passes_invoice_reservation_to_deposit_allocation(store):
    store.tenants.rows[0]["apartment_id"] = None
    store.deposits = Collection([{"id": "deposit-a", "company_id": "company-a", "amount": 50}])
    store.contracts = Collection()
    claim = {"id": "invoice-change:departure", "started": False}
    allocate = AsyncMock()
    context = {
        "db": store, "HTTPException": HTTPException, "MoveOutIn": dict,
        "scope": lambda user: {"company_id": user["company_id"]},
        "_move_out_context": AsyncMock(return_value={
            "date": datetime(2026, 12, 1, tzinfo=timezone.utc).date(),
            "deposit": {"id": "deposit-a", "amount": 50}, "currency": "SRD",
            "future_ids": [], "open_items": [{"invoice_id": "invoice-a", "amount": 50, "label": "Rent"}],
        }),
        "new_id": lambda: "payment-deposit", "_next_receipt_number": AsyncMock(return_value="B1"),
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "_allocate_payment_to_invoices": allocate,
        "_settle_deposit": lambda *args: {"refund_amount": 0, "deduction": 50, "amount_due": 0},
        "_UNPAID_STATUSES": {"open", "partial"}, "_enrich_deposit": AsyncMock(return_value={"id": "deposit-a"}),
    }
    move_out = server_function("_tenant_move_out_claimed", context)
    body = SimpleNamespace(move_out_date="2026-12-01", exclude_invoice_ids=[], damage_items=[], refund_note="")

    result = asyncio.run(move_out("tenant-a", body, USER, claim))

    assert result["settled_invoices"] == 50
    assert claim["started"] is True
    assert allocate.await_args.kwargs["reservation_id"] == claim["id"]


def test_credit_rebalance_does_not_change_a_reserved_invoice(store):
    store.payment_plans = Collection()
    store.invoices.rows[0]["rent_checkout_reservation"] = "checkout-a"
    context = {
        "db": store, "uuid": uuid, "HTTPException": HTTPException, "Depends": Depends,
        "get_current_user": lambda: None, "company_id_of": lambda user: user["company_id"],
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "_rebalance_tenant_credits_claimed": AsyncMock(),
    }
    context["_claim_invoice_changes"] = asynccontextmanager(server_function("_claim_invoice_changes", context))
    rebalance = server_function("rebalance_tenant_credits", context)
    with pytest.raises(HTTPException, match="loopt een betaling"):
        asyncio.run(rebalance("tenant-a", USER))
    context["_rebalance_tenant_credits_claimed"].assert_not_awaited()
    assert store.invoices.rows[0]["rent_checkout_reservation"] == "checkout-a"


def test_credit_rebalance_ignores_invoices_created_after_reservation(store):
    claim_id = "invoice-change:rebalance"
    store.invoices.rows[0].update(paid_amount=120, rent_checkout_reservation=claim_id)
    store.payments.rows.append({
        "id": "rebalance-credit", "company_id": "company-a", "tenant_id": "tenant-a",
        "status": "approved", "invoice_id": "invoice-a", "credit_remaining": 0,
    })
    store.invoices.rows.extend([
        {"id": "claimed-open", "company_id": "company-a", "tenant_id": "tenant-a",
         "amount": 100, "paid_amount": 0, "status": "open", "period_year": 2026, "period_month": 1,
         "rent_checkout_reservation": claim_id},
        {"id": "new-overpaid", "company_id": "company-a", "tenant_id": "tenant-a",
         "amount": 100, "paid_amount": 120, "status": "open", "period_year": 2026, "period_month": 2},
        {"id": "new-open", "company_id": "company-a", "tenant_id": "tenant-a",
         "amount": 100, "paid_amount": 0, "status": "open", "period_year": 2026, "period_month": 3},
    ])
    apply_credit = AsyncMock(return_value=0)
    rebalance = server_function("_rebalance_tenant_credits_claimed", {
        "db": store, "HTTPException": HTTPException, "_apply_tenant_credit_to_invoice": apply_credit,
    })

    asyncio.run(rebalance("tenant-a", "company-a", claim_id))

    assert store.invoices.rows[0]["paid_amount"] == 100
    assert store.invoices.rows[2]["paid_amount"] == 120
    apply_credit.assert_awaited_once_with("tenant-a", "claimed-open", "company-a", reservation_id=claim_id)
    credit_event = store.payments.rows[0]["payment_audit"][-1]
    assert credit_event["action"] == "payment_credit_adjusted"
    assert credit_event["details"]["adjustment"] == 20
    assert credit_event["after"]["credit_remaining"] == 20


def test_credit_rebalance_stops_if_invoice_reservation_is_lost(store):
    claim_id = "invoice-change:rebalance"
    store.invoices.rows[0].update(paid_amount=120, rent_checkout_reservation=claim_id)
    update = store.invoices.update_one

    async def lose_reservation(query, changes):
        store.invoices.rows[0].pop("rent_checkout_reservation")
        return await update(query, changes)

    store.invoices.update_one = lose_reservation
    rebalance = server_function("_rebalance_tenant_credits_claimed", {
        "db": store, "HTTPException": HTTPException, "_apply_tenant_credit_to_invoice": AsyncMock(),
    })
    with pytest.raises(HTTPException, match="reservering verloren"):
        asyncio.run(rebalance("tenant-a", "company-a", claim_id))
    assert store.invoices.rows[0]["paid_amount"] == 120


def test_overpayment_repair_does_not_change_reserved_invoices(store):
    store.payment_plans = Collection()
    store.invoices.rows[0].update(paid_amount=120, rent_checkout_reservation="checkout-a")
    context = {
        "db": store, "uuid": uuid, "HTTPException": HTTPException, "Depends": Depends, "Query": Query,
        "get_current_user": lambda: None, "company_id_of": lambda user: user["company_id"],
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "_repair_overpaid_invoices_claimed": AsyncMock(),
    }
    context["_claim_invoice_changes"] = asynccontextmanager(server_function("_claim_invoice_changes", context))
    repair = server_function("repair_overpaid_invoices", context)
    with pytest.raises(HTTPException, match="loopt een betaling"):
        asyncio.run(repair(True, USER))
    context["_repair_overpaid_invoices_claimed"].assert_not_awaited()
    assert store.invoices.rows[0]["paid_amount"] == 120


def test_overpayment_repair_preserves_normal_reallocation(store):
    store.payment_plans = Collection()
    store.invoices.rows[0].update(paid_amount=120, period_month=1, period_year=2026)
    store.invoices.rows.append({
        "id": "invoice-b", "company_id": "company-a", "tenant_id": "tenant-a",
        "currency": "SRD", "amount": 100, "paid_amount": 0, "status": "open",
        "invoice_number": "F2", "period_month": 2, "period_year": 2026,
    })
    context = {
        "db": store, "uuid": uuid, "HTTPException": HTTPException, "Depends": Depends, "Query": Query,
        "Optional": Optional,
        "get_current_user": lambda: None, "company_id_of": lambda user: user["company_id"],
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "_sync_plan_installments_with_invoice": AsyncMock(),
    }
    context["_claim_invoice_changes"] = asynccontextmanager(server_function("_claim_invoice_changes", context))
    server_function("_repair_overpaid_invoices_claimed", context)
    repair = server_function("repair_overpaid_invoices", context)
    result = asyncio.run(repair(True, USER))
    assert result["invoices_repaired"] == 1
    assert [row["paid_amount"] for row in store.invoices.rows] == [100, 20]
    assert all("rent_checkout_reservation" not in row for row in store.invoices.rows)


def test_overpayment_repair_audits_leftover_credit(store):
    store.payment_plans = Collection()
    store.invoices.rows[0].update(paid_amount=120, period_month=1, period_year=2026)
    store.payments.rows.append({
        "id": "repair-credit", "company_id": "company-a", "tenant_id": "tenant-a",
        "status": "approved", "invoice_id": "invoice-a", "credit_remaining": 0,
    })
    context = {
        "db": store, "uuid": uuid, "HTTPException": HTTPException, "Depends": Depends, "Query": Query,
        "Optional": Optional,
        "get_current_user": lambda: None, "company_id_of": lambda user: user["company_id"],
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "_sync_plan_installments_with_invoice": AsyncMock(),
    }
    context["_claim_invoice_changes"] = asynccontextmanager(server_function("_claim_invoice_changes", context))
    server_function("_repair_overpaid_invoices_claimed", context)
    repair = server_function("repair_overpaid_invoices", context)

    result = asyncio.run(repair(True, USER))

    assert result["invoices_repaired"] == 1
    payment = store.payments.rows[0]
    assert payment["credit_remaining"] == 20
    event = payment["payment_audit"][-1]
    assert event["action"] == "payment_credit_adjusted"
    assert event["details"]["adjustment"] == 20
    assert event["details"]["reason"] == "overpayment_repair"
    assert event["after"]["credit_remaining"] == 20


def test_invoice_allocation_records_payment_audit_event(store):
    store.payments.rows.append({
        "id": "allocated-payment", "company_id": "company-a", "tenant_id": "tenant-a",
        "status": "approved", "amount": 30, "currency": "SRD",
    })
    context = {
        "db": store, "Optional": Optional, "HTTPException": HTTPException,
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "_sync_plan_installments_with_invoice": AsyncMock(),
    }
    apply = server_function("_apply_payment_to_invoice", context)

    asyncio.run(apply("invoice-a", 30, payment_id="allocated-payment"))

    event = store.payments.rows[0]["payment_audit"][-1]
    assert event["action"] == "payment_allocated"
    assert event["details"] == {
        "invoice_id": "invoice-a",
        "invoice_number": "F2026-001",
        "applied": 30,
    }
    assert event["before"].get("allocations", []) == []
    assert event["after"]["allocations"][0]["invoice_id"] == "invoice-a"


def test_new_invoice_reservation_between_read_and_update_blocks_payment(store):
    store.payments.rows.append({"id": "cash"})
    context = {
        "db": store, "Optional": Optional, "HTTPException": HTTPException,
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "_sync_plan_installments_with_invoice": AsyncMock(),
    }
    apply = server_function("_apply_payment_to_invoice", context)
    original_update = store.invoices.update_one

    async def reserve_before_update(*args, **kwargs):
        store.invoices.rows[0]["rent_checkout_reservation"] = "checkout-a"
        return await original_update(*args, **kwargs)

    store.invoices.update_one = reserve_before_update
    with pytest.raises(HTTPException, match="gewijzigd"):
        asyncio.run(apply("invoice-a", 30, payment_id="cash"))
    assert store.invoices.rows[0]["paid_amount"] == 0
    assert not store.payments.rows[0].get("allocations")


def test_missing_allocation_tracking_is_reported_after_invoice_update(store):
    context = {
        "db": store, "Optional": Optional, "HTTPException": HTTPException,
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "_sync_plan_installments_with_invoice": AsyncMock(),
    }
    apply = server_function("_apply_payment_to_invoice", context)
    with pytest.raises(HTTPException, match="controle"):
        asyncio.run(apply("invoice-a", 30, payment_id="missing"))
    assert store.invoices.rows[0]["paid_amount"] == 30


def test_plan_sync_counts_all_linked_invoices_before_marking_future_terms_paid(store):
    store.invoices.rows[0].update(amount=100, paid_amount=50, status="partial")
    store.invoices.rows.append({
        "id": "invoice-b", "company_id": "company-a", "tenant_id": "tenant-a",
        "amount": 100, "paid_amount": 50, "status": "partial",
    })
    store.payment_plans = Collection([{
        "id": "plan-a", "invoice_ids": ["invoice-a", "invoice-b"],
        "status": "active", "total_amount": 150,
    }])
    store.payment_plan_installments = Collection([
        {"id": "term-1", "plan_id": "plan-a", "sequence": 1, "amount": 50, "status": "pending"},
        {"id": "term-2", "plan_id": "plan-a", "sequence": 2, "amount": 50, "status": "pending"},
        {"id": "term-3", "plan_id": "plan-a", "sequence": 3, "amount": 50, "status": "pending"},
    ])
    context = {
        "db": store, "Optional": Optional, "List": List,
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
    }
    server_function("_redistribute_pending_installments", context)
    sync = server_function("_sync_plan_installments_with_invoice", context)
    asyncio.run(sync("invoice-a"))
    assert [row["status"] for row in store.payment_plan_installments.rows] == ["paid", "pending", "pending"]
    assert store.payment_plans.rows[0]["status"] == "active"


def test_plan_sync_does_not_count_partial_payment_twice_after_redistribution(store):
    store.invoices.rows[0].update(amount=100, paid_amount=25, status="partial")
    store.payment_plans = Collection([{
        "id": "plan-a", "invoice_ids": ["invoice-a"], "status": "active", "total_amount": 100,
    }])
    store.payment_plan_installments = Collection([
        {"id": "term-1", "plan_id": "plan-a", "sequence": 1, "amount": 50, "status": "pending"},
        {"id": "term-2", "plan_id": "plan-a", "sequence": 2, "amount": 50, "status": "pending"},
    ])
    context = {
        "db": store, "Optional": Optional, "List": List,
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
    }
    server_function("_redistribute_pending_installments", context)
    sync = server_function("_sync_plan_installments_with_invoice", context)
    asyncio.run(sync("invoice-a"))
    assert [row["amount"] for row in store.payment_plan_installments.rows] == [37.5, 37.5]
    asyncio.run(sync("invoice-a"))
    assert [row["status"] for row in store.payment_plan_installments.rows] == ["pending", "pending"]


def test_invoice_allocation_with_fee_keeps_remaining_plan_installment_open(store):
    invoice = store.invoices.rows[0]
    invoice.update(amount=100, amount_due=120, paid_amount=90, status="partial")
    store.payments.rows.extend([{"id": "p1"}, {"id": "p2"}])
    store.payment_plans = Collection([{
        "id": "plan-a", "invoice_ids": ["invoice-a"], "status": "active", "total_amount": 120,
    }])
    store.payment_plan_installments = Collection([
        {"id": "term-1", "plan_id": "plan-a", "sequence": 1, "amount": 60, "status": "pending"},
        {"id": "term-2", "plan_id": "plan-a", "sequence": 2, "amount": 60, "status": "pending"},
    ])
    context = {
        "db": store, "Optional": Optional, "List": List,
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
    }
    server_function("_redistribute_pending_installments", context)
    server_function("_sync_plan_installments_with_invoice", context)
    server_function("_apply_payment_to_invoice", context)
    allocate = server_function("_allocate_payment_to_invoices", context)
    assert asyncio.run(allocate(["invoice-a"], 15, "p1")) == 15
    assert store.payment_plan_installments.rows[0]["status"] == "paid"
    assert store.payment_plan_installments.rows[1]["status"] == "pending"
    assert store.payment_plan_installments.rows[1]["amount"] == 15
    assert store.payment_plans.rows[0]["status"] == "active"
    assert asyncio.run(allocate(["invoice-a"], 15, "p2")) == 15
    assert invoice["status"] == "paid"
    assert store.payment_plan_installments.rows[1]["status"] == "paid"
    assert store.payment_plans.rows[0]["status"] == "completed"


def test_payment_plan_balance_includes_invoice_fee_in_direct_and_prefetched_views(store):
    from payment_plans import _build_pay_core

    store.invoices.rows[0].update(amount=100, amount_due=120, paid_amount=105)
    store.payment_plan_installments = Collection([
        {"id": "term-1", "plan_id": "plan-a", "sequence": 1, "amount": 15,
         "status": "pending", "due_date": "2026-01-01"},
    ])
    plan = {"id": "plan-a", "tenant_id": None, "invoice_ids": ["invoice-a"], "total_amount": 15}
    core = _build_pay_core(store, {
        "new_id": lambda: "payment-a", "iso": lambda date: date.isoformat(),
        "now_utc": checkout._now, "next_receipt_number": AsyncMock(),
    })
    direct = asyncio.run(core["enrich_plan"](plan))
    pre = {"t": {}, "a": {}, "inst": {"plan-a": store.payment_plan_installments.rows},
           "inv": {"invoice-a": store.invoices.rows[0]}}
    prefetched = asyncio.run(core["enrich_plan"](plan, pre))
    assert direct["remaining_amount"] == prefetched["remaining_amount"] == 15
    assert direct["next_due_amount"] == prefetched["next_due_amount"] == 15


def test_online_installment_amount_includes_unpaid_invoice_fee(store):
    store.invoices.rows[0].update(amount=100, amount_due=120, paid_amount=105)
    store.payment_plan_installments = Collection([
        {"id": "term-1", "plan_id": "plan-a", "sequence": 1, "amount": 15, "status": "pending"},
    ])
    amount = server_function("_online_installment_amount", {
        "db": store, "Optional": Optional, "HTTPException": HTTPException, "math": math,
    })
    plan = {"id": "plan-a", "company_id": "company-a", "status": "active", "invoice_ids": ["invoice-a"]}
    assert asyncio.run(amount(plan, 1, None)) == 15


def test_concurrent_installment_payments_cannot_book_twice(store):
    from payment_plans import _build_pay_core

    plan = {"id": "plan-a", "company_id": "company-a", "tenant_id": "tenant-a",
            "status": "active", "total_amount": 50, "invoice_ids": []}
    store.payment_plans = Collection([plan])
    store.payment_plan_installments = Collection([
        {"id": "term-1", "plan_id": "plan-a", "sequence": 1, "amount": 50,
         "status": "pending", "due_date": "2026-01-01"},
    ])
    store.apartments = Collection()

    async def scenario():
        entered, release = asyncio.Event(), asyncio.Event()

        async def receipt():
            entered.set()
            await release.wait()
            return "B001"

        ids = iter(["claim-a", "claim-b", "payment-a"])
        core = _build_pay_core(store, {
            "new_id": lambda: next(ids), "iso": lambda date: date.isoformat(),
            "now_utc": checkout._now, "next_receipt_number": receipt,
        })
        first = asyncio.create_task(core["pay_installment_for"](plan, 1))
        await entered.wait()
        with pytest.raises(HTTPException) as conflict:
            await core["pay_installment_for"](plan, 1)
        assert conflict.value.status_code == 409
        release.set()
        result = await first
        assert result["installments"][0]["status"] == "paid"

    asyncio.run(scenario())
    assert len(store.payments.rows) == 1
    assert "payment_claim_id" not in store.payment_plans.rows[0]


def test_installment_failure_after_payment_write_blocks_retries_for_review(store):
    from payment_plans import _build_pay_core

    plan = {"id": "plan-a", "company_id": "company-a", "tenant_id": "tenant-a",
            "status": "active", "total_amount": 50, "invoice_ids": ["invoice-a"]}
    store.payment_plans = Collection([plan])
    store.payment_plan_installments = Collection([
        {"id": "term-1", "plan_id": "plan-a", "sequence": 1, "amount": 50,
         "status": "pending", "due_date": "2026-01-01"},
    ])
    ids = iter(["claim-a", "payment-a", "claim-b"])
    core = _build_pay_core(store, {
        "new_id": lambda: next(ids), "iso": lambda date: date.isoformat(),
        "now_utc": checkout._now, "next_receipt_number": AsyncMock(return_value="B001"),
        "allocate_to_invoices": AsyncMock(side_effect=RuntimeError("allocation failed")),
    })
    with pytest.raises(RuntimeError, match="allocation failed"):
        asyncio.run(core["pay_installment_for"](plan, 1))
    assert store.payment_plans.rows[0]["payment_claim_state"] == "review"
    with pytest.raises(HTTPException) as conflict:
        asyncio.run(core["pay_installment_for"](plan, 1))
    assert conflict.value.status_code == 409
    assert len(store.payments.rows) == 1


@pytest.fixture
def installment_store(store, monkeypatch):
    from payment_plans import _build_pay_core

    plan = {"id": "plan-a", "company_id": "company-a", "tenant_id": "tenant-a",
            "status": "active", "currency": "SRD", "total_amount": 100, "invoice_ids": ["invoice-a"]}
    store.payment_plans = Collection([plan])
    store.payment_plan_installments = Collection([
        {"id": "overdue", "plan_id": "plan-a", "sequence": 1, "amount": 30,
         "status": "pending", "due_date": "2000-01-01"},
        {"id": "future", "plan_id": "plan-a", "sequence": 2, "amount": 70,
         "status": "pending", "due_date": "2999-01-01"},
    ])
    store.apartments = Collection()
    ids = iter([f"payment-{i}" for i in range(20)])
    context = {
        "db": store, "Optional": Optional, "List": List,
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
    }
    for function in ("_redistribute_pending_installments", "_sync_plan_installments_with_invoice",
                     "_apply_payment_to_invoice", "_allocate_payment_to_invoices"):
        server_function(function, context)
    core = _build_pay_core(store, {
        "new_id": lambda: next(ids), "iso": lambda date: date.isoformat(),
        "now_utc": checkout._now, "next_receipt_number": AsyncMock(return_value="B001"),
        "allocate_to_invoices": context["_allocate_payment_to_invoices"],
        "sync_plan_invoice": context["_sync_plan_installments_with_invoice"],
    })
    monkeypatch.setattr(_deps, "plan_payment_core", core)
    return store


async def send_installments(store):
    from routes.installment_checkout import send_automatic_installment_checkout
    return await send_automatic_installment_checkout(
        store.tenants.rows[0], "company-a", "SRD", ["overdue", "future"],
        {"template_kind": "reminder", "variables": {}},
    )


def test_installment_checkout_only_charges_and_books_overdue_terms(installment_store):
    store = installment_store
    asyncio.run(send_installments(store))
    summary = asyncio.run(checkout.checkout(TOKEN, Response()))
    assert summary["kind"] == "termijnen" and summary["amount"] == 30
    assert [row["sequence"] for row in summary["installments"]] == [1]
    started = asyncio.run(start())
    assert started["status"] == "pending" and started["amount"] == 30
    assert store.payment_plans.rows[0]["payment_claim_id"] == "checkout-0"
    checkout._provider_tx.return_value.update(status="paid", amount_cents=3000)
    completed = asyncio.run(checkout._sync(copy.deepcopy(store.rent_checkouts.rows[0])))
    assert completed["status"] == "paid"
    assert store.invoices.rows[0]["paid_amount"] == 30
    assert store.payment_plan_installments.rows[0]["status"] == "paid"
    assert store.payment_plan_installments.rows[1]["status"] == "pending"
    assert store.payment_plan_installments.rows[1]["amount"] == 70
    assert "payment_claim_id" not in store.payment_plans.rows[0]
    assert store.payments.rows[0]["amount"] == 30
    assert store.payments.rows[0]["allocations"][0]["amount"] == 30
    asyncio.run(checkout._sync(copy.deepcopy(store.rent_checkouts.rows[0])))
    assert len(store.payments.rows) == 1


def test_installment_checkout_reservation_prevents_second_payment(installment_store):
    store = installment_store
    asyncio.run(send_installments(store))
    asyncio.run(start())
    second = {**store.rent_checkouts.rows[0], "id": "checkout-other", "status": "open",
              "token_hash": checkout._hash("b" * 32)}
    store.rent_checkouts.rows.append(second)
    with pytest.raises(HTTPException) as conflict:
        asyncio.run(checkout.start_payment("b" * 32, checkout.StartIn(method="mope"), Response()))
    assert conflict.value.status_code == 409
    assert store.rent_checkouts.rows[1]["status"] == "open"
    checkout.mope._create_request.assert_awaited_once()


def test_installment_checkout_falls_back_while_another_term_awaits_approval(installment_store):
    installment_store.payment_plan_installments.rows[1]["status"] = "pending_payment"
    assert asyncio.run(send_installments(installment_store)) is None
    assert not installment_store.rent_checkouts.rows
    _deps.send_company_sms.assert_not_awaited()


def test_installment_checkout_keeps_future_term_after_partial_previous_payment(installment_store):
    store = installment_store
    store.invoices.rows[0].update(paid_amount=25, status="partial")
    store.payment_plan_installments.rows[0]["amount"] = 37.5
    store.payment_plan_installments.rows[1]["amount"] = 37.5
    asyncio.run(send_installments(store))
    asyncio.run(start())
    checkout._provider_tx.return_value.update(status="paid", amount_cents=3750)
    asyncio.run(checkout._sync(copy.deepcopy(store.rent_checkouts.rows[0])))
    assert store.invoices.rows[0]["paid_amount"] == 62.5
    assert store.payment_plan_installments.rows[1]["status"] == "pending"
    assert store.payment_plan_installments.rows[1]["amount"] == 37.5


def test_changed_installment_after_provider_start_requires_review(installment_store):
    store = installment_store
    asyncio.run(send_installments(store))
    asyncio.run(start())
    store.payment_plan_installments.rows[0]["amount"] = 20
    checkout._provider_tx.return_value.update(status="paid", amount_cents=3000)
    with pytest.raises(HTTPException, match="Betaal niet opnieuw"):
        asyncio.run(checkout._sync(copy.deepcopy(store.rent_checkouts.rows[0])))
    assert store.rent_checkouts.rows[0]["status"] == "review"
    assert store.payment_plans.rows[0]["payment_claim_id"] == "checkout-0"
    assert not store.payments.rows
    checkout.mope.consume_mope_payment.assert_not_awaited()


def test_invoice_payment_after_installment_checkout_starts_requires_review(installment_store):
    store = installment_store
    asyncio.run(send_installments(store))
    asyncio.run(start())
    store.invoices.rows[0]["paid_amount"] = 10
    checkout._provider_tx.return_value.update(status="paid", amount_cents=3000)
    with pytest.raises(HTTPException, match="Betaal niet opnieuw"):
        asyncio.run(checkout._sync(copy.deepcopy(store.rent_checkouts.rows[0])))
    assert store.rent_checkouts.rows[0]["status"] == "review"
    assert not store.payments.rows
    checkout.mope.consume_mope_payment.assert_not_awaited()


def test_checkout_books_multiple_overdue_installments_but_not_future(installment_store):
    store = installment_store
    store.payment_plan_installments.rows[1].update(amount=20, due_date="2000-02-01")
    store.payment_plan_installments.rows.append({
        "id": "future-2", "plan_id": "plan-a", "sequence": 3, "amount": 50,
        "status": "pending", "due_date": "2999-01-01",
    })
    asyncio.run(send_installments(store))
    assert asyncio.run(start())["amount"] == 50
    checkout._provider_tx.return_value.update(status="paid", amount_cents=5000)
    result = asyncio.run(checkout._sync(copy.deepcopy(store.rent_checkouts.rows[0])))
    assert result["status"] == "paid"
    assert [row["status"] for row in store.payment_plan_installments.rows] == ["paid", "paid", "pending"]
    assert store.payment_plan_installments.rows[2]["amount"] == 50
    assert store.invoices.rows[0]["paid_amount"] == 50
    assert sum(row["amount"] for row in store.payments.rows) == 50


def test_cancelled_installment_checkout_releases_reservations(installment_store):
    store = installment_store
    asyncio.run(send_installments(store))
    asyncio.run(start())
    checkout._provider_tx.return_value.update(status="cancelled", amount_cents=3000)
    result = asyncio.run(checkout._sync(copy.deepcopy(store.rent_checkouts.rows[0])))
    assert result["status"] == "failed"
    assert "payment_claim_id" not in store.payment_plans.rows[0]
    assert "rent_checkout_reservation" not in store.invoices.rows[0]
    assert not store.payments.rows


def test_installment_sms_without_online_method_falls_back_to_ordinary_reminder(installment_store):
    checkout._methods.return_value = []
    assert asyncio.run(send_installments(installment_store)) is None
    assert not installment_store.rent_checkouts.rows
    _deps.send_company_sms.assert_not_awaited()


def test_scheduled_installment_reminder_sends_live_overdue_checkout(installment_store, monkeypatch):
    store = installment_store
    checkout._methods.return_value = [{"id": "uni5pay_link"}]
    create = AsyncMock(return_value={"id": "uni-tx", "payment_link": "https://pay.example.test/uni"})
    monkeypatch.setattr(checkout.uni5pay, "_create_request", create)
    store.payment_plan_installments.aggregate = lambda pipeline: Cursor([{
        "_id": {"tenant_id": "tenant-a", "company_id": "company-a", "currency": "SRD"},
        "installment_ids": ["overdue"], "overdue_count": 1, "overdue_total": 30,
        "earliest_due": "2000-01-01",
    }])
    store.payment_plan_reminders = SimpleNamespace(
        find_one=AsyncMock(return_value=None), update_one=AsyncMock(),
    )
    fallback = AsyncMock()
    reminder = server_function("_send_overdue_installment_reminders", {
        "db": store, "now_utc": checkout._now, "iso": lambda date: date.isoformat(),
        "new_id": lambda: "marker-1", "_public_url": lambda path: f"https://app.example.test{path}",
        "_messente_send": fallback, "whatsapp_variables": lambda *values: dict(enumerate(values, 1)),
        "get_company_section": AsyncMock(side_effect=lambda cid, section: {"enabled": section == "messente"}),
    })
    asyncio.run(reminder())
    assert store.rent_checkouts.rows[0]["amount_cents"] == 3000
    message = _deps.send_company_sms.await_args.args[3]
    assert "Achterstallige termijnen SRD 30.00" in message and f"/huur/{TOKEN}" in message
    assert store.rent_checkouts.rows[0]["installment_ids"] == ["overdue"]
    fallback.assert_not_awaited()
    assert asyncio.run(checkout.checkout(TOKEN, Response()))["amount"] == 30
    assert asyncio.run(start("uni5pay_link"))["status"] == "pending"
    assert not store.payments.rows
    checkout._provider_tx.return_value = {"status": "paid", "original_amount": "30.00", "currency": "SRD"}
    assert asyncio.run(checkout.checkout(TOKEN, Response()))["status"] == "paid"
    assert store.invoices.rows[0]["paid_amount"] == 30
    assert [row["status"] for row in store.payment_plan_installments.rows] == ["paid", "pending"]
    assert len(store.payments.rows) == 1
    assert asyncio.run(start("uni5pay_link"))["status"] == "paid"
    assert len(store.payments.rows) == 1
    create.assert_awaited_once()
    checkout.uni5pay.consume_uni5pay_payment.assert_awaited_once()


def test_multiple_plans_checkout_is_scoped_and_books_only_due_items(installment_store):
    store = installment_store
    store.payment_plans.rows.append({
        "id": "plan-b", "company_id": "company-a", "tenant_id": "tenant-a",
        "status": "active", "currency": "SRD", "total_amount": 40, "invoice_ids": [],
    })
    store.payment_plan_installments.rows.append({
        "id": "other-overdue", "plan_id": "plan-b", "sequence": 1, "amount": 40,
        "status": "pending", "due_date": "2000-02-01",
    })
    from routes.installment_checkout import send_automatic_installment_checkout
    asyncio.run(send_automatic_installment_checkout(
        store.tenants.rows[0], "company-a", "SRD", ["overdue", "other-overdue", "future"], {},
    ))
    assert asyncio.run(start())["amount"] == 70
    checkout._provider_tx.return_value.update(status="paid", amount_cents=7000)
    result = asyncio.run(checkout._sync(copy.deepcopy(store.rent_checkouts.rows[0])))
    assert result["status"] == "paid"
    assert [row["status"] for row in store.payment_plan_installments.rows] == ["paid", "pending", "paid"]
    assert sum(row["amount"] for row in store.payments.rows) == 70
    assert store.invoices.rows[0]["paid_amount"] == 30


def test_installment_checkout_uni5pay_books_only_after_confirmation(installment_store, monkeypatch):
    store = installment_store
    checkout._methods.return_value = [{"id": "uni5pay_link", "label": "Uni5Pay+"}]
    create = AsyncMock(return_value={"id": "uni-tx", "payment_link": "https://pay.example.test/uni"})
    monkeypatch.setattr(checkout.uni5pay, "_create_request", create)
    asyncio.run(send_installments(store))
    result = asyncio.run(start("uni5pay_link"))
    assert result["status"] == "pending" and not store.payments.rows
    checkout._provider_tx.return_value.update(status="paid", original_amount=30, currency="SRD")
    result = asyncio.run(checkout._sync(copy.deepcopy(store.rent_checkouts.rows[0])))
    assert result["status"] == "paid"
    assert store.payments.rows[0]["uni5pay_transaction_id"] == "uni-tx"
    checkout.uni5pay.consume_uni5pay_payment.assert_awaited_once()


@pytest.mark.parametrize("invoice_total,cash_amount,expected_duplicate", [
    (30, 30, 30), (50, 30, 10), (100, 30, 0), (50, 15, 0),
])
def test_installment_cash_then_online_allocates_balance_and_flags_excess(
    installment_store, monkeypatch, invoice_total, cash_amount, expected_duplicate,
):
    store = installment_store
    store.invoices.rows[0]["amount"] = invoice_total
    store.payment_plans.rows[0]["total_amount"] = invoice_total
    if invoice_total == 30:
        store.payment_plan_installments.rows.pop()
    else:
        store.payment_plan_installments.rows[1]["amount"] = invoice_total - 30
    asyncio.run(send_installments(store))
    asyncio.run(start())
    context = {
        "db": store, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
        "Optional": Optional, "List": List, "asyncio": asyncio,
        "_next_receipt_number": AsyncMock(return_value="B002"), "new_id": lambda: "online-payment",
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "_notify_tenant_payment": AsyncMock(), "_reconcile_power_after_payment": AsyncMock(),
        "_sync_plan_installments_with_invoice": AsyncMock(),
    }
    for function in ("_apply_payment_to_invoice", "_allocate_payment_to_invoices",
                     "_create_payment_doc", "_book_rent_checkout"):
        server_function(function, context)
    monkeypatch.setattr(_deps, "book_rent_checkout", AsyncMock(side_effect=context["_book_rent_checkout"]))
    body = SimpleNamespace(method="contant", cash_request_id="cash-request-0001", acknowledge_online_payment_risk=True)

    async def scenario():
        plan = copy.deepcopy(store.payment_plans.rows[0])
        async with checkout.cash_installment_checkout_claim(body, plan) as link:
            await _deps.plan_payment_core["pay_checkout_cash"](plan, 1, link["id"], body.cash_request_id, amount=cash_amount)
        assert store.payment_plans.rows[0]["payment_claim_id"] == link["id"]
        with pytest.raises(HTTPException):
            await checkout.cash_installment_checkout_risk(body, copy.deepcopy(store.payment_plans.rows[0]))
        checkout._provider_tx.return_value.update(status="paid", amount_cents=3000)
        return await checkout._sync(copy.deepcopy(store.rent_checkouts.rows[0]), force=True)

    result = asyncio.run(scenario())
    assert result["status"] == "paid"
    assert store.invoices.rows[0]["paid_amount"] == min(invoice_total, cash_amount + 30)
    assert len(store.payments.rows) == 2
    online = store.payments.rows[1]
    assert online.get("duplicate_receipt_amount", 0) == expected_duplicate
    assert online.get("duplicate_receipt_state") == ("review" if expected_duplicate else None)
    assert not online.get("credit_remaining")
    assert "payment_claim_id" not in store.payment_plans.rows[0]


def test_installment_cash_needs_no_confirmation_and_preserves_claim_on_failure(installment_store, monkeypatch):
    store = installment_store
    asyncio.run(send_installments(store))
    asyncio.run(start())
    body = SimpleNamespace(method="contant", cash_request_id="cash-request-0001", acknowledge_online_payment_risk=False)

    async def scenario():
        plan = copy.deepcopy(store.payment_plans.rows[0])
        assert await checkout.cash_installment_checkout_risk(body, plan)
        assert not store.payments.rows
        store.payments.insert_one = AsyncMock(side_effect=RuntimeError("write failed"))
        with pytest.raises(RuntimeError):
            async with checkout.cash_installment_checkout_claim(body, plan) as link:
                await _deps.plan_payment_core["pay_checkout_cash"](plan, 1, link["id"], body.cash_request_id, amount=30)

    asyncio.run(scenario())
    assert store.rent_checkouts.rows[0]["status"] == "review"
    assert store.payment_plans.rows[0]["payment_claim_id"] == "checkout-0"
    assert store.payment_plans.rows[0]["payment_claim_state"] == "review"


@pytest.mark.parametrize("amount", [0.001, 31, float("nan")])
def test_installment_cash_rejects_invalid_or_stale_amount(installment_store, amount):
    store = installment_store
    asyncio.run(send_installments(store))
    asyncio.run(start())
    plan = copy.deepcopy(store.payment_plans.rows[0])
    with pytest.raises(HTTPException):
        asyncio.run(_deps.plan_payment_core["pay_checkout_cash"](plan, 1, "checkout-0", "cash-request-0001", amount=amount))
    assert not store.payments.rows


def test_installment_cash_blocks_missing_invoice_or_claim(installment_store):
    store = installment_store
    asyncio.run(send_installments(store))
    asyncio.run(start())
    body = SimpleNamespace(method="contant", cash_request_id="cash-request-0001", acknowledge_online_payment_risk=True)
    plan = copy.deepcopy(store.payment_plans.rows[0])
    store.invoices.rows[0].pop("rent_checkout_reservation")
    with pytest.raises(HTTPException):
        asyncio.run(checkout.cash_installment_checkout_risk(body, plan))
    assert not store.payments.rows


def test_installment_cash_blocks_old_checkout_without_plan_invoice_snapshot(installment_store):
    store = installment_store
    asyncio.run(send_installments(store))
    asyncio.run(start())
    store.rent_checkouts.rows[0].pop("installment_plan_invoice_snapshot")
    body = SimpleNamespace(method="contant", cash_request_id="cash-request-0001", acknowledge_online_payment_risk=True)
    with pytest.raises(HTTPException, match="oudere online termijnverzoek"):
        asyncio.run(checkout.cash_installment_checkout_risk(body, copy.deepcopy(store.payment_plans.rows[0])))
    assert not store.payments.rows


def test_invoice_payment_keeps_old_installment_checkout_in_reviewable_state(installment_store):
    store = installment_store

    async def scenario():
        await send_installments(store)
        await start()
        store.rent_checkouts.rows[0].pop("installment_plan_invoice_snapshot")
        body = PaymentIn(tenant_id="tenant-a", amount=20, method="bank", currency="SRD",
                         invoice_ids=["invoice-a"])
        with pytest.raises(HTTPException, match="oudere online termijnverzoek"):
            async with checkout.cash_payment_claims(body, "company-a"):
                pytest.fail("A checkout without its original plan snapshot must not be modified")
        assert store.rent_checkouts.rows[0]["status"] == "pending"
        assert "cash_rent_claim_id" not in store.tenants.rows[0]
        assert not store.payments.rows

    asyncio.run(scenario())


def test_unapproved_invoice_payment_does_not_change_installment_checkout(installment_store):
    store = installment_store

    async def scenario():
        await send_installments(store)
        await start()
        body = PaymentIn(tenant_id="tenant-a", amount=20, method="bank", currency="SRD",
                         invoice_ids=["invoice-a"])
        async with checkout.cash_payment_claims(body, "company-a", record_only=True) as reservations:
            assert reservations == {"invoice-a": "checkout-0"}
        assert store.rent_checkouts.rows[0]["status"] == "pending"
        assert not store.rent_checkouts.rows[0].get("cash_modified")
        assert not store.payments.rows

    asyncio.run(scenario())


@pytest.mark.parametrize("kind", ["termijnen", "huur"])
@pytest.mark.parametrize("category", ["huur", "vooruitbetaling"])
def test_pending_approval_stays_pending_if_checkout_is_busy(installment_store, kind, category):
    store = installment_store

    async def scenario():
        await send_installments(store)
        await start()
        store.rent_checkouts.rows[0].update({"status": "processing", "kind": kind})
        if kind == "huur":
            store.rent_checkouts.rows[0]["attempt_id"] = "attempt-a"
            store.invoices.rows[0]["rent_checkout_reservation"] = "attempt-a"
        store.payments.rows.append({
            "id": "pending-payment", "company_id": "company-a", "tenant_id": "tenant-a",
            "status": "pending_approval", "method": "bank", "category": category,
            "currency": "SRD", "amount": 20, "invoice_ids": ["invoice-a"],
        })
        approve = server_function("_approve_payment_core", {
            "db": store, "PaymentIn": PaymentIn, "HTTPException": HTTPException,
            "_rent_checkout_routes": checkout,
        })
        with pytest.raises(HTTPException):
            await approve({"id": "pending-payment", "company_id": "company-a"}, None, "admin", "Beheer")
        assert store.payments.rows[0]["status"] == "pending_approval"
        assert store.rent_checkouts.rows[0]["status"] == "processing"

    asyncio.run(scenario())


def test_invoice_payment_marks_installment_checkout_review_if_sync_fails(installment_store, monkeypatch):
    store = installment_store

    async def scenario():
        await send_installments(store)
        await start()
        monkeypatch.setitem(_deps.plan_payment_core, "sync_checkout_invoices", AsyncMock(
            side_effect=RuntimeError("sync failed"),
        ))
        body = PaymentIn(tenant_id="tenant-a", amount=20, method="bank", currency="SRD",
                         invoice_ids=["invoice-a"])
        with pytest.raises(RuntimeError, match="sync failed"):
            async with checkout.cash_payment_claims(body, "company-a"):
                pass
        assert store.rent_checkouts.rows[0]["status"] == "review"
        assert store.tenants.rows[0]["cash_rent_claim_state"] == "review"

    asyncio.run(scenario())


def test_installment_cash_attempts_stripe_cancellation(installment_store, monkeypatch):
    store = installment_store

    async def scenario():
        await send_installments(store)
        await start()
        store.rent_checkouts.rows[0]["method"] = "creditcard"
        cancel = AsyncMock()
        monkeypatch.setattr(checkout, "admin_cancel_checkout", cancel)
        plan = copy.deepcopy(store.payment_plans.rows[0])
        body = SimpleNamespace(method="contant", cash_request_id="cash-request-0001", acknowledge_online_payment_risk=True)
        async with checkout.cash_installment_checkout_claim(body, plan, "employee-a") as link:
            await _deps.plan_payment_core["pay_checkout_cash"](plan, 1, link["id"], body.cash_request_id, amount=30)
        await asyncio.sleep(0)
        cancel.assert_awaited_once()
        assert cancel.await_args.args[1]["active_company_id"] == "company-a"

    asyncio.run(scenario())


def test_installment_bank_preserves_pending_stripe_attempt(installment_store, monkeypatch):
    store = installment_store

    async def scenario():
        await send_installments(store)
        await start()
        link = store.rent_checkouts.rows[0]
        link["method"] = "creditcard"
        cancel = AsyncMock()
        monkeypatch.setattr(checkout, "admin_cancel_checkout", cancel)
        plan = copy.deepcopy(store.payment_plans.rows[0])
        body = SimpleNamespace(method="bank", cash_request_id=None)
        async with checkout.cash_installment_checkout_claim(body, plan) as claimed:
            await _deps.plan_payment_core["pay_checkout_cash"](
                plan, 1, claimed["id"], None, method="bank", amount=30,
            )
        await asyncio.sleep(0)
        cancel.assert_not_awaited()
        assert link["status"] == "pending" and link["cash_modified"] is True
        assert store.payments.rows[0]["method"] == "bank"
        assert "cash_request_id" not in store.payments.rows[0]

    asyncio.run(scenario())


def test_kiosk_installment_bank_uses_pending_checkout_claim(installment_store):
    store = installment_store

    async def scenario():
        await send_installments(store)
        await start()
        response = AsyncMock(side_effect=lambda plan, seq, cid, out, name: out)
        kiosk_pay = server_function("kiosk_pay_installment", {
            "db": store, "Depends": Depends, "get_kiosk_session": lambda: None,
            "_KioskPayInstallmentIn": object, "HTTPException": HTTPException,
            "_rent_checkout_routes": checkout, "_plan_core": _deps.plan_payment_core,
            "_kiosk_installment_response": response,
        })
        body = SimpleNamespace(
            method="bank", cash_request_id=None, employee_id=None, amount=30, note="",
            mope_payment_request_id=None, uni5pay_transaction_id=None,
        )
        await kiosk_pay("plan-a", 1, body, {"company_id": "company-a"})
        assert store.payments.rows[0]["method"] == "bank"
        assert store.rent_checkouts.rows[0]["status"] == "pending"
        response.assert_awaited_once()

    asyncio.run(scenario())


def test_admin_installment_bank_uses_pending_checkout_claim(installment_store, monkeypatch):
    import payment_plans

    store = installment_store

    async def scenario():
        await send_installments(store)
        await start()
        monkeypatch.setattr(payment_plans, "_build_pay_core", lambda db, helpers: _deps.plan_payment_core)
        router = payment_plans.make_router(store, {
            "new_id": lambda: "unused", "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
            "scope": lambda user: {"company_id": user["company_id"]},
            "company_id_of": lambda user: user["company_id"], "get_current_user": lambda: None,
            "require_role": lambda role: lambda: None, "create_payment_plan_with_deposit_guard": AsyncMock(),
        })
        endpoint = next(route.endpoint for route in router.routes
                        if route.path == "/payment-plans/{plan_id}/installments/{seq}/pay")
        body = SimpleNamespace(method="bank", cash_request_id=None, amount=30, note="")
        await endpoint("plan-a", 1, body, {"company_id": "company-a", "name": "Admin"})
        assert store.payments.rows[0]["method"] == "bank"
        assert store.rent_checkouts.rows[0]["status"] == "pending"

    asyncio.run(scenario())


def test_installment_cash_blocks_checkout_without_linked_invoices(installment_store):
    store = installment_store
    store.payment_plans.rows[0]["invoice_ids"] = []
    asyncio.run(send_installments(store))
    asyncio.run(start())
    body = SimpleNamespace(method="contant", cash_request_id="cash-request-0001", acknowledge_online_payment_risk=True)
    with pytest.raises(HTTPException, match="geen gekoppelde facturen"):
        asyncio.run(checkout.cash_installment_checkout_risk(body, copy.deepcopy(store.payment_plans.rows[0])))
    assert not store.payments.rows


def test_installment_online_status_started_before_cash_uses_updated_checkout(installment_store):
    store = installment_store
    asyncio.run(send_installments(store))
    asyncio.run(start())
    old_link = copy.deepcopy(store.rent_checkouts.rows[0])
    body = SimpleNamespace(method="contant", cash_request_id="cash-request-0001", acknowledge_online_payment_risk=True)

    async def scenario():
        entered, release = asyncio.Event(), asyncio.Event()

        async def provider(_link):
            entered.set()
            await release.wait()
            return {"status": "paid", "amount_cents": 3000, "currency": "SRD"}

        checkout._provider_tx.side_effect = provider
        online = asyncio.create_task(checkout._sync(old_link, force=True))
        await entered.wait()
        plan = copy.deepcopy(store.payment_plans.rows[0])
        async with checkout.cash_installment_checkout_claim(body, plan) as link:
            await _deps.plan_payment_core["pay_checkout_cash"](plan, 1, link["id"], body.cash_request_id, amount=30)
        release.set()
        return await online

    result = asyncio.run(scenario())
    assert result["status"] == "paid"
    booked_link = _deps.book_rent_checkout.await_args.args[0]
    assert booked_link["cash_modified"] is True
    assert booked_link["invoice_ids"] == ["invoice-a"]
    assert len(store.payments.rows) == 1


def test_installment_cash_online_allocation_across_multiple_plans(installment_store, monkeypatch):
    from routes.installment_checkout import send_automatic_installment_checkout

    store = installment_store
    store.invoices.rows[0]["amount"] = 30
    store.invoices.rows.append({**store.invoices.rows[0], "id": "invoice-b", "amount": 20})
    store.payment_plans.rows[0]["total_amount"] = 30
    store.payment_plans.rows.append({**store.payment_plans.rows[0], "id": "plan-b", "invoice_ids": ["invoice-b"], "total_amount": 20})
    store.payment_plan_installments.rows.pop()
    store.payment_plan_installments.rows.append({
        "id": "overdue-b", "plan_id": "plan-b", "sequence": 1, "amount": 20,
        "status": "pending", "due_date": "2000-02-01",
    })
    asyncio.run(send_automatic_installment_checkout(
        store.tenants.rows[0], "company-a", "SRD", ["overdue", "overdue-b"], {},
    ))
    asyncio.run(start())
    context = {
        "db": store, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
        "Optional": Optional, "List": List, "asyncio": asyncio,
        "_next_receipt_number": AsyncMock(return_value="B002"), "new_id": lambda: "online-payment",
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "_notify_tenant_payment": AsyncMock(), "_reconcile_power_after_payment": AsyncMock(),
        "_sync_plan_installments_with_invoice": AsyncMock(),
    }
    for function in ("_apply_payment_to_invoice", "_allocate_payment_to_invoices",
                     "_create_payment_doc", "_book_rent_checkout"):
        server_function(function, context)
    monkeypatch.setattr(_deps, "book_rent_checkout", AsyncMock(side_effect=context["_book_rent_checkout"]))
    body = SimpleNamespace(method="contant", cash_request_id="cash-request-0001", acknowledge_online_payment_risk=True)

    async def scenario():
        plan = copy.deepcopy(store.payment_plans.rows[0])
        async with checkout.cash_installment_checkout_claim(body, plan) as link:
            await _deps.plan_payment_core["pay_checkout_cash"](plan, 1, link["id"], body.cash_request_id, amount=30)
        checkout._provider_tx.return_value.update(status="paid", amount_cents=5000)
        return await checkout._sync(copy.deepcopy(store.rent_checkouts.rows[0]), force=True)

    result = asyncio.run(scenario())
    assert result["status"] == "paid"
    assert [invoice["paid_amount"] for invoice in store.invoices.rows] == [30, 20]
    assert store.payments.rows[1]["duplicate_receipt_amount"] == 30
    assert {row["invoice_id"] for row in store.payments.rows[1]["allocations"]} == {"invoice-b"}
    assert all("payment_claim_id" not in plan for plan in store.payment_plans.rows)


def test_installment_checkout_rejects_overlapping_plan_invoices(installment_store):
    store = installment_store
    store.payment_plans.rows.append({
        **store.payment_plans.rows[0], "id": "plan-b",
    })
    store.payment_plan_installments.rows.append({
        "id": "other-overdue", "plan_id": "plan-b", "sequence": 1, "amount": 20,
        "status": "pending", "due_date": "2000-02-01",
    })
    from routes.installment_checkout import send_automatic_installment_checkout
    result = asyncio.run(send_automatic_installment_checkout(
        store.tenants.rows[0], "company-a", "SRD", ["overdue", "other-overdue"], {},
    ))
    assert result is None
    assert not store.rent_checkouts.rows
    _deps.send_company_sms.assert_not_awaited()


def test_verified_checkout_allocates_fee_on_invoice_previously_marked_paid(store, monkeypatch):
    invoice = store.invoices.rows[0]
    invoice.update(amount=100, amount_due=120, paid_amount=100, status="paid")
    asyncio.run(send())
    asyncio.run(start())
    context = {
        "db": store, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
        "Optional": Optional, "List": List, "asyncio": asyncio,
        "_next_receipt_number": AsyncMock(return_value="B001"), "new_id": lambda: "payment-a",
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "_notify_tenant_payment": AsyncMock(), "_reconcile_power_after_payment": AsyncMock(),
        "_sync_plan_installments_with_invoice": AsyncMock(),
    }
    for function in ("_apply_payment_to_invoice", "_allocate_payment_to_invoices",
                     "_create_payment_doc", "_book_rent_checkout"):
        server_function(function, context)
    monkeypatch.setattr(_deps, "book_rent_checkout", AsyncMock(side_effect=context["_book_rent_checkout"]))
    checkout._provider_tx.return_value.update(status="paid", amount_cents=2000)
    result = asyncio.run(checkout._sync(copy.deepcopy(store.rent_checkouts.rows[0])))
    assert result["status"] == "paid"
    assert invoice["paid_amount"] == 120
    assert store.payments.rows[0]["allocations"][0]["amount"] == 20
    assert not store.payments.rows[0].get("credit_remaining")


@pytest.mark.parametrize("paid_amounts,expected_duplicate,fee", [
    ((0, 0), 0, 0), ((20, 40), 60, 0), ((40, 60), 100, 0), ((10, 0), 10, 20),
])
def test_verified_checkout_uses_real_invoice_allocation_and_preserves_every_cent(
    store, monkeypatch, paid_amounts, expected_duplicate, fee,
):
    first = store.invoices.rows[0]
    first.update({"amount": 40, "amount_due": 40 + fee, "period_month": 11})
    store.invoices.rows.extend([
        {**first, "id": "invoice-b", "amount": 60, "amount_due": 60, "period_month": 12},
        {**first, "id": "not-selected", "amount": 700, "period_month": 10},
    ])
    asyncio.run(checkout.send_checkout(checkout.CheckoutIn(invoice_ids=["invoice-a", "invoice-b"]), USER))
    asyncio.run(checkout.start_payment(
        TOKEN, checkout.StartIn(method="mope", invoice_ids=["invoice-a", "invoice-b"]), Response(),
    ))
    for row, amount in zip(store.invoices.rows[:2], paid_amounts):
        row.update({"paid_amount": amount, "status": "paid" if amount == row["amount_due"] else "partial"})
    published = []

    async def publish(channel, event):
        published.append((copy.deepcopy(store.rent_checkouts.rows[0]), copy.deepcopy(store.payments.rows)))

    bus = AsyncMock(side_effect=publish)
    kiosk = AsyncMock()
    context = {
        "db": store, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
        "Optional": Optional, "List": List, "asyncio": asyncio,
        "_next_receipt_number": AsyncMock(return_value="B001"), "new_id": lambda: "payment-a",
        "iso": lambda date: date.isoformat(), "now_utc": checkout._now,
        "_notify_tenant_payment": AsyncMock(), "_reconcile_power_after_payment": AsyncMock(),
        "_sync_plan_installments_with_invoice": AsyncMock(),
        "_bus_publish": bus, "_kb_publish": kiosk,
        "_sse_channel": lambda cid: f"admin:{cid}",
        "_kiosk_admin_channel": lambda cid: f"kiosk-admin:{cid}",
    }
    for function in ("_apply_payment_to_invoice", "_allocate_payment_to_invoices",
                     "_create_payment_doc", "_book_rent_checkout", "_sse_broadcast"):
        server_function(function, context)
    monkeypatch.setattr(_deps, "book_rent_checkout", AsyncMock(side_effect=context["_book_rent_checkout"]))
    monkeypatch.setattr(_deps, "broadcast_company_event", AsyncMock(side_effect=context["_sse_broadcast"]))
    checkout._provider_tx.return_value["amount_cents"] = (100 + fee) * 100
    checkout._provider_tx.return_value["status"] = "paid"
    result = asyncio.run(checkout._sync(copy.deepcopy(store.rent_checkouts.rows[0])))
    assert result["status"] == "paid"
    payment = store.payments.rows[0]
    allocations = payment.get("allocations", [])
    assert sum(item["amount"] for item in allocations) + payment.get("duplicate_receipt_amount", 0) == 100 + fee
    assert payment.get("duplicate_receipt_amount", 0) == expected_duplicate
    assert payment.get("credit_remaining", 0) == 0
    assert payment.get("duplicate_receipt_state") == ("review" if expected_duplicate else None)
    assert {item["invoice_id"] for item in allocations} <= {"invoice-a", "invoice-b"}
    assert store.invoices.rows[2]["paid_amount"] == 0
    assert all(row["status"] == "paid" for row in store.invoices.rows[:2])
    assert result["live_update_sent"] is True
    assert len(published) == 1
    committed_checkout, committed_payments = published[0]
    assert committed_checkout["status"] == "paid"
    assert committed_checkout["payment_id"] == payment["id"]
    assert committed_payments == store.payments.rows
    bus.assert_awaited_once_with(
        "admin:company-a", {"type": "change", "path": "/api/payments", "method": "POST"},
    )
    kiosk.assert_awaited_once_with(
        "kiosk-admin:company-a", {"type": "data_changed", "path": "/api/payments"},
    )
    asyncio.run(checkout._sync(copy.deepcopy(store.rent_checkouts.rows[0])))
    assert len(store.payments.rows) == 1
    bus.assert_awaited_once()
    kiosk.assert_awaited_once()
