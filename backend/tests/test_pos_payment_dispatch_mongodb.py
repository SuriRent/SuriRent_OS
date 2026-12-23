import asyncio
import hashlib
import os
import re
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from bson.int64 import Int64
from fastapi import Depends, HTTPException, Response
from motor.motor_asyncio import AsyncIOMotorClient

import pos_payment_dispatch as dispatch
import pos_connector_registry as registry
import pos_obligation_guard as guard
from test_rent_checkout import server_function


def test_pos_dispatch_is_durable_scoped_and_never_approves_a_payment():
    url = os.environ.get("TEST_MONGO_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        db_name = f"surirent_pos_dispatch_{uuid.uuid4().hex}"
        db = client[db_name]
        params = {
            "company_id": "company", "obligation_kind": "invoice", "obligation_id": "invoice-1",
            "connector_id": "connector-1", "amount_cents": 1025, "currency": "SRD",
        }
        try:
            reserved = await asyncio.gather(*(dispatch.reserve(db, **params) for _ in range(10)))
            transaction_id = reserved[0]["transaction_id"]
            assert all(item["transaction_id"] == transaction_id and item["state"] == "queued"
                       and item["mode"] == "live" for item in reserved)
            assert await db.pos_terminal_operations.count_documents({}) == 1
            for changes in ({"amount_cents": 1026}, {"connector_id": "connector-2"}, {"currency": "USD"}):
                with pytest.raises(HTTPException) as error:
                    await dispatch.reserve(db, **{**params, **changes})
                assert error.value.status_code == 409
            other = await dispatch.reserve(db, **{**params, "company_id": "other"})
            assert other["transaction_id"] != transaction_id
            identity = {key: params[key] for key in ("company_id", "obligation_kind", "obligation_id", "connector_id")}
            identity["transaction_id"] = transaction_id
            attempts = await asyncio.gather(
                *(dispatch.dispatch(db, **identity) for _ in range(10)), return_exceptions=True,
            )
            assert len([item for item in attempts if isinstance(item, dict)]) == 1
            assert len([item for item in attempts if isinstance(item, HTTPException) and item.status_code == 409]) == 9
            review_context = {
                "db": db, "HTTPException": HTTPException, "Response": Response, "Depends": Depends,
                "get_current_user": lambda: None, "company_id_of": lambda user: user["company_id"],
                "iso": lambda date: date.isoformat(), "now_utc": lambda: datetime.now(timezone.utc),
                "timedelta": timedelta,
            }
            overview = server_function("payment_review_needed", review_context)
            review_items = await overview(Response(), {"company_id": "company", "role": "admin"})
            pos_items = [row for row in review_items["items"] if row["kind"] == "pos-opdracht"]
            assert len(pos_items) == 1 and pos_items[0]["reference"] == "Opgegeven factuurreferentie invoice-1"
            assert "uitkomst is onzeker" in pos_items[0]["reason"]
            assert transaction_id not in str(review_items) and params["connector_id"] not in str(review_items)
            staff_items = await overview(Response(), {"company_id": "company", "role": "admin", "staff": True})
            assert not any(row["kind"] == "pos-opdracht" for row in staff_items["items"])
            assert (await dispatch.reserve(db, **params))["state"] == "dispatched"
            assert (await dispatch.status(db, company_id="company", obligation_kind="invoice",
                                          obligation_id="invoice-1"))["transaction_id"] == transaction_id
            with pytest.raises(HTTPException) as missing:
                await dispatch.status(db, company_id="third-company", obligation_kind="invoice", obligation_id="invoice-1")
            assert missing.value.status_code == 404
            with pytest.raises(HTTPException):
                await dispatch.dispatch(db, **identity)
            with pytest.raises(HTTPException):
                await dispatch.report_unverified(db, **{**identity, "connector_id": "other"},
                                                 report="unverified_terminal_success")
            pending = await dispatch.report_unverified(db, **identity, report="unverified_terminal_pending")
            assert pending["state"] == "dispatched"
            await db.pos_terminal_operations.update_one(
                {"transaction_id": transaction_id}, {"$set": {"terminal_report": "unexpected"}},
            )
            for report in ("unverified_terminal_pending", "unverified_terminal_success", "review"):
                with pytest.raises(HTTPException) as error:
                    await dispatch.report_unverified(db, **identity, report=report)
                assert error.value.status_code == 409
            assert (await db.pos_terminal_operations.find_one({"transaction_id": transaction_id}))["terminal_report"] == "unexpected"
            await db.pos_terminal_operations.update_one(
                {"transaction_id": transaction_id}, {"$set": {"terminal_report": "unverified_terminal_pending"}},
            )
            review = await dispatch.report_unverified(db, **identity, report="unverified_terminal_success")
            assert review["state"] == "review"
            assert review["terminal_report"] == "unverified_terminal_success"
            review_items = await overview(Response(), {"company_id": "company", "role": "admin"})
            assert any(row["kind"] == "pos-opdracht" and "niet geverifieerd" in row["reason"]
                       for row in review_items["items"])
            assert (await dispatch.report_unverified(db, **identity, report="unverified_terminal_success")) == review
            with pytest.raises(HTTPException):
                await dispatch.report_unverified(db, **identity, report="unverified_terminal_pending")
            assert (await dispatch.reserve(db, **params))["state"] == "review"
            assert await db.payments.count_documents({}) == 0
        finally:
            await client.drop_database(db_name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("changes", [
    {"amount_cents": 0}, {"amount_cents": True}, {"amount_cents": 1.5},
    {"currency": []}, {"connector_id": ""}, {"obligation_kind": "INVALID"},
])
def test_pos_reservation_rejects_invalid_input_without_writing(changes):
    class NoDatabase:
        def __getattr__(self, _name):
            pytest.fail("Invalid input must not access the database")

    params = {
        "company_id": "company", "obligation_kind": "invoice", "obligation_id": "invoice-1",
        "connector_id": "connector-1", "amount_cents": 1000, "currency": "SRD",
    }
    with pytest.raises(HTTPException) as error:
        asyncio.run(dispatch.reserve(NoDatabase(), **{**params, **changes}))
    assert error.value.status_code == 400


def test_invoice_coordination_inspection_is_scoped_read_only_and_never_authorizes_dispatch():
    url = os.environ.get("TEST_MONGO_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_pos_coordination_test_{uuid.uuid4().hex}"
        db = client[name]
        try:
            await db.tenants.insert_many([
                {"id": "tenant", "company_id": "company"},
                {"id": "tenant", "company_id": "other", "cash_rent_claim_id": "other-claim"},
            ])
            await db.invoices.insert_many([
                {"id": "invoice", "company_id": "company", "tenant_id": "tenant", "status": "open",
                 "currency": "SRD", "amount": 100, "paid_amount": 25},
                {"id": "invoice", "company_id": "other", "tenant_id": "tenant"},
            ])
            operation = await dispatch.reserve(
                db, company_id="company", obligation_kind="invoice", obligation_id="invoice",
                connector_id="secret-connector", amount_cents=7500, currency="SRD",
            )
            await db.pos_terminal_operations.insert_one({
                "_id": "foreign", "company_id": "other", "obligation_id": "invoice", "state": "review",
            })
            await db.rent_checkouts.insert_one({
                "id": "foreign", "company_id": "other", "tenant_id": "tenant", "status": "review",
            })
            await db.pos_invoice_preparations.insert_one({
                "_id": "foreign-preparation", "company_id": "other", "tenant_id": "tenant", "invoice_id": "invoice",
            })
            await db.invoices.insert_one({
                "id": "unrelated-invoice", "company_id": "company", "tenant_id": "another-tenant",
            })
            await db.pos_terminal_operations.insert_one({
                "_id": "unrelated-operation", "company_id": "company", "tenant_id": "another-tenant",
                "obligation_id": "unrelated-invoice",
            })
            await db.pos_invoice_preparations.insert_one({
                "_id": "unrelated-preparation", "company_id": "company", "tenant_id": "another-tenant",
                "invoice_id": "unrelated-invoice",
            })
            before_operation = await db.pos_terminal_operations.find_one({"transaction_id": operation["transaction_id"]})
            before_guard = await db.pos_obligation_guards.find_one({"company_id": "company"})
            result = await dispatch.inspect_invoice_coordination(db, company_id="company", invoice_id="invoice")
            assert result["invoice"] == result["tenant"] == "unique"
            assert result["operation_state"] == "queued"
            assert result["operation_guard"] == "valid" and result["guard"] == "matches"
            assert result["invoice_lock"] == "absent"
            assert result["cash_claim"] is False and result["online_claim"] is False
            assert result["balance_matches_operation"] is True
            assert result["known_conflicts"] == {
                "online_checkout": False, "unconfirmed_payment": False, "provider_history": False,
                "other_operation_same_reference": False,
            }
            assert result["provider_history_by_provider"] == {"uni5pay": False, "stripe": False, "mope": False}
            assert result["tenant_pos_history"] == {"other_operation": False, "preparation": False}
            assert result["company_pos_unlinked"] == {"operation": False, "preparation": False}
            assert result["dispatch_allowed"] is False
            assert operation["transaction_id"] not in str(result) and "secret-connector" not in str(result)
            assert await db.pos_terminal_operations.find_one({"transaction_id": operation["transaction_id"]}) == before_operation
            assert await db.pos_obligation_guards.find_one({"company_id": "company"}) == before_guard
            second_invoice = await db.invoices.insert_one({
                "id": "older-invoice", "company_id": "company", "tenant_id": "tenant",
            })
            legacy = await db.pos_terminal_operations.insert_one({
                "company_id": "company", "obligation_id": "older-invoice", "state": "review",
            })
            prep = await db.pos_invoice_preparations.insert_one({
                "company_id": "company", "invoice_id": "older-invoice",
            })
            history = await dispatch.inspect_invoice_coordination(db, company_id="company", invoice_id="invoice")
            assert history["tenant_pos_history"] == {"other_operation": True, "preparation": True}
            assert history["company_pos_unlinked"] == {"operation": True, "preparation": True}
            assert history["known_conflicts"]["other_operation_same_reference"] is False
            await db.pos_terminal_operations.delete_one({"_id": legacy.inserted_id})
            await db.pos_invoice_preparations.delete_one({"_id": prep.inserted_id})
            await db.invoices.delete_one({"_id": second_invoice.inserted_id})
            await db.invoices.insert_many([
                {"id": f"extra-{index}", "company_id": "company", "tenant_id": "tenant"}
                for index in range(99)
            ])
            history = await dispatch.inspect_invoice_coordination(db, company_id="company", invoice_id="invoice")
            assert history["tenant_pos_history"] == {"other_operation": False, "preparation": False}
            overflow = await db.invoices.insert_one({"id": "overflow", "company_id": "company", "tenant_id": "tenant"})
            history = await dispatch.inspect_invoice_coordination(db, company_id="company", invoice_id="invoice")
            assert history["tenant_pos_history"] == {"other_operation": None, "preparation": None}
            direct = await db.pos_terminal_operations.insert_one({
                "company_id": "company", "tenant_id": "tenant", "obligation_id": "unmapped",
            })
            direct_prep = await db.pos_invoice_preparations.insert_one({
                "company_id": "company", "tenant_id": "tenant", "invoice_id": "unmapped",
            })
            history = await dispatch.inspect_invoice_coordination(db, company_id="company", invoice_id="invoice")
            assert history["tenant_pos_history"] == {"other_operation": True, "preparation": True}
            await db.pos_terminal_operations.delete_one({"_id": direct.inserted_id})
            await db.pos_invoice_preparations.delete_one({"_id": direct_prep.inserted_id})
            await db.invoices.delete_one({"_id": overflow.inserted_id})
            await db.invoices.delete_many({"company_id": "company", "id": {"$regex": "^extra-"}})
            malformed_invoice = await db.invoices.insert_one({"company_id": "company", "tenant_id": "tenant", "id": []})
            history = await dispatch.inspect_invoice_coordination(db, company_id="company", invoice_id="invoice")
            assert history["tenant_pos_history"] == {"other_operation": None, "preparation": None}
            await db.invoices.delete_one({"_id": malformed_invoice.inserted_id})
            await db.pos_terminal_operations.update_one(
                {"transaction_id": operation["transaction_id"]}, {"$set": {"amount_cents": True}},
            )
            invalid_amount = await dispatch.inspect_invoice_coordination(db, company_id="company", invoice_id="invoice")
            assert invalid_amount["balance_matches_operation"] is None
            await db.pos_terminal_operations.update_one(
                {"transaction_id": operation["transaction_id"]}, {"$set": {"amount_cents": 7500}},
            )
            with pytest.raises(HTTPException) as missing:
                await dispatch.inspect_invoice_coordination(db, company_id="other", invoice_id="invoice")
            assert missing.value.status_code == 404

            await db.tenants.update_one(
                {"id": "tenant", "company_id": "company"},
                {"$set": {"cash_rent_claim_id": None, "online_rent_claim_id": "claim"}},
            )
            await db.invoices.update_one(
                {"id": "invoice", "company_id": "company"},
                {"$set": {"paid_amount": 30, "rent_checkout_reservation": "other-lock"}},
            )
            await db.rent_checkouts.insert_one({
                "id": "older", "company_id": "company", "tenant_id": "tenant",
                "status": "expired", "superseded_pending": True,
            })
            await db.payments.insert_one({
                "id": "unconfirmed", "company_id": "company", "tenant_id": "tenant", "status": "allocation_review",
            })
            await db.kiosk_uni5pay_payments.insert_one({
                "company_id": "company", "tenant_id": "tenant", "status": "pending",
            })
            await db.pos_terminal_operations.insert_one({
                "_id": "older-operation", "company_id": "company", "obligation_id": "invoice", "state": "review",
            })
            result = await dispatch.inspect_invoice_coordination(db, company_id="company", invoice_id="invoice")
            assert result["cash_claim"] is True and result["online_claim"] is True
            assert result["invoice_lock"] == "held" and result["balance_matches_operation"] is False
            assert all(result["known_conflicts"].values()) and result["dispatch_allowed"] is False

            await db.pos_obligation_guards.delete_one({"company_id": "company"})
            await db.invoices.insert_one({"id": "invoice", "company_id": "company", "tenant_id": "other"})
            result = await dispatch.inspect_invoice_coordination(db, company_id="company", invoice_id="invoice")
            assert result["guard"] == "missing" and result["invoice"] == "ambiguous"
            assert result["tenant"] == "unknown" and result["known_conflicts"] is None
            assert result["provider_history_by_provider"] is None
            assert result["tenant_pos_history"] is None
            assert result["balance_matches_operation"] is None and result["dispatch_allowed"] is False
            await db.invoices.delete_one({"id": "invoice", "company_id": "company", "tenant_id": "other"})
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            result = await dispatch.inspect_invoice_coordination(db, company_id="company", invoice_id="invoice")
            assert result["tenant"] == "ambiguous" and result["cash_claim"] is None
            assert result["known_conflicts"] is None and result["dispatch_allowed"] is False
            assert result["provider_history_by_provider"] is None
            await db.invoices.update_one(
                {"id": "invoice", "company_id": "company"}, {"$set": {"tenant_id": None}},
            )
            result = await dispatch.inspect_invoice_coordination(db, company_id="company", invoice_id="invoice")
            assert result["tenant"] == "invalid_reference" and result["online_claim"] is None
            assert result["dispatch_allowed"] is False
            await db.invoices.delete_one({"id": "invoice", "company_id": "company"})
            result = await dispatch.inspect_invoice_coordination(db, company_id="company", invoice_id="invoice")
            assert result["invoice"] == "missing" and result["known_conflicts"] is None
            assert result["dispatch_allowed"] is False
            await db.invoices.insert_one({"id": ["invoice"], "company_id": "company", "tenant_id": "tenant"})
            result = await dispatch.inspect_invoice_coordination(db, company_id="company", invoice_id="invoice")
            assert result["invoice"] == "invalid_reference" and result["tenant"] == "unknown"
            assert result["dispatch_allowed"] is False
            assert await db.payments.count_documents({"status": "approved"}) == 0
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_company_unlinked_pos_diagnostic_is_bounded_and_company_scoped():
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"pos_unlinked_diag_{uuid.uuid4().hex}"
        db = client[name]
        try:
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant",
                "status": "open", "currency": "SRD", "amount": 100, "paid_amount": 0,
            })
            await dispatch.reserve(
                db, company_id="company", obligation_kind="invoice", obligation_id="invoice",
                connector_id="connector", amount_cents=10000, currency="SRD",
            )
            await db.pos_terminal_operations.insert_one({
                "company_id": "foreign", "obligation_id": "secret-reference",
            })
            await db.pos_invoice_preparations.insert_one({
                "company_id": "foreign", "invoice_id": "secret-reference",
            })

            async def inspect():
                return await dispatch.inspect_invoice_coordination(db, company_id="company", invoice_id="invoice")

            result = await inspect()
            assert result["company_pos_unlinked"] == {"operation": False, "preparation": False}
            assert result["company_pos_unverified"] == {"operation": False, "preparation": False}
            assert "secret-reference" not in str(result)
            operation = await db.pos_terminal_operations.insert_one({
                "company_id": "company", "obligation_id": "private-reference",
            })
            prep = await db.pos_invoice_preparations.insert_one({
                "company_id": "company", "invoice_id": "private-reference",
            })
            result = await inspect()
            assert result["company_pos_unlinked"] == {"operation": True, "preparation": True}
            assert result["company_pos_unverified"] == {"operation": True, "preparation": True}
            await db.pos_terminal_operations.delete_one({"_id": operation.inserted_id})
            await db.pos_invoice_preparations.delete_one({"_id": prep.inserted_id})
            for value in (None, "", " tenant ", ["tenant"]):
                operation = await db.pos_terminal_operations.insert_one({
                    "company_id": "company", "tenant_id": value, "obligation_id": "private-reference",
                })
                prep = await db.pos_invoice_preparations.insert_one({
                    "company_id": "company", "tenant_id": value, "invoice_id": "private-reference",
                })
                result = await inspect()
                assert result["company_pos_unlinked"] == {"operation": True, "preparation": True}
                assert result["company_pos_unverified"] == {"operation": True, "preparation": True}
                assert "private-reference" not in str(result)
                await db.pos_terminal_operations.delete_one({"_id": operation.inserted_id})
                await db.pos_invoice_preparations.delete_one({"_id": prep.inserted_id})
            operation = await db.pos_terminal_operations.insert_one({
                "company_id": "company", "tenant_id": "other", "obligation_id": "private-reference",
            })
            prep = await db.pos_invoice_preparations.insert_one({
                "company_id": "company", "tenant_id": "other", "invoice_id": "private-reference",
            })
            await db.tenants.insert_one({"company_id": "foreign", "id": "other"})
            result = await inspect()
            assert result["company_pos_unlinked"] == {"operation": False, "preparation": False}
            assert result["company_pos_unverified"] == {"operation": True, "preparation": True}
            tenant = await db.tenants.insert_one({"company_id": "company", "id": "other"})
            assert (await inspect())["company_pos_unverified"] == {"operation": False, "preparation": False}
            malformed = await db.tenants.insert_one({"company_id": "company", "id": ["other"]})
            assert (await inspect())["company_pos_unverified"] == {"operation": None, "preparation": None}
            await db.tenants.delete_one({"_id": malformed.inserted_id})
            duplicate = await db.tenants.insert_one({"company_id": "company", "id": "other"})
            assert (await inspect())["company_pos_unverified"] == {"operation": True, "preparation": True}
            overflow_tenant = await db.tenants.insert_one({"company_id": "company", "id": "other"})
            assert (await inspect())["company_pos_unverified"] == {"operation": True, "preparation": True}
            await db.tenants.delete_one({"_id": overflow_tenant.inserted_id})
            await db.tenants.delete_one({"_id": duplicate.inserted_id})
            assert (await inspect())["company_pos_unverified"] == {"operation": False, "preparation": False}
            await db.pos_terminal_operations.delete_one({"_id": operation.inserted_id})
            await db.pos_invoice_preparations.delete_one({"_id": prep.inserted_id})
            await db.pos_terminal_operations.insert_many([
                {"company_id": "company", "tenant_id": "other", "obligation_id": f"other-{index}"}
                for index in range(100)
            ])
            await db.pos_invoice_preparations.insert_many([
                {"company_id": "company", "tenant_id": "other", "invoice_id": f"other-{index}"}
                for index in range(100)
            ])
            assert (await inspect())["company_pos_unlinked"] == {"operation": False, "preparation": False}
            assert (await inspect())["company_pos_unverified"] == {"operation": False, "preparation": False}
            await db.pos_terminal_operations.insert_one({
                "company_id": "company", "obligation_id": "overflow",
            })
            await db.pos_invoice_preparations.insert_one({
                "company_id": "company", "invoice_id": "overflow",
            })
            assert (await inspect())["company_pos_unlinked"] == {"operation": None, "preparation": None}
            assert (await inspect())["company_pos_unverified"] == {"operation": None, "preparation": None}
            await db.tenants.delete_one({"_id": tenant.inserted_id})
            assert (await inspect())["company_pos_unverified"] == {"operation": True, "preparation": True}
            await db.invoices.delete_one({"company_id": "company", "id": "invoice"})
            result = await inspect()
            assert result["invoice"] == "missing"
            assert result["company_pos_unlinked"] == {"operation": None, "preparation": None}
            assert result["dispatch_allowed"] is False and result["release_allowed"] is False
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_company_pos_invoice_diagnostic_is_bounded_and_company_scoped():
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"pos_invoice_diag_{uuid.uuid4().hex}"
        db = client[name]
        try:
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant",
                "status": "open", "currency": "SRD", "amount": 100, "paid_amount": 0,
            })
            await dispatch.reserve(
                db, company_id="company", obligation_kind="invoice", obligation_id="invoice",
                connector_id="connector", amount_cents=10000, currency="SRD",
            )
            await db.pos_terminal_operations.insert_one({
                "company_id": "foreign", "obligation_kind": "invoice", "obligation_id": "secret-reference",
            })
            await db.pos_invoice_preparations.insert_one({
                "company_id": "foreign", "invoice_id": "secret-reference",
            })

            async def inspect():
                return await dispatch.inspect_invoice_coordination(db, company_id="company", invoice_id="invoice")

            result = await inspect()
            assert result["company_pos_invoice_unverified"] == {"operation": False, "preparation": False}
            assert result["company_pos_invoice_tenant_mismatch"] == {"operation": False, "preparation": False}
            assert "secret-reference" not in str(result)
            operation = await db.pos_terminal_operations.insert_one({
                "company_id": "company", "tenant_id": "tenant",
                "obligation_kind": "invoice", "obligation_id": "private-reference",
            })
            prep = await db.pos_invoice_preparations.insert_one({
                "company_id": "company", "tenant_id": "tenant", "invoice_id": "private-reference",
            })
            await db.invoices.insert_one({"company_id": "foreign", "id": "private-reference"})
            result = await inspect()
            assert result["company_pos_invoice_unverified"] == {"operation": True, "preparation": True}
            assert result["company_pos_invoice_tenant_mismatch"] == {"operation": None, "preparation": None}
            assert "private-reference" not in str(result)
            invoice = await db.invoices.insert_one({
                "company_id": "company", "id": "private-reference", "tenant_id": "tenant",
            })
            assert (await inspect())["company_pos_invoice_unverified"] == {"operation": False, "preparation": False}
            assert (await inspect())["company_pos_invoice_tenant_mismatch"] == {"operation": False, "preparation": False}
            await db.pos_terminal_operations.update_one({"_id": operation.inserted_id}, {"$set": {"tenant_id": "different"}})
            await db.pos_invoice_preparations.update_one({"_id": prep.inserted_id}, {"$set": {"tenant_id": "different"}})
            result = await inspect()
            assert result["company_pos_invoice_tenant_mismatch"] == {"operation": True, "preparation": True}
            assert "different" not in str(result)
            await db.pos_invoice_preparations.update_one({"_id": prep.inserted_id}, {"$unset": {"tenant_id": ""}})
            assert (await inspect())["company_pos_invoice_tenant_mismatch"] == {"operation": True, "preparation": None}
            await db.pos_terminal_operations.update_one({"_id": operation.inserted_id}, {"$set": {"tenant_id": "tenant"}})
            await db.pos_invoice_preparations.update_one({"_id": prep.inserted_id}, {"$set": {"tenant_id": "tenant"}})
            await db.invoices.update_one({"_id": invoice.inserted_id}, {"$unset": {"tenant_id": ""}})
            assert (await inspect())["company_pos_invoice_tenant_mismatch"] == {"operation": None, "preparation": None}
            await db.invoices.update_one({"_id": invoice.inserted_id}, {"$set": {"tenant_id": "tenant"}})
            malformed = await db.invoices.insert_one({"company_id": "company", "id": ["private-reference"]})
            assert (await inspect())["company_pos_invoice_unverified"] == {"operation": None, "preparation": None}
            assert (await inspect())["company_pos_invoice_tenant_mismatch"] == {"operation": None, "preparation": None}
            await db.invoices.delete_one({"_id": malformed.inserted_id})
            duplicate = await db.invoices.insert_one({"company_id": "company", "id": "private-reference"})
            assert (await inspect())["company_pos_invoice_unverified"] == {"operation": True, "preparation": True}
            assert (await inspect())["company_pos_invoice_tenant_mismatch"] == {"operation": None, "preparation": None}
            await db.invoices.delete_one({"_id": duplicate.inserted_id})
            await db.pos_terminal_operations.update_one({"_id": operation.inserted_id}, {"$set": {"obligation_kind": "other"}})
            await db.pos_invoice_preparations.update_one({"_id": prep.inserted_id}, {"$unset": {"invoice_id": ""}})
            assert (await inspect())["company_pos_invoice_unverified"] == {"operation": True, "preparation": True}
            assert (await inspect())["company_pos_invoice_tenant_mismatch"] == {"operation": None, "preparation": None}
            await db.pos_terminal_operations.delete_one({"_id": operation.inserted_id})
            await db.pos_invoice_preparations.delete_one({"_id": prep.inserted_id})

            await db.pos_terminal_operations.insert_many([
                {"company_id": "company", "tenant_id": "tenant", "obligation_kind": "invoice",
                 "obligation_id": "private-reference"} for _ in range(100)
            ])
            await db.pos_invoice_preparations.insert_many([
                {"company_id": "company", "tenant_id": "tenant", "invoice_id": "private-reference"}
                for _ in range(100)
            ])
            assert (await inspect())["company_pos_invoice_unverified"] == {"operation": False, "preparation": False}
            assert (await inspect())["company_pos_invoice_tenant_mismatch"] == {"operation": False, "preparation": False}
            await db.pos_terminal_operations.insert_one({"company_id": "company"})
            await db.pos_invoice_preparations.insert_one({"company_id": "company"})
            result = await inspect()
            assert result["company_pos_invoice_unverified"] == {"operation": None, "preparation": None}
            assert result["company_pos_invoice_tenant_mismatch"] == {"operation": None, "preparation": None}
            assert result["dispatch_allowed"] is False and result["release_allowed"] is False
            await db.invoices.update_one({"_id": invoice.inserted_id}, {"$set": {"tenant_id": "different"}})
            assert (await inspect())["company_pos_invoice_tenant_mismatch"] == {"operation": True, "preparation": True}
            await db.invoices.delete_one({"_id": invoice.inserted_id})
            assert (await inspect())["company_pos_invoice_unverified"] == {"operation": True, "preparation": True}
            assert (await inspect())["company_pos_invoice_tenant_mismatch"] == {"operation": None, "preparation": None}
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_coordinated_invoice_requires_an_active_company_connector_and_serializes_revocation():
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        from pos_connector_registry import revoke

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"pos_connector_reservation_{uuid.uuid4().hex}"
        db = client[name]
        args = {"company_id": "company", "tenant_id": "tenant", "invoice_id": "invoice",
                "connector_id": "connector"}
        try:
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant",
                "status": "open", "amount": 100, "paid_amount": 0, "currency": "SRD",
            })
            valid = {"_id": "connector", "company_id": "company", "mode": "live",
                     "status": "active", "device_hash": "a" * 64}
            for connector in (None, {**valid, "company_id": "other"}, {**valid, "mode": "simulation"},
                              {**valid, "status": "pending"}, {**valid, "status": "revoked"},
                              {**valid, "device_hash": "invalid"}, {**valid, "device_hash": "a" * 64 + "\n"},
                              {k: v for k, v in valid.items() if k != "device_hash"}):
                if connector is not None:
                    await db.pos_live_connectors.insert_one(connector)
                with pytest.raises(HTTPException) as error:
                    await dispatch.reserve_coordinated_invoice(db, **args)
                assert error.value.status_code == 409
                assert await db.pos_terminal_operations.count_documents({}) == 0
                assert "rent_checkout_reservation" not in await db.invoices.find_one({"id": "invoice"})
                await db.pos_live_connectors.delete_many({})

            await db.pos_live_connectors.insert_one(valid)
            operation = await dispatch.reserve_coordinated_invoice(db, **args)
            assert operation["state"] == "coordinated_not_dispatchable"
            await revoke(db, company_id="company", connector_id="connector", revoked_by="admin")
            with pytest.raises(HTTPException) as error:
                await dispatch.reserve_coordinated_invoice(db, **args)
            assert error.value.status_code == 409
            result = await dispatch.cancel_coordinated_invoice(
                db, company_id="company", tenant_id="tenant", invoice_id="invoice", actor_id="admin",
            )
            assert result["state"] == "cancelled_not_dispatchable"

            for index in range(5):
                invoice_id = f"race-{index}"
                connector_id = f"connector-{index}"
                await db.pos_live_connectors.insert_one({**valid, "_id": connector_id})
                await db.invoices.insert_one({
                    "id": invoice_id, "company_id": "company", "tenant_id": "tenant",
                    "status": "open", "amount": 100, "paid_amount": 0, "currency": "SRD",
                })

                async def reserve():
                    try:
                        return await dispatch.reserve_coordinated_invoice(
                            db, **{**args, "invoice_id": invoice_id, "connector_id": connector_id},
                        )
                    except HTTPException as error:
                        assert error.status_code == 409
                        return None

                reserved, _ = await asyncio.gather(
                    reserve(), revoke(db, company_id="company", connector_id=connector_id, revoked_by="admin"),
                )
                with pytest.raises(HTTPException) as error:
                    await dispatch.reserve_coordinated_invoice(
                        db, **{**args, "invoice_id": invoice_id, "connector_id": connector_id},
                    )
                assert error.value.status_code == 409
                if reserved:
                    assert reserved["state"] == "coordinated_not_dispatchable"
                    await dispatch.cancel_coordinated_invoice(
                        db, company_id="company", tenant_id="tenant", invoice_id=invoice_id, actor_id="admin",
                    )
                else:
                    assert "rent_checkout_reservation" not in await db.invoices.find_one({"id": invoice_id})
            assert await db.payments.count_documents({}) == 0
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("claim_state,claim_id,allowed", [
    ("review", "online-rent:old", True),
    ("processing", "online-rent:active", False),
    ("review", "", False),
    ("review", None, False),
])
def test_authorized_pos_can_preserve_an_acknowledged_online_review(claim_state, claim_id, allowed):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"pos_online_review_{uuid.uuid4().hex}"
        db = client[name]
        args = {
            "company_id": "company", "tenant_id": "tenant", "invoice_id": "invoice",
            "connector_id": "connector", "expected_amount_cents": 100,
            "expected_balance_cents": 10000, "expected_currency": "SRD",
            "authorization_id": str(uuid.uuid4()),
        }
        try:
            await db.pos_live_connectors.insert_one({
                "_id": "connector", "company_id": "company", "mode": "live",
                "status": "active", "device_hash": "a" * 64,
            })
            await db.tenants.insert_one({
                "id": "tenant", "company_id": "company", "online_rent_claim_id": claim_id,
                "online_rent_claim_state": claim_state,
            })
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant",
                "status": "open", "amount": 100, "paid_amount": 0, "currency": "SRD",
            })
            await db.kiosk_uni5pay_payments.insert_one({
                "company_id": "company", "tenant_id": "tenant", "status": "pending",
            })
            with pytest.raises(HTTPException):
                await dispatch.reserve_coordinated_invoice(db, **args)
            if not allowed:
                with pytest.raises(HTTPException):
                    await dispatch.reserve_coordinated_invoice(db, **args, allow_online_review=True)
                assert await db.pos_terminal_operations.count_documents({}) == 0
                return
            result = await dispatch.reserve_coordinated_invoice(db, **args, allow_online_review=True)
            operation = await db.pos_terminal_operations.find_one({"transaction_id": result["transaction_id"]})
            assert operation["allow_online_review"] is True
            assert (await db.tenants.find_one({"id": "tenant"}))["online_rent_claim_id"] == claim_id
            assert await db.kiosk_uni5pay_payments.count_documents({}) == 1
            issue_args = dict(
                company_id="company", obligation_kind="invoice", obligation_id="invoice",
                connector_id="connector", transaction_id=result["transaction_id"],
                expected_amount_cents=100, expected_currency="SRD", require_authorization=True,
            )
            with pytest.raises(HTTPException):
                await dispatch.dispatch(db, **issue_args)
            issued = await dispatch.dispatch(db, **issue_args, allow_online_review=True)
            assert issued["state"] == "dispatched"
            assert await db.payments.count_documents({}) == 0
            assert (await db.invoices.find_one({"id": "invoice"}))["paid_amount"] == 0
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("conflict", [
    "processing_claim", "cash_claim", "checkout", "unconfirmed_payment", "direct_paid", "direct_paid_unbooked",
    "uni5pay_paid", "uni5pay_paid_invalid", "mope_paid", "stripe_paid", "stripe_partial",
])
def test_online_review_opt_in_does_not_override_new_payment_conflicts(conflict):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"pos_online_conflict_{uuid.uuid4().hex}"
        db = client[name]
        try:
            await db.pos_live_connectors.insert_one({
                "_id": "connector", "company_id": "company", "mode": "live",
                "status": "active", "device_hash": "a" * 64,
            })
            await db.tenants.insert_one({
                "id": "tenant", "company_id": "company", "online_rent_claim_id": "online-rent:old",
                "online_rent_claim_state": "review",
            })
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant",
                "status": "open", "amount": 100, "paid_amount": 0, "currency": "SRD",
            })
            await db.kiosk_uni5pay_payments.insert_one({
                "company_id": "company", "tenant_id": "tenant", "status": "pending",
            })
            operation = await dispatch.reserve_coordinated_invoice(
                db, company_id="company", tenant_id="tenant", invoice_id="invoice", connector_id="connector",
                expected_amount_cents=100, expected_balance_cents=10000, expected_currency="SRD",
                authorization_id=str(uuid.uuid4()), allow_online_review=True,
            )
            if conflict == "processing_claim":
                await db.tenants.update_one({"id": "tenant"}, {"$set": {"online_rent_claim_state": "processing"}})
            elif conflict == "cash_claim":
                await db.tenants.update_one({"id": "tenant"}, {"$set": {"cash_rent_claim_id": "cash"}})
            elif conflict == "checkout":
                await db.rent_checkouts.insert_one({
                    "id": "checkout", "company_id": "company", "tenant_id": "tenant", "status": "pending",
                })
            elif conflict == "unconfirmed_payment":
                await db.payments.insert_one({
                    "id": "payment", "company_id": "company", "tenant_id": "tenant", "status": "allocation_review",
                })
            elif conflict in ("direct_paid", "direct_paid_unbooked"):
                await db.direct_rent_provider_attempts.insert_one({
                    "company_id": "company", "tenant_id": "tenant",
                    "state": "paid_unbooked" if conflict == "direct_paid_unbooked" else "created",
                    "provider_status": "paid",
                })
            elif conflict in ("stripe_paid", "stripe_partial"):
                await db.kiosk_stripe_payments.insert_one({
                    "company_id": "company", "tenant_id": "tenant", "status": "paid",
                    "consumed": conflict == "stripe_partial", "amount": 100, "booked_amount": 50,
                })
            else:
                collection = db.kiosk_mope_payments if conflict == "mope_paid" else db.kiosk_uni5pay_payments
                await collection.insert_one({
                    "company_id": "company", "tenant_id": "tenant", "status": "paid",
                    "amount_cents": None if conflict == "uni5pay_paid_invalid" else 10000,
                    "booked_amount_cents": 0,
                })
            with pytest.raises(HTTPException):
                await dispatch.dispatch(
                    db, company_id="company", obligation_kind="invoice", obligation_id="invoice",
                    connector_id="connector", transaction_id=operation["transaction_id"],
                    expected_amount_cents=100, expected_currency="SRD", require_authorization=True,
                    allow_online_review=True,
                )
            stored = await db.pos_terminal_operations.find_one({"transaction_id": operation["transaction_id"]})
            assert stored["state"] == "authorized_queued"
            assert "dispatched_at" not in stored
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("collection,record,blocked", [
    ("direct_rent_provider_attempts", {"state": "paid_unbooked", "provider_status": "paid"}, True),
    ("direct_rent_provider_attempts", {"state": "created", "provider_status": "paid"}, True),
    ("direct_rent_provider_attempts", {"state": "completed", "provider_status": "paid"}, False),
    ("kiosk_uni5pay_payments", {"status": "paid", "amount_cents": 100, "booked_amount_cents": 50}, True),
    ("kiosk_uni5pay_payments", {"status": "paid", "amount_cents": 100}, True),
    ("kiosk_uni5pay_payments", {"status": "paid", "amount_cents": 100, "booked_amount_cents": 100}, False),
    ("kiosk_uni5pay_payments", {"status": "paid", "amount_cents": 100, "booked_amount_cents": 0,
                                "deposit_checkout_id": "deposit"}, False),
    ("kiosk_mope_payments", {"status": "paid", "amount_cents": 100, "booked_amount_cents": 50}, True),
    ("kiosk_mope_payments", {"status": "paid", "amount_cents": 100, "booked_amount_cents": 100}, False),
    ("kiosk_stripe_payments", {"status": "paid", "amount": 1, "booked_amount": 0.5, "consumed": True}, True),
    ("kiosk_stripe_payments", {"status": "paid", "amount": 1, "consumed": True}, True),
    ("kiosk_stripe_payments", {"status": "paid", "amount": 1, "booked_amount": 1, "consumed": True}, False),
])
def test_confirmed_online_receipts_block_authorization_until_booked(collection, record, blocked):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"pos_receipt_{uuid.uuid4().hex}"
        db = client[name]
        try:
            await db.pos_live_connectors.insert_one({
                "_id": "connector", "company_id": "company", "mode": "live",
                "status": "active", "device_hash": "a" * 64,
            })
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant",
                "status": "open", "amount": 100, "paid_amount": 0, "currency": "SRD",
            })
            await db[collection].insert_one({**record, "company_id": "company", "tenant_id": "tenant"})
            await db[collection].insert_one({
                "company_id": "other", "tenant_id": "tenant", "state": "paid_unbooked", "status": "paid",
            })
            await db[collection].insert_one({
                "company_id": "company", "tenant_id": "other", "state": "paid_unbooked", "status": "paid",
            })
            assert await dispatch._has_unbooked_confirmed_online_payment(
                db, company_id="company", tenant_id="tenant", session=None,
            ) is blocked
            snapshot = await dispatch.kiosk_invoice_snapshot(
                db, company_id="company", tenant_id="tenant", invoice_id="invoice",
                connector_id="connector", include_online_review_scope=True,
            )
            assert snapshot["warnings"]["unconfirmed_payment"] is blocked
            args = {
                "company_id": "company", "tenant_id": "tenant", "invoice_id": "invoice",
                "connector_id": "connector", "expected_amount_cents": 100,
                "expected_balance_cents": 10000, "expected_currency": "SRD",
                "authorization_id": str(uuid.uuid4()), "allow_online_review": True,
            }
            if blocked:
                with pytest.raises(HTTPException):
                    await dispatch.reserve_coordinated_invoice(db, **args)
                assert await db.pos_terminal_operations.count_documents({}) == 0
            else:
                result = await dispatch.reserve_coordinated_invoice(db, **args)
                assert result["state"] == "authorized_queued"
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_provider_history_blocks_coordinated_invoice_reservation_and_release():
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_pos_provider_guard_{uuid.uuid4().hex}"
        db = client[name]
        args = {"company_id": "company", "tenant_id": "tenant", "invoice_id": "invoice", "connector_id": "connector"}
        try:
            await db.pos_live_connectors.insert_one({
                "_id": "connector", "company_id": "company", "mode": "live",
                "status": "active", "device_hash": "a" * 64,
            })
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant",
                "status": "open", "amount": 100, "paid_amount": 0, "currency": "SRD",
            })
            collections = {
                "uni5pay": db.kiosk_uni5pay_payments,
                "stripe": db.kiosk_stripe_payments,
                "mope": db.kiosk_mope_payments,
            }
            for collection in collections.values():
                await collection.insert_many([
                    {"company_id": "other", "tenant_id": "tenant"},
                    {"company_id": "company", "tenant_id": "other"},
                ])
                tx = await collection.insert_one({"company_id": "company", "tenant_id": "tenant", "status": "paid"})
                with pytest.raises(HTTPException) as error:
                    await dispatch.reserve_coordinated_invoice(db, **args)
                assert error.value.status_code == 409
                assert await db.pos_terminal_operations.count_documents({}) == 0
                await collection.delete_one({"_id": tx.inserted_id})
            saved = await dispatch.reserve_coordinated_invoice(db, **args)
            assert saved["state"] == "coordinated_not_dispatchable"
            clean = await dispatch.inspect_invoice_coordination(db, company_id="company", invoice_id="invoice")
            assert clean["provider_history_by_provider"] == dict.fromkeys(collections, False)
            for provider, collection in collections.items():
                tx = await collection.insert_one({
                    "company_id": "company", "tenant_id": "tenant", "status": "pending",
                    "provider_secret": "not-for-diagnostic",
                })
                result = await dispatch.inspect_invoice_coordination(db, company_id="company", invoice_id="invoice")
                assert result["known_conflicts"]["provider_history"] is True
                assert result["provider_history_by_provider"] == {
                    name: name == provider for name in collections
                }
                assert "not-for-diagnostic" not in str(result)
                assert result["dispatch_allowed"] is False
                with pytest.raises(HTTPException):
                    await dispatch.reserve_coordinated_invoice(db, **args)
                with pytest.raises(HTTPException):
                    await dispatch.cancel_coordinated_invoice(
                        db, company_id="company", tenant_id="tenant", invoice_id="invoice", actor_id="admin",
                    )
                assert (await db.invoices.find_one({"id": "invoice"}))["rent_checkout_reservation"].startswith("pos-coordinated:")
                await collection.delete_one({"_id": tx.inserted_id})
            for collection in collections.values():
                await collection.insert_one({"company_id": "company", "tenant_id": "tenant"})
            result = await dispatch.inspect_invoice_coordination(db, company_id="company", invoice_id="invoice")
            assert result["provider_history_by_provider"] == dict.fromkeys(collections, True)
            for collection in collections.values():
                await collection.delete_one({"company_id": "company", "tenant_id": "tenant"})
            assert (await dispatch.reserve_coordinated_invoice(db, **args)) == saved
            assert await db.payments.count_documents({}) == 0
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_tenant_pos_history_blocks_coordinated_reservation_and_cancellation():
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_pos_tenant_guard_{uuid.uuid4().hex}"
        db = client[name]
        try:
            await db.pos_live_connectors.insert_many([
                {"_id": connector_id, "company_id": company_id, "mode": "live",
                 "status": "active", "device_hash": "a" * 64}
                for connector_id, company_id in (("connector", "company"), ("connector-other", "other"))
            ])
            tenants = [
                "prior", "cancel", "dispatch", "independent", "incomplete", "ambiguous",
                *[f"race-{i}" for i in range(6)],
            ]
            await db.tenants.insert_many([{"id": tenant, "company_id": "company"} for tenant in tenants])
            await db.invoices.insert_many([
                {"id": f"{tenant}-{kind}", "company_id": "company", "tenant_id": tenant,
                 "status": "open", "currency": "SRD", "amount": 100, "paid_amount": 0}
                for tenant in tenants for kind in ("coordinated", "legacy")
            ])
            await db.tenants.insert_one({"id": "prior", "company_id": "other"})
            await db.invoices.insert_many([
                {"id": f"prior-{kind}", "company_id": "other", "tenant_id": "prior",
                 "status": "open", "currency": "SRD", "amount": 100, "paid_amount": 0}
                for kind in ("coordinated", "legacy")
            ])

            async def coordinated(tenant, company="company"):
                return await dispatch.reserve_coordinated_invoice(
                    db, company_id=company, tenant_id=tenant, invoice_id=f"{tenant}-coordinated",
                    connector_id="connector" if company == "company" else "connector-other",
                )

            async def legacy(tenant, company="company"):
                return await dispatch.reserve(
                    db, company_id=company, obligation_kind="other", obligation_id=f"{tenant}-legacy",
                    connector_id="connector", amount_cents=10000, currency="SRD",
                )

            await legacy("prior")
            with pytest.raises(HTTPException) as error:
                await coordinated("prior")
            assert error.value.status_code == 409
            assert "rent_checkout_reservation" not in await db.invoices.find_one({
                "id": "prior-coordinated", "company_id": "company",
            })
            assert (await coordinated("prior", "other"))["state"] == "coordinated_not_dispatchable"
            assert (await coordinated("independent"))["state"] == "coordinated_not_dispatchable"
            with pytest.raises(HTTPException) as error:
                await legacy("independent")
            assert error.value.status_code == 409

            dispatch_invoice = await db.invoices.find_one_and_delete({
                "id": "dispatch-legacy", "company_id": "company",
            })
            queued = await legacy("dispatch")
            await coordinated("dispatch")
            await db.invoices.insert_one(dispatch_invoice)
            identity = {key: queued[key] for key in (
                "company_id", "obligation_kind", "obligation_id", "connector_id", "transaction_id",
            )}
            with pytest.raises(HTTPException) as error:
                await dispatch.dispatch(db, **identity)
            assert error.value.status_code == 409
            assert (await dispatch.status(
                db, company_id="company", obligation_kind="other", obligation_id="dispatch-legacy",
            ))["state"] == "queued"

            await coordinated("cancel")
            older = await db.pos_terminal_operations.insert_one({
                "company_id": "company", "obligation_id": "cancel-legacy", "state": "review",
            })
            with pytest.raises(HTTPException) as error:
                await dispatch.cancel_coordinated_invoice(
                    db, company_id="company", tenant_id="cancel", invoice_id="cancel-coordinated", actor_id="admin",
                )
            assert error.value.status_code == 409
            invoice = await db.invoices.find_one({"id": "cancel-coordinated", "company_id": "company"})
            assert invoice["rent_checkout_reservation"].startswith("pos-coordinated:")
            await db.pos_terminal_operations.delete_one({"_id": older.inserted_id})

            async def cancel():
                return await dispatch.cancel_coordinated_invoice(
                    db, company_id="company", tenant_id="cancel", invoice_id="cancel-coordinated", actor_id="admin",
                )

            async def rejected_legacy():
                with pytest.raises(HTTPException) as error:
                    await legacy("cancel")
                assert error.value.status_code == 409

            result, _ = await asyncio.gather(cancel(), rejected_legacy())
            assert result["state"] == "cancelled_not_dispatchable"
            with pytest.raises(HTTPException):
                await legacy("cancel")

            for tenant in [f"race-{i}" for i in range(6)]:
                async def attempt(call):
                    try:
                        return await call(tenant)
                    except HTTPException as error:
                        assert error.status_code == 409
                        return None

                first, second = await asyncio.wait_for(
                    asyncio.gather(attempt(coordinated), attempt(legacy)), timeout=15,
                )
                assert (first is None) != (second is None)
                assert await db.pos_terminal_operations.count_documents({
                    "company_id": "company", "obligation_id": {"$in": [f"{tenant}-coordinated", f"{tenant}-legacy"]},
                }) == 1
            await db.invoices.insert_many([
                {"id": f"incomplete-extra-{index}", "company_id": "company", "tenant_id": "incomplete"}
                for index in range(99)
            ])
            with pytest.raises(HTTPException):
                await coordinated("incomplete")
            await db.invoices.insert_one({
                "id": "ambiguous-legacy", "company_id": "company", "tenant_id": "independent",
            })
            with pytest.raises(HTTPException):
                await coordinated("ambiguous")
            with pytest.raises(HTTPException):
                await legacy("ambiguous")
            await db.invoices.insert_one({
                "id": "missing-tenant-legacy", "company_id": "company", "tenant_id": "missing-tenant",
            })
            with pytest.raises(HTTPException):
                await legacy("missing-tenant")
            assert await db.pos_terminal_operations.count_documents({
                "company_id": "company", "obligation_id": {"$in": ["incomplete-coordinated", "incomplete-legacy"]},
            }) == 0
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_cancelled_unissued_operation_allows_another_coordinated_invoice_only_when_proven():
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_pos_cancelled_{uuid.uuid4().hex}"
        db = client[name]
        try:
            await db.pos_live_connectors.insert_one({
                "_id": "connector", "company_id": "company", "mode": "live",
                "status": "active", "device_hash": "a" * 64,
            })
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.invoices.insert_many([
                {"id": invoice_id, "company_id": "company", "tenant_id": "tenant",
                 "status": "open", "currency": "SRD", "amount": 100, "paid_amount": 0}
                for invoice_id in ("first", "second", "third", "fourth")
            ])

            async def reserve(invoice_id):
                return await dispatch.reserve_coordinated_invoice(
                    db, company_id="company", tenant_id="tenant", invoice_id=invoice_id, connector_id="connector",
                )

            async def cancel(invoice_id):
                return await dispatch.cancel_coordinated_invoice(
                    db, company_id="company", tenant_id="tenant", invoice_id=invoice_id, actor_id="admin",
                )

            await reserve("first")
            await cancel("first")
            key = dispatch._key("company", "invoice", "first")
            cancelled = await db.pos_terminal_operations.find_one({"_id": key})
            query = {"_id": key}

            for field, value in (
                ("dispatched_at", None), ("terminal_report", None),
                ("invoice_reservation", None), ("cancelled_at", "invalid"),
                ("tenant_id", "someone-else"), ("guard_generation", "0" * 32),
            ):
                await db.pos_terminal_operations.update_one(query, {"$set": {field: value}})
                with pytest.raises(HTTPException) as error:
                    await reserve("second")
                assert error.value.status_code == 409
                assert "rent_checkout_reservation" not in await db.invoices.find_one({"id": "second"})
                if field in cancelled:
                    await db.pos_terminal_operations.update_one(query, {"$set": {field: cancelled[field]}})
                else:
                    await db.pos_terminal_operations.update_one(query, {"$unset": {field: ""}})

            await db.invoices.update_one(
                {"id": "first"}, {"$set": {"rent_checkout_reservation": cancelled["cancelled_invoice_reservation"]}},
            )
            with pytest.raises(HTTPException):
                await reserve("second")
            await db.invoices.update_one({"id": "first"}, {"$unset": {"rent_checkout_reservation": ""}})
            duplicate = await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            with pytest.raises(HTTPException):
                await reserve("second")
            await db.tenants.delete_one({"_id": duplicate.inserted_id})

            result = await reserve("second")
            assert result["state"] == "coordinated_not_dispatchable"
            assert (await cancel("second"))["state"] == "cancelled_not_dispatchable"
            with pytest.raises(HTTPException):
                await reserve("first")

            async def attempt(invoice_id):
                try:
                    return await reserve(invoice_id)
                except HTTPException as error:
                    assert error.status_code == 409
                    return None

            third, fourth = await asyncio.wait_for(
                asyncio.gather(attempt("third"), attempt("fourth")), timeout=15,
            )
            assert (third is None) != (fourth is None)
            assert await db.pos_terminal_operations.count_documents({
                "company_id": "company", "obligation_id": {"$in": ["third", "fourth"]},
            }) == 1
            assert await db.payments.count_documents({}) == 0
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_different_operation_kinds_cannot_issue_the_same_company_reference():
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_pos_kind_test_{uuid.uuid4().hex}"
        db = client[name]
        base = {"company_id": "company", "connector_id": "connector", "amount_cents": 1000, "currency": "SRD"}
        try:
            for index in range(5):
                obligation_id = f"race-{index}"
                async def reserve(kind):
                    try:
                        return await dispatch.reserve(db, **base, obligation_kind=kind, obligation_id=obligation_id)
                    except HTTPException as error:
                        return error

                results = await asyncio.gather(reserve("invoice"), reserve("other"))
                winners = [item for item in results if isinstance(item, dict)]
                assert len(winners) == 1
                assert len([item for item in results if isinstance(item, HTTPException) and item.status_code == 409]) == 1
                assert await db.pos_terminal_operations.count_documents({
                    "company_id": "company", "obligation_id": obligation_id,
                }) == 1
                winner = winners[0]
                assert (await dispatch.reserve(
                    db, **base, obligation_kind=winner["obligation_kind"], obligation_id=obligation_id,
                ))["transaction_id"] == winner["transaction_id"]

            other_company = await dispatch.reserve(
                db, **{**base, "company_id": "other-company"}, obligation_kind="other", obligation_id="race-0",
            )
            assert other_company["state"] == "queued"
            different_id = await dispatch.reserve(db, **base, obligation_kind="other", obligation_id="separate")
            assert different_id["state"] == "queued"

            first = await dispatch.reserve(db, **base, obligation_kind="invoice", obligation_id="legacy-conflict")
            await db.pos_terminal_operations.insert_one({
                "_id": "legacy-operation", "company_id": "company", "obligation_kind": "other",
                "obligation_id": "legacy-conflict", "state": "dispatched",
            })
            identity = {field: first[field] for field in (
                "company_id", "obligation_kind", "obligation_id", "connector_id", "transaction_id",
            )}
            for action in (
                lambda: dispatch.reserve(db, **base, obligation_kind="invoice", obligation_id="legacy-conflict"),
                lambda: dispatch.dispatch(db, **identity),
            ):
                with pytest.raises(HTTPException) as error:
                    await action()
                assert error.value.status_code == 409
            assert (await dispatch.status(
                db, company_id="company", obligation_kind="invoice", obligation_id="legacy-conflict",
            ))["state"] == "queued"

            corrupted = await dispatch.reserve(db, **base, obligation_kind="invoice", obligation_id="corrupted")
            await db.pos_terminal_operations.update_one(
                {"transaction_id": corrupted["transaction_id"]}, {"$set": {"obligation_kind": "other"}},
            )
            corrupt_identity = {field: corrupted[field] for field in (
                "company_id", "obligation_kind", "obligation_id", "connector_id", "transaction_id",
            )}
            with pytest.raises(HTTPException) as error:
                await dispatch.dispatch(db, **corrupt_identity)
            assert error.value.status_code == 409
            assert (await db.pos_terminal_operations.find_one({"transaction_id": corrupted["transaction_id"]}))["state"] == "queued"
            assert await db.payments.count_documents({}) == 0
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_dispatch_requires_the_original_guard_generation(monkeypatch):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_pos_generation_test_{uuid.uuid4().hex}"
        db = client[name]
        token = "A" * 43
        base = {"company_id": "company", "connector_id": "connector", "amount_cents": 1000,
                "currency": "SRD", "obligation_kind": "invoice"}
        try:
            await db.pos_live_connectors.insert_one({
                "_id": "connector", "company_id": "company", "mode": "live", "status": "active",
                "device_hash": hashlib.sha256(token.encode()).hexdigest(),
            })
            for case in ("missing-guard", "replaced-guard", "invalid-guard",
                         "missing-generation", "invalid-generation"):
                reserved = await dispatch.reserve(db, **base, obligation_id=case)
                identity = {field: reserved[field] for field in (
                    "company_id", "obligation_kind", "obligation_id", "connector_id", "transaction_id",
                )}
                operation = await db.pos_terminal_operations.find_one({"transaction_id": reserved["transaction_id"]})
                current_guard = await db.pos_obligation_guards.find_one({"company_id": "company", "obligation_id": case})
                assert operation["guard_generation"] == current_guard["generation"]
                assert "guard_generation" not in reserved
                if case == "missing-guard":
                    await db.pos_obligation_guards.delete_one({"_id": current_guard["_id"]})
                elif case == "replaced-guard":
                    await db.pos_obligation_guards.delete_one({"_id": current_guard["_id"]})
                    assert await guard.ensure_guard(db, company_id="company", obligation_id=case) != current_guard["generation"]
                elif case == "invalid-guard":
                    await db.pos_obligation_guards.update_one({"_id": current_guard["_id"]}, {"$unset": {"generation": ""}})
                elif case == "missing-generation":
                    await db.pos_terminal_operations.update_one({"_id": operation["_id"]}, {"$unset": {"guard_generation": ""}})
                else:
                    await db.pos_terminal_operations.update_one({"_id": operation["_id"]}, {"$set": {"guard_generation": "invalid"}})

                for action in (
                    lambda: dispatch.dispatch(db, **identity),
                    lambda: dispatch.authenticated_dispatch(db, **identity, device_token=token,
                                                            expected_amount_cents=1000, expected_currency="SRD"),
                ):
                    with pytest.raises(HTTPException) as error:
                        await action()
                    assert error.value.status_code == 409
                assert (await db.pos_terminal_operations.find_one({"_id": operation["_id"]}))["state"] == "queued"
                if case == "missing-guard":
                    assert await db.pos_obligation_guards.find_one({"_id": current_guard["_id"]}) is None
                with pytest.raises(HTTPException) as error:
                    await dispatch.reserve(db, **base, obligation_id=case)
                assert error.value.status_code == 409
                stored = await db.pos_terminal_operations.find_one({"_id": operation["_id"]})
                assert stored["state"] == "queued" and stored.get("guard_generation") == (
                    None if case == "missing-generation" else "invalid" if case == "invalid-generation"
                    else operation["guard_generation"]
                )

            await guard.ensure_guard(db, company_id="company", obligation_id="legacy-guard")
            await db.pos_obligation_guards.update_one(
                {"company_id": "company", "obligation_id": "legacy-guard"}, {"$unset": {"generation": ""}},
            )
            with pytest.raises(HTTPException) as error:
                await dispatch.reserve(db, **base, obligation_id="legacy-guard")
            assert error.value.status_code == 409
            assert await db.pos_terminal_operations.count_documents({"obligation_id": "legacy-guard"}) == 0

            original_ensure = dispatch.ensure_guard
            async def replace_after_ensure(db_arg, *, company_id, obligation_id):
                generation = await original_ensure(db_arg, company_id=company_id, obligation_id=obligation_id)
                await db_arg.pos_obligation_guards.delete_one({"company_id": company_id, "obligation_id": obligation_id})
                await original_ensure(db_arg, company_id=company_id, obligation_id=obligation_id)
                return generation
            with monkeypatch.context() as patch:
                patch.setattr(dispatch, "ensure_guard", replace_after_ensure)
                with pytest.raises(HTTPException) as error:
                    await dispatch.reserve(db, **base, obligation_id="replacement-race")
                assert error.value.status_code == 409
            assert await db.pos_terminal_operations.count_documents({"obligation_id": "replacement-race"}) == 0

            sent = await dispatch.reserve(db, **base, obligation_id="already-dispatched")
            identity = {field: sent[field] for field in (
                "company_id", "obligation_kind", "obligation_id", "connector_id", "transaction_id",
            )}
            await dispatch.dispatch(db, **identity)
            await db.pos_obligation_guards.delete_one({"company_id": "company", "obligation_id": "already-dispatched"})
            review = await dispatch.authenticated_report_unverified(db, **identity, device_token=token, report="review")
            assert review["state"] == "review"
            assert await db.payments.count_documents({}) == 0
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_authenticated_dispatch_serializes_with_revocation():
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        db_name = f"surirent_pos_auth_{uuid.uuid4().hex}"
        db = client[db_name]
        token = "A" * 43
        params = {
            "company_id": "company", "obligation_kind": "invoice", "obligation_id": "invoice-1",
            "connector_id": "connector-1", "amount_cents": 1025, "currency": "SRD",
        }
        try:
            await db.pos_live_connectors.insert_one({
                "_id": params["connector_id"], "company_id": params["company_id"], "mode": "live",
                "status": "active", "device_hash": hashlib.sha256(token.encode()).hexdigest(),
            })
            await db.tenants.insert_many([
                {"id": "tenant-1", "company_id": "company"},
                {"id": "tenant-2", "company_id": "company"},
            ])
            await db.invoices.insert_many([
                {"id": f"invoice-{index}", "company_id": "company", "tenant_id": f"tenant-{index}",
                 "status": "open", "amount": 10.25, "paid_amount": 0, "currency": "SRD"}
                for index in (1, 2)
            ])
            reserved = await dispatch.reserve_coordinated_invoice(
                db, company_id="company", tenant_id="tenant-1", invoice_id="invoice-1",
                connector_id="connector-1", expected_amount_cents=1025, expected_currency="SRD",
                authorization_id=str(uuid.uuid4()),
            )
            identity = {key: params[key] for key in ("company_id", "obligation_kind", "obligation_id", "connector_id")}
            identity.update(transaction_id=reserved["transaction_id"], device_token=token)
            expectation = {"expected_amount_cents": 1025, "expected_currency": "SRD"}
            with pytest.raises(HTTPException) as error:
                await dispatch.authenticated_inspect(db, **identity)
            assert error.value.status_code == 404

            for changes, code in (
                ({}, 400), ({"expected_amount_cents": True, "expected_currency": "SRD"}, 400),
                ({"expected_amount_cents": 1025, "expected_currency": None}, 400),
                ({"expected_amount_cents": 1026, "expected_currency": "SRD"}, 409),
                ({"expected_amount_cents": 1025, "expected_currency": "USD"}, 409),
            ):
                with pytest.raises(HTTPException) as error:
                    await dispatch.authenticated_dispatch(db, **identity, **changes)
                assert error.value.status_code == code
                assert (await db.pos_terminal_operations.find_one(
                    {"transaction_id": reserved["transaction_id"]},
                ))["state"] == "authorized_queued"

            await db.pos_terminal_operations.update_one(
                {"transaction_id": reserved["transaction_id"]}, {"$set": {"amount_cents": 1025.0}},
            )
            with pytest.raises(HTTPException) as error:
                await dispatch.authenticated_dispatch(db, **identity, **expectation)
            assert error.value.status_code == 409
            assert (await db.pos_terminal_operations.find_one(
                {"transaction_id": reserved["transaction_id"]},
            ))["state"] == "authorized_queued"
            await db.pos_terminal_operations.update_one(
                {"transaction_id": reserved["transaction_id"]}, {"$set": {"amount_cents": Int64(1025)}},
            )

            for changes in ({"device_token": "B" * 43}, {"device_token": "invalid"}, {"company_id": "other"}):
                with pytest.raises(HTTPException) as error:
                    await dispatch.authenticated_dispatch(db, **{**identity, **changes}, **expectation)
                assert error.value.status_code == 401
                with pytest.raises(HTTPException) as error:
                    await dispatch.authenticated_inspect(db, **{**identity, **changes})
                assert error.value.status_code == 401
            await db.pos_live_connectors.update_one({"_id": "connector-1"}, {"$unset": {"mode": ""}})
            with pytest.raises(HTTPException) as error:
                await dispatch.authenticated_dispatch(db, **identity, **expectation)
            assert error.value.status_code == 401
            await db.pos_live_connectors.update_one({"_id": "connector-1"}, {"$set": {"mode": "live"}})

            attempts = await asyncio.gather(
                *(dispatch.authenticated_dispatch(db, **identity, **expectation) for _ in range(5)), return_exceptions=True,
            )
            assert len([item for item in attempts if isinstance(item, dict)]) == 1
            assert len([item for item in attempts if isinstance(item, HTTPException) and item.status_code == 409]) == 4
            before_inspection = await db.pos_terminal_operations.find_one({"transaction_id": identity["transaction_id"]})
            inspected = await dispatch.authenticated_inspect(db, **identity)
            assert inspected["state"] == "dispatched" and "guard_generation" not in inspected
            assert await db.pos_terminal_operations.find_one({"_id": before_inspection["_id"]}) == before_inspection
            for changes in ({"transaction_id": "other"}, {"obligation_id": "other"}, {"obligation_kind": "other"}):
                with pytest.raises(HTTPException) as error:
                    await dispatch.authenticated_inspect(db, **{**identity, **changes})
                assert error.value.status_code == 404
            pending = await dispatch.authenticated_report_unverified(
                db, **identity, report="unverified_terminal_pending",
            )
            assert pending["state"] == "dispatched"
            review = await dispatch.authenticated_report_unverified(
                db, **identity, report="unverified_terminal_success",
            )
            assert review["state"] == "review"
            assert (await dispatch.authenticated_inspect(db, **identity))["state"] == "review"
            assert (await dispatch.authenticated_report_unverified(
                db, **identity, report="unverified_terminal_success",
            )) == review

            await db.pos_live_connectors.insert_one({
                "_id": "connector-2", "company_id": "company", "mode": "live",
                "status": "active", "device_hash": hashlib.sha256(token.encode()).hexdigest(),
            })
            race = await dispatch.reserve_coordinated_invoice(
                db, company_id="company", tenant_id="tenant-2", invoice_id="invoice-2",
                connector_id="connector-2", expected_amount_cents=1025, expected_currency="SRD",
                authorization_id=str(uuid.uuid4()),
            )
            race_identity = {**identity, "connector_id": "connector-2",
                             "obligation_id": "invoice-2", "transaction_id": race["transaction_id"]}
            claim, revoked = await asyncio.gather(
                dispatch.authenticated_dispatch(db, **race_identity, **expectation),
                registry.revoke(db, company_id="company", connector_id="connector-2", revoked_by="admin"),
                return_exceptions=True,
            )
            assert revoked == {"status": "revoked"}
            if isinstance(claim, HTTPException):
                assert claim.status_code == 401
                assert (await dispatch.status(db, company_id="company", obligation_kind="invoice",
                                              obligation_id="invoice-2"))["state"] == "authorized_queued"
            else:
                assert isinstance(claim, dict) and claim["state"] == "dispatched"
            with pytest.raises(HTTPException) as error:
                await dispatch.authenticated_dispatch(db, **race_identity, **expectation)
            assert error.value.status_code == 401
            await registry.revoke(db, company_id="company", connector_id="connector-1", revoked_by="admin")
            with pytest.raises(HTTPException) as error:
                await dispatch.authenticated_report_unverified(db, **identity, report="unverified_terminal_success")
            assert error.value.status_code == 401
            with pytest.raises(HTTPException) as error:
                await dispatch.authenticated_inspect(db, **identity)
            assert error.value.status_code == 401
            assert await db.payments.count_documents({}) == 0
        finally:
            await client.drop_database(db_name)
            client.close()

    asyncio.run(scenario())


def test_live_registration_is_isolated_one_time_and_revocable():
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        db_name = f"surirent_pos_live_registry_{uuid.uuid4().hex}"
        db = client[db_name]
        try:
            for name in ("", " ", "Kassa\nextra", "a" * 65):
                with pytest.raises(HTTPException) as error:
                    await registry.create(db, company_id="company", name=name, created_by="admin")
                assert error.value.status_code == 400
            assert await db.pos_live_connectors.count_documents({}) == 0

            created = await registry.create(db, company_id="company", name=" Kassa ", created_by="admin")
            connector_id = created["id"]
            token = created["enrollment_token"]
            assert created["name"] == "Kassa"
            stored = await db.pos_live_connectors.find_one({"_id": connector_id})
            assert stored["mode"] == "live" and stored["status"] == "pending"
            assert token not in str(stored) and stored["enrollment_hash"] == hashlib.sha256(token.encode()).hexdigest()
            assert await db.pos_connectors.count_documents({}) == 0
            for changes in ({"company_id": "other"}, {"enrollment_token": "B" * 43}):
                with pytest.raises(HTTPException) as error:
                    await registry.enroll(db, **{**{"company_id": "company", "connector_id": connector_id,
                                                   "enrollment_token": token}, **changes})
                assert error.value.status_code == 401
            enrollments = await asyncio.gather(
                *(registry.enroll(db, company_id="company", connector_id=connector_id, enrollment_token=token)
                  for _ in range(2)), return_exceptions=True,
            )
            accepted = [item for item in enrollments if isinstance(item, dict)]
            assert len(accepted) == 1
            assert len([item for item in enrollments if isinstance(item, HTTPException)
                        and item.status_code == 401]) == 1
            device_token = accepted[0]["device_token"]
            stored = await db.pos_live_connectors.find_one({"_id": connector_id})
            assert stored["status"] == "active" and "enrollment_hash" not in stored
            assert device_token not in str(stored)
            assert stored["device_hash"] == hashlib.sha256(device_token.encode()).hexdigest()

            simulation_token = "Z" * 43
            await db.pos_connectors.insert_one({
                "_id": connector_id, "company_id": "company", "status": "active",
                "device_hash": hashlib.sha256(simulation_token.encode()).hexdigest(),
            })
            await db.tenants.insert_one({"id": "tenant-1", "company_id": "company"})
            await db.invoices.insert_one({
                "id": "invoice-1", "company_id": "company", "tenant_id": "tenant-1",
                "status": "open", "amount": 10.25, "paid_amount": 0, "currency": "SRD",
            })
            reserved = await dispatch.reserve_coordinated_invoice(
                db, company_id="company", connector_id=connector_id, tenant_id="tenant-1", invoice_id="invoice-1",
                expected_amount_cents=1025, expected_currency="SRD", authorization_id=str(uuid.uuid4()),
            )
            identity = {key: reserved[key] for key in ("company_id", "connector_id", "obligation_kind",
                                                       "obligation_id", "transaction_id")}
            with pytest.raises(HTTPException) as error:
                await dispatch.authenticated_dispatch(db, **identity, device_token=simulation_token,
                                                      expected_amount_cents=1025, expected_currency="SRD")
            assert error.value.status_code == 401
            assert (await dispatch.authenticated_dispatch(
                db, **identity, device_token=device_token, expected_amount_cents=1025, expected_currency="SRD",
            ))["state"] == "dispatched"
            with pytest.raises(HTTPException) as error:
                await registry.revoke(db, company_id="other", connector_id=connector_id, revoked_by="admin")
            assert error.value.status_code == 404
            assert await registry.revoke(db, company_id="company", connector_id=connector_id,
                                         revoked_by="admin") == {"status": "revoked"}
            stored = await db.pos_live_connectors.find_one({"_id": connector_id})
            assert stored["status"] == "revoked" and "device_hash" not in stored
            await registry.revoke(db, company_id="company", connector_id=connector_id, revoked_by="another-admin")
            assert (await db.pos_live_connectors.find_one({"_id": connector_id}))["revoked_by"] == "admin"
            with pytest.raises(HTTPException) as error:
                await dispatch.authenticated_report_unverified(db, **identity, device_token=device_token, report="review")
            assert error.value.status_code == 401

            expired = await registry.create(db, company_id="company", name="Expired", created_by="admin")
            await db.pos_live_connectors.update_one({"_id": expired["id"]}, {
                "$set": {"enrollment_expires": datetime.now(timezone.utc) - timedelta(seconds=1)},
            })
            with pytest.raises(HTTPException) as error:
                await registry.enroll(db, company_id="company", connector_id=expired["id"],
                                      enrollment_token=expired["enrollment_token"])
            assert error.value.status_code == 401
            await registry.revoke(db, company_id="company", connector_id=expired["id"], revoked_by="admin")
            assert "enrollment_hash" not in await db.pos_live_connectors.find_one({"_id": expired["id"]})
            with pytest.raises(HTTPException) as error:
                await registry.enroll(db, company_id="company", connector_id=expired["id"],
                                      enrollment_token=expired["enrollment_token"])
            assert error.value.status_code == 401
            assert await db.payments.count_documents({}) == 0
        finally:
            await client.drop_database(db_name)
            client.close()

    asyncio.run(scenario())
