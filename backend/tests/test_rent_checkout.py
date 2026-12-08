import ast
import asyncio
import copy
import hashlib
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import List, Literal, Optional
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import Body, Depends, HTTPException, Response
from pydantic import BaseModel, ValidationError

from routes import _deps

_deps.require_role = lambda role: lambda: None
_deps.get_current_user = lambda: None
_deps.get_kiosk_session = lambda: None
_deps.get_tenant_session = lambda: None

from routes import rent_checkout as checkout
from models import PaymentIn

METHODS = checkout._methods
PROVIDER_TX = checkout._provider_tx
TOKEN = "a" * 32
USER = {"role": "admin", "company_id": "company-a"}
REAL_SLEEP = asyncio.sleep


def matches(row, query):
    for key, value in query.items():
        if "." in key:
            field, nested = key.split(".", 1)
            if not any(item.get(nested) == value for item in row.get(field, [])):
                return False
        elif key == "$or":
            if not any(matches(row, option) for option in value):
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
        elif isinstance(row.get(key), list):
            if value not in row[key]:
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

    def find(self, query, *args):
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

    async def insert_one(self, row):
        self.rows.append(copy.deepcopy(row))

    async def insert_many(self, rows):
        self.rows.extend(copy.deepcopy(rows))

    async def delete_many(self, query):
        self.rows[:] = [row for row in self.rows if not matches(row, query)]

    async def count_documents(self, query):
        return sum(matches(row, query) for row in self.rows)

    async def find_one_and_update(self, query, update):
        for row in self.rows:
            if matches(row, query):
                previous = copy.deepcopy(row)
                row.update(update.get("$set", {}))
                for key, value in update.get("$push", {}).items():
                    row.setdefault(key, []).append(copy.deepcopy(value))
                for key in update.get("$unset", {}):
                    row.pop(key, None)
                return previous
        return None

    async def update_one(self, query, update):
        result = await self.find_one_and_update(query, update)
        return SimpleNamespace(modified_count=int(result is not None))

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
        invoices=Collection([invoice]), rent_checkouts=Collection(), payments=Collection(),
        tenants=Collection([{"id": "tenant-a", "company_id": "company-a", "phone": "+5978123456",
                             "name": "Private tenant", "apartment_id": "apartment-a"}]),
        companies=Collection([{"id": "company-a", "name": "Landlord A"}]),
        kiosk_stripe_payments=Collection(),
    )
    async def enrich(rows):
        return [{**row, "remaining_amount": max(0, row["amount"] - row["paid_amount"])} for row in rows]

    monkeypatch.setattr(_deps, "db", db)
    monkeypatch.setattr(_deps, "company_id_of", lambda user: user.get("company_id"))
    monkeypatch.setattr(_deps, "new_id", lambda: f"checkout-{len(db.rent_checkouts.rows)}")
    monkeypatch.setattr(_deps, "enrich_rent_invoices", enrich)
    monkeypatch.setattr(_deps, "get_company_section", AsyncMock(return_value={"enabled": True, "sms_from": "Rental"}))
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


async def start(method="mope"):
    return await checkout.start_payment(TOKEN, checkout.StartIn(method=method), Response())


def test_sms_is_explicit_scoped_and_only_token_hash_is_stored(store):
    result = asyncio.run(send())
    link = store.rent_checkouts.rows[0]
    assert link["token_hash"] == hashlib.sha256(TOKEN.encode()).hexdigest()
    assert TOKEN not in str(link) and TOKEN not in str(result)
    assert link["sms_status"] == "accepted"
    assert (link["expires_at"] - link["created_at"]).days == 7
    args = _deps.send_company_sms.await_args.args
    assert args[0] == "company-a" and args[2] == "+5978123456"
    assert f"https://app.example.test/huur/{TOKEN}" in args[3]
    checkout.mope._create_request.assert_not_awaited()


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


def test_public_summary_has_no_tenant_pii_or_completed_payment_secrets(store):
    asyncio.run(send())
    response = Response()
    result = asyncio.run(checkout.checkout(TOKEN, response))
    assert "Private tenant" not in str(result) and "+5978123456" not in str(result)
    assert "tenant_id" not in result and "company_id" not in result
    assert response.headers["Cache-Control"] == "no-store"
    store.rent_checkouts.rows[0].update({"status": "paid", "receipt_number": "B001",
                                       "payment": {"client_secret": "fixture-secret"}})
    store.invoices.rows.clear()
    result = asyncio.run(checkout.checkout(TOKEN, Response()))
    assert result["receipt_number"] == "B001" and "payment" not in result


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
    assert store.invoices.rows[0]["rent_checkout_reservation"] == "checkout-0"


def test_uncertain_creation_blocks_retries(store):
    asyncio.run(send())
    checkout.mope._create_request.side_effect = TimeoutError()
    with pytest.raises(HTTPException, match="geen tweede betaling"):
        asyncio.run(start())
    result = asyncio.run(start())
    assert result["status"] == "review"
    checkout.mope._create_request.assert_awaited_once()


def test_verified_payment_books_once_even_after_link_expires(store):
    asyncio.run(send())
    asyncio.run(start())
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


@pytest.mark.parametrize("change", [{"amount_cents": 1}, {"currency": "USD"}])
def test_mismatched_provider_data_never_books(store, change):
    asyncio.run(send())
    asyncio.run(start())
    checkout._provider_tx.return_value.update({"status": "paid", **change})
    with pytest.raises(HTTPException, match="niet overeen"):
        asyncio.run(checkout._sync(store.rent_checkouts.rows[0]))
    _deps.book_rent_checkout.assert_not_awaited()
    checkout.mope.consume_mope_payment.assert_not_awaited()
    _deps.broadcast_company_event.assert_not_awaited()


def test_booking_failure_keeps_reservation_and_requires_review(store):
    asyncio.run(send())
    asyncio.run(start())
    checkout._provider_tx.return_value["status"] = "paid"
    _deps.book_rent_checkout.side_effect = RuntimeError("allocation unavailable")
    with pytest.raises(HTTPException, match="Betaal niet opnieuw"):
        asyncio.run(checkout._sync(store.rent_checkouts.rows[0]))
    assert store.rent_checkouts.rows[0]["status"] == "review"
    assert store.invoices.rows[0]["rent_checkout_reservation"] == "checkout-0"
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
        with pytest.raises(HTTPException, match="transactiegegevens"):
            asyncio.run(PROVIDER_TX(link))
    else:
        assert asyncio.run(PROVIDER_TX(link))["status"] == "paid"
    retrieve.assert_called_once_with("pi_fixture", api_key="sk_test_fixture")


def server_function(name, namespace):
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
    assert _deps.send_company_sms.await_args.args[3].startswith("Restschuld SRD 100.00.")
    assert debt_store.tenants.rows == before and not debt_store.payments.rows
    checkout.mope._create_request.assert_not_awaited()
    _deps.book_debt_checkout.assert_not_awaited()
    summary = asyncio.run(checkout.checkout(TOKEN, Response()))
    assert summary["kind"] == "restschuld" and summary["amount"] == 100
    assert summary["invoices"] == [] and summary["methods"]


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
        "__name__": __name__, "db": debt_store, "BaseModel": BaseModel, "Literal": Literal, "Optional": Optional,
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


@pytest.mark.parametrize("status", ["cancelled", "expired", "failed"])
def test_failed_debt_provider_payment_releases_balance_without_booking(debt_store, status):
    send_debt()
    asyncio.run(start())
    checkout._provider_tx.return_value["status"] = status
    assert asyncio.run(checkout.checkout(TOKEN, Response()))["status"] == "failed"
    assert "debt_checkout_reservation" not in debt_store.tenants.rows[0]
    assert debt_store.tenants.rows[0]["outstanding_after_move_out"] == 100
    _deps.book_debt_checkout.assert_not_awaited()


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
    assert sent.args[3].startswith("Graag betalen.\nHuurbetaling SRD 100.00.")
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


@pytest.mark.parametrize("remaining,allocated,credit", [(100, 100, 0), (20, 20, 80), (0, 0, 100)])
def test_booking_preserves_selection_and_overpayment_credit(store, remaining, allocated, credit):
    asyncio.run(send())
    store.invoices.rows[0]["paid_amount"] = 100 - remaining
    link = {**store.rent_checkouts.rows[0], "method": "mope", "provider_id": "provider-a"}
    async def create(body, **kwargs):
        assert body.invoice_ids == ["invoice-a"] and body.amount == 100
        assert body.mope_payment_request_id == "provider-a"
        assert kwargs["company_id"] == "company-a"
        if remaining == 0:
            assert kwargs["bank_statement_metadata"]["credit_remaining"] == 100
        payment = {"id": "payment-a", "receipt_number": "B001", "company_id": "company-a",
                   "allocations": [{"amount": allocated}], "credit_remaining": credit}
        await store.payments.insert_one(payment)
        return payment
    book = server_function("_book_rent_checkout", {
        "db": store, "HTTPException": HTTPException, "PaymentIn": PaymentIn,
        "_create_payment_doc": create,
    })
    assert asyncio.run(book(link))["receipt_number"] == "B001"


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


@pytest.mark.parametrize("paid_amounts,expected_credit", [((0, 0), 0), ((20, 40), 60), ((40, 60), 100)])
def test_verified_checkout_uses_real_invoice_allocation_and_preserves_every_cent(
    store, monkeypatch, paid_amounts, expected_credit,
):
    first = store.invoices.rows[0]
    first.update({"amount": 40, "period_month": 11})
    store.invoices.rows.extend([
        {**first, "id": "invoice-b", "amount": 60, "period_month": 12},
        {**first, "id": "not-selected", "amount": 700, "period_month": 10},
    ])
    asyncio.run(checkout.send_checkout(checkout.CheckoutIn(invoice_ids=["invoice-a", "invoice-b"]), USER))
    asyncio.run(start())
    for row, amount in zip(store.invoices.rows[:2], paid_amounts):
        row.update({"paid_amount": amount, "status": "paid" if amount == row["amount"] else "partial"})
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
    checkout._provider_tx.return_value["status"] = "paid"
    result = asyncio.run(checkout._sync(copy.deepcopy(store.rent_checkouts.rows[0])))
    assert result["status"] == "paid"
    payment = store.payments.rows[0]
    allocations = payment.get("allocations", [])
    assert sum(item["amount"] for item in allocations) + payment.get("credit_remaining", 0) == 100
    assert payment.get("credit_remaining", 0) == expected_credit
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
