import ast
import asyncio
import copy
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import Literal, Optional
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import Depends, FastAPI, HTTPException
from fastapi.testclient import TestClient
from pydantic import BaseModel, Field

import payment_audit


@pytest.fixture
def store():
    state = SimpleNamespace(
        tenant={
            "id": "tenant-1", "company_id": "company-1", "status": "archived",
            "name": "Testhuurder", "outstanding_after_move_out": 9000,
            "currency_at_move_out": "SRD", "move_out_deposit_id": "deposit-1",
            "archived_apartment_number": "HUIS 3A", "move_out_date": "2026-10-01",
        },
        user={"id": "admin-1", "role": "admin", "name": "Beheerder", "active_company_id": "company-1"},
        before_update=None,
    )

    def matches(query):
        if state.tenant is None:
            return False
        for key, value in query.items():
            if key == "debt_write_offs.0":
                if bool(state.tenant.get("debt_write_offs")) != value["$exists"]:
                    return False
            elif isinstance(value, dict) and "$in" in value:
                if state.tenant.get(key) not in value["$in"]:
                    return False
            elif isinstance(value, dict) and "$exists" in value:
                if (key in state.tenant) != value["$exists"]:
                    return False
            elif state.tenant.get(key) != value:
                return False
        return True

    async def find_one(query, *args):
        return copy.deepcopy(state.tenant) if matches(query) else None

    async def update_one(query, update):
        if state.before_update:
            callback, state.before_update = state.before_update, None
            callback()
        if not matches(query):
            return SimpleNamespace(modified_count=0, matched_count=0)
        previous = copy.deepcopy(state.tenant)
        state.tenant.update(copy.deepcopy(update.get("$set", {})))
        for key, value in update.get("$push", {}).items():
            state.tenant.setdefault(key, []).append(copy.deepcopy(value))
        for key in update.get("$unset", {}):
            state.tenant.pop(key, None)
        return SimpleNamespace(modified_count=int(state.tenant != previous), matched_count=1)

    async def delete_one(query):
        if matches(query):
            state.tenant = None

    async def current_user():
        if state.user is None:
            raise HTTPException(status_code=401, detail="Niet ingelogd")
        return state.user

    def collection():
        return SimpleNamespace(
            insert_one=AsyncMock(), update_many=AsyncMock(), update_one=AsyncMock(), delete_many=AsyncMock(),
            find_one=AsyncMock(return_value=None),
        )

    db = SimpleNamespace(
        tenants=SimpleNamespace(find_one=AsyncMock(side_effect=find_one), update_one=AsyncMock(side_effect=update_one),
                                delete_one=AsyncMock(side_effect=delete_one)),
        payments=collection(), kasgeld=collection(), invoices=collection(), contracts=collection(),
        deposits=collection(), payment_plans=collection(), landing_assets=collection(),
        kiosk_stripe_payments=SimpleNamespace(find_one=AsyncMock(return_value={
            "tenant_id": "tenant-1", "company_id": "company-1", "amount": 9000, "currency": "SRD", "method": "card",
        })),
    )
    class EmptyInvoices:
        def sort(self, *args):
            return self

        def __aiter__(self):
            return self

        async def __anext__(self):
            raise StopAsyncIteration

    db.invoices.find = Mock(return_value=EmptyInvoices())
    source = Path(__file__).resolve().parents[1] / "server.py"
    names = {
        "scope", "require_role", "WriteOffDebtIn", "SettleDebtIn", "write_off_archived_debt",
        "kiosk_settle_archived_debt", "delete_archived_tenant",
        "_consume_archived_debt_payment", "_settle_archived_debt", "_book_debt_checkout",
        "ReactivateIn", "tenant_reactivate",
    }
    nodes = [
        node for node in ast.parse(source.read_text(encoding="utf-8")).body
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node.name in names
    ]
    for node in nodes:
        node.decorator_list = []
    @asynccontextmanager
    async def cash_debt_checkout_claim(*args):
        yield None

    namespace = {
        "__name__": __name__, "db": db, "Depends": Depends, "get_current_user": current_user,
        "get_kiosk_session": lambda: {"company_id": "company-1"}, "HTTPException": HTTPException, "BaseModel": BaseModel,
        "Field": Field, "Literal": Literal, "Optional": Optional, "payment_audit": payment_audit,
        "new_id": Mock(return_value="write-off-1"), "now_utc": lambda: "2026-12-04T17:00:00Z",
        "iso": lambda value: value, "_next_receipt_number": AsyncMock(),
        "_company_stripe_routes": SimpleNamespace(consume_kiosk_stripe_payment=AsyncMock()),
        "_company_mope_routes": SimpleNamespace(consume_mope_payment=AsyncMock()),
        "_rent_checkout_routes": SimpleNamespace(cash_debt_checkout_claim=cash_debt_checkout_claim),
        "_company_uni5pay_routes": SimpleNamespace(
            PAYMENT_METHODS=("uni5pay_qr", "uni5pay_link"), consume_uni5pay_payment=AsyncMock(),
        ),
    }
    namespace["_next_receipt_number"].return_value = "KW-1"
    # Isolated handlers: never import the live server or connect to its database.
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(source), "exec"), namespace)
    app = FastAPI()
    app.post("/tenants/{tenant_id}/write-off-debt")(namespace["write_off_archived_debt"])
    app.delete("/tenants/{tenant_id}/permanent")(namespace["delete_archived_tenant"])
    app.post("/kiosk/tenants/{tenant_id}/settle-debt")(namespace["kiosk_settle_archived_debt"])
    app.post("/tenants/{tenant_id}/reactivate")(namespace["tenant_reactivate"])
    with TestClient(app) as client:
        yield SimpleNamespace(state=state, db=db, client=client, handlers=SimpleNamespace(**namespace))


def write_off(store, **overrides):
    return store.client.post("/tenants/tenant-1/write-off-debt", json={
        "reason": "  Herhaalde herinneringen zonder reactie  ", "expected_amount": 9000, **overrides,
    })


@pytest.mark.parametrize("role", ["admin", "superadmin", "boekhouder"])
def test_authorized_write_off_is_atomic_audited_and_never_a_payment_or_cash_expense(store, role):
    store.state.user["role"] = role
    store.state.tenant["currency_at_move_out"] = "USD"
    response = write_off(store)
    assert response.status_code == 200
    entry = response.json()["write_off"]
    assert entry == {
        "id": "write-off-1", "amount": 9000, "currency": "USD",
        "reason": "Herhaalde herinneringen zonder reactie", "created_at": "2026-12-04T17:00:00Z",
        "created_by": "admin-1", "created_by_name": "Beheerder",
        "apartment_number": "HUIS 3A", "move_out_date": "2026-10-01",
    }
    assert store.state.tenant["outstanding_after_move_out"] == 0
    assert store.state.tenant["debt_write_offs"] == [entry]
    query, update = store.db.tenants.update_one.await_args.args
    assert query["company_id"] == "company-1"
    assert query["status"] == "archived"
    assert query["outstanding_after_move_out"] == 9000
    assert query["move_out_deposit_id"] == "deposit-1"
    assert update == {"$set": {"outstanding_after_move_out": 0}, "$push": {"debt_write_offs": entry}}
    store.db.payments.insert_one.assert_not_awaited()
    store.db.kasgeld.insert_one.assert_not_awaited()
    store.db.invoices.update_one.assert_not_awaited()
    assert "debt_settled_at" not in store.state.tenant


@pytest.mark.parametrize("user", [
    None, {"role": "tenant"}, {"role": "kiosk"},
])
def test_unauthorized_users_cannot_write_off(store, user):
    store.state.user = user
    assert write_off(store).status_code in (401, 403)
    store.db.tenants.find_one.assert_not_awaited()
    store.db.tenants.update_one.assert_not_awaited()


def test_staff_can_write_off_archived_debt(store):
    store.state.user["staff"] = True
    assert write_off(store).status_code == 200


@pytest.mark.parametrize("change", [{"company_id": "other-company"}, {"status": "active"}])
def test_company_and_archived_tenant_scope_are_enforced(store, change):
    store.state.tenant.update(change)
    assert write_off(store).status_code == 404
    store.db.tenants.update_one.assert_not_awaited()


def test_superadmin_must_select_a_company(store):
    store.state.user.update(role="superadmin", active_company_id=None)
    assert write_off(store).status_code == 400
    store.db.tenants.find_one.assert_not_awaited()


@pytest.mark.parametrize("body", [
    {"reason": ""}, {"reason": " \n "}, {"reason": "x" * 1001},
    {"expected_amount": 0}, {"expected_amount": -1},
])
def test_invalid_confirmation_is_rejected_without_writing(store, body):
    assert write_off(store, **body).status_code in (400, 422)
    store.db.tenants.update_one.assert_not_awaited()


@pytest.mark.parametrize("amount", [0, -1, 8500])
def test_paid_or_changed_debt_cannot_be_written_off_using_a_stale_confirmation(store, amount):
    store.state.tenant["outstanding_after_move_out"] = amount
    assert write_off(store).status_code == 409
    store.db.tenants.update_one.assert_not_awaited()


@pytest.mark.parametrize("change", [
    {"outstanding_after_move_out": 0}, {"status": "active"}, {"status": "deleting"},
    {"move_out_deposit_id": "new-move-out"},
])
def test_concurrent_payment_reactivation_deletion_or_new_departure_prevents_write_off(store, change):
    store.state.before_update = lambda: store.state.tenant.update(change)
    assert write_off(store).status_code == 409
    assert not store.state.tenant.get("debt_write_offs")


def test_repeated_confirmation_and_collection_after_write_off_do_not_book_money(store):
    assert write_off(store).status_code == 200
    assert write_off(store).status_code == 409
    with pytest.raises(HTTPException) as error:
        asyncio.run(store.handlers.kiosk_settle_archived_debt(
            "tenant-1", store.handlers.SettleDebtIn(method="contant"), {"company_id": "company-1"},
        ))
    assert error.value.status_code == 400
    assert len(store.state.tenant["debt_write_offs"]) == 1
    store.db.payments.insert_one.assert_not_awaited()
    store.db.kasgeld.insert_one.assert_not_awaited()


def test_collection_already_in_progress_loses_its_claim_if_write_off_wins(store):
    store.state.before_update = lambda: store.state.tenant.update(outstanding_after_move_out=0)
    with pytest.raises(HTTPException) as error:
        asyncio.run(store.handlers.kiosk_settle_archived_debt(
            "tenant-1", store.handlers.SettleDebtIn(method="contant"), {"company_id": "company-1"},
        ))
    assert error.value.status_code == 409
    store.db.payments.insert_one.assert_not_awaited()


def test_write_off_history_cannot_be_permanently_deleted(store):
    assert write_off(store).status_code == 200
    assert store.client.delete("/tenants/tenant-1/permanent").status_code == 409
    store.db.tenants.delete_one.assert_not_awaited()
    store.db.invoices.delete_many.assert_not_awaited()


def test_permanent_deletion_cannot_race_a_new_write_off(store):
    store.state.before_update = lambda: store.state.tenant.update(debt_write_offs=[{"id": "just-written-off"}])
    assert store.client.delete("/tenants/tenant-1/permanent").status_code == 409
    store.db.tenants.delete_one.assert_not_awaited()
    store.db.invoices.delete_many.assert_not_awaited()


def test_interrupted_deletion_without_financial_history_can_be_retried(store):
    store.state.tenant["status"] = "deleting"
    assert store.client.delete("/tenants/tenant-1/permanent").status_code == 200
    store.db.tenants.delete_one.assert_awaited_once()


@pytest.mark.parametrize("method,field,provider", [
    ("creditcard", "stripe_payment_intent_id", "_company_stripe_routes"),
    ("ideal", "stripe_payment_intent_id", "_company_stripe_routes"),
    ("mope", "mope_payment_request_id", "_company_mope_routes"),
    ("uni5pay_qr", "uni5pay_transaction_id", "_company_uni5pay_routes"),
    ("uni5pay_link", "uni5pay_transaction_id", "_company_uni5pay_routes"),
])
def test_online_debt_is_booked_with_verified_provider_proof(store, method, field, provider):
    if method == "ideal":
        store.db.kiosk_stripe_payments.find_one.return_value["method"] = "ideal"
    response = store.client.post("/kiosk/tenants/tenant-1/settle-debt", json={ "method": method, field: "verified-id" })
    assert response.status_code == 200
    assert response.json()["amount"] == 9000
    doc = store.db.payments.insert_one.await_args.args[0]
    assert doc["method"] == method
    assert doc[field] == "verified-id"
    assert doc["kind"] == "restschuld"
    assert store.state.tenant["outstanding_after_move_out"] == 0
    module = getattr(store.handlers, provider)
    consume = getattr(module, next(key for key in vars(module) if key.startswith("consume_")))
    consume.assert_awaited_once()
    if method not in ("creditcard", "ideal"):
        assert consume.await_args.kwargs["tenant_id"] == "tenant-1"
        assert consume.await_args.kwargs["company_id"] == "company-1"
        assert consume.await_args.kwargs["amount"] == 9000
        assert consume.await_args.kwargs["currency"] == "SRD"


@pytest.mark.parametrize("body", [
    {"method": "creditcard"}, {"method": "ideal"}, {"method": "mope"}, {"method": "uni5pay_qr"}, {"method": "uni5pay_link"},
    {"method": "bank", "stripe_payment_intent_id": "unexpected"},
    {"method": "contant", "mope_payment_request_id": "unexpected"},
    {"method": "contant", "uni5pay_transaction_id": "unexpected"},
])
def test_missing_or_mismatched_online_proof_restores_debt_without_booking_money(store, body):
    response = store.client.post("/kiosk/tenants/tenant-1/settle-debt", json=body)
    assert response.status_code == 400
    assert store.state.tenant["outstanding_after_move_out"] == 9000
    assert "debt_settled_at" not in store.state.tenant
    assert "debt_collection_id" not in store.state.tenant
    store.db.payments.insert_one.assert_not_awaited()


@pytest.mark.parametrize("tx", [
    None, {"amount": 1, "currency": "SRD", "method": "card"},
    {"amount": 9000, "currency": "USD", "method": "card"},
    {"amount": 9000, "currency": "SRD", "method": "ideal"},
])
def test_stripe_binding_and_full_amount_are_checked_before_consuming_payment(store, tx):
    store.db.kiosk_stripe_payments.find_one.return_value = tx
    response = store.client.post("/kiosk/tenants/tenant-1/settle-debt", json={
        "method": "creditcard", "stripe_payment_intent_id": "test-proof",
    })
    assert response.status_code == 400
    query = store.db.kiosk_stripe_payments.find_one.await_args.args[0]
    assert query["tenant_id"] == "tenant-1"
    assert query["company_id"] == "company-1"
    store.handlers._company_stripe_routes.consume_kiosk_stripe_payment.assert_not_awaited()
    assert store.state.tenant["outstanding_after_move_out"] == 9000
    store.db.payments.insert_one.assert_not_awaited()


def test_unpaid_provider_proof_does_not_clear_debt(store):
    store.handlers._company_uni5pay_routes.consume_uni5pay_payment.side_effect = HTTPException(400, "Nog niet betaald")
    response = store.client.post("/kiosk/tenants/tenant-1/settle-debt", json={
        "method": "uni5pay_qr", "uni5pay_transaction_id": "unpaid-proof",
    })
    assert response.status_code == 400
    assert store.state.tenant["outstanding_after_move_out"] == 9000
    store.db.payments.insert_one.assert_not_awaited()


def test_unconfigured_pin_is_not_accepted_as_an_online_or_cash_payment(store):
    response = store.client.post("/kiosk/tenants/tenant-1/settle-debt", json={"method": "pin"})
    assert response.status_code == 422
    store.db.tenants.update_one.assert_not_awaited()


def test_retry_after_a_lost_online_response_returns_the_existing_receipt_without_charging_again(store):
    store.state.tenant["outstanding_after_move_out"] = 0
    store.db.payments.find_one.return_value = {
        "id": "payment-1", "receipt_number": "KW-1", "amount": 9000, "currency": "SRD",
    }
    response = store.client.post("/kiosk/tenants/tenant-1/settle-debt", json={
        "method": "uni5pay_qr", "uni5pay_transaction_id": "already-booked",
    })
    assert response.status_code == 200
    assert response.json()["payment_id"] == "payment-1"
    query = store.db.payments.find_one.await_args.args[0]
    assert query == {
        "company_id": "company-1", "tenant_id": "tenant-1", "kind": "restschuld", "status": "approved",
        "method": "uni5pay_qr", "uni5pay_transaction_id": "already-booked",
    }
    store.db.tenants.update_one.assert_not_awaited()
    store.db.payments.insert_one.assert_not_awaited()
    store.handlers._company_uni5pay_routes.consume_uni5pay_payment.assert_not_awaited()


@pytest.mark.parametrize("operation", ["write-off", "collect", "delete", "reactivate"])
@pytest.mark.parametrize("racing", [False, True])
def test_sms_payment_reservation_blocks_financial_changes_and_deletion(store, operation, racing):
    reserve = lambda: store.state.tenant.update(debt_checkout_reservation="checkout-1")
    if racing:
        store.state.before_update = reserve
    else:
        reserve()
    if operation == "write-off":
        response = write_off(store)
    elif operation == "collect":
        response = store.client.post("/kiosk/tenants/tenant-1/settle-debt", json={"method": "contant"})
    elif operation == "reactivate":
        response = store.client.post("/tenants/tenant-1/reactivate", json={"apartment_id": None})
    else:
        response = store.client.delete("/tenants/tenant-1/permanent")
    assert response.status_code == 409
    assert store.state.tenant["outstanding_after_move_out"] == 9000
    assert store.state.tenant["status"] == "archived"
    assert not store.state.tenant.get("debt_write_offs")
    store.db.payments.insert_one.assert_not_awaited()


def debt_checkout(**overrides):
    return {
        "id": "checkout-1", "company_id": "company-1", "tenant_id": "tenant-1",
        "move_out_deposit_id": "deposit-1", "amount_cents": 900000, "currency": "SRD",
        "method": "mope", "provider_id": "verified-provider-id", **overrides,
    }


def test_sms_checkout_uses_existing_debt_booking_and_consumes_proof_once(store):
    store.state.tenant["debt_checkout_reservation"] = "checkout-1"
    result = asyncio.run(store.handlers._book_debt_checkout(debt_checkout()))
    assert result == {"id": "write-off-1", "receipt_number": "KW-1"}
    assert store.state.tenant["outstanding_after_move_out"] == 0
    consume = store.handlers._company_mope_routes.consume_mope_payment
    consume.assert_awaited_once_with(
        "verified-provider-id", company_id="company-1", tenant_id="tenant-1", amount=9000, currency="SRD",
    )
    payment = store.db.payments.insert_one.await_args.args[0]
    assert payment["rent_checkout_id"] == "checkout-1" and payment["kind"] == "restschuld"
    store.db.kasgeld.insert_one.assert_not_awaited()


@pytest.mark.parametrize("change", [
    {"move_out_deposit_id": "new-departure"}, {"amount_cents": 100}, {"currency": "USD"}, {"id": "different-checkout"},
])
def test_sms_proof_cannot_be_applied_to_another_departure_balance_or_reservation(store, change):
    store.state.tenant["debt_checkout_reservation"] = "checkout-1"
    with pytest.raises(HTTPException):
        asyncio.run(store.handlers._book_debt_checkout(debt_checkout(**change)))
    assert store.state.tenant["outstanding_after_move_out"] == 9000
    store.db.payments.insert_one.assert_not_awaited()
    store.handlers._company_mope_routes.consume_mope_payment.assert_not_awaited()
