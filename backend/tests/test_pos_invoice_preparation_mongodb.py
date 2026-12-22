import asyncio
import hashlib
import os
import re
import uuid

import pytest
from fastapi import HTTPException
from motor.motor_asyncio import AsyncIOMotorClient

import pos_invoice_preparation as preparation
import pos_obligation_guard as guard
import pos_payment_dispatch as dispatch


def test_invoice_preparation_is_atomic_scoped_and_not_dispatchable():
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_pos_invoice_test_{uuid.uuid4().hex}"
        db = client[name]
        base = {"company_id": "company", "tenant_id": "tenant", "invoice_id": "invoice", "request_id": "request"}
        try:
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.invoices.insert_many([
                {"id": "invoice", "company_id": "company", "tenant_id": "tenant", "status": "partial",
                 "amount": 200, "amount_due": 125.25, "paid_amount": 25.10, "currency": "SRD"},
                {"id": "other-invoice", "company_id": "company", "tenant_id": "tenant", "status": "open",
                 "amount": 50, "paid_amount": 0, "currency": "SRD"},
                {"id": "invalid", "company_id": "company", "tenant_id": "tenant", "status": "open",
                 "amount": 50, "paid_amount": None},
                *[{"id": invoice_id, "company_id": "company", "tenant_id": "tenant", "status": "open",
                   "amount": 50, "paid_amount": 0} for invoice_id in ("race-a", "race-b")],
            ])
            for change in ({"company_id": "other"}, {"tenant_id": "other"}, {"invoice_id": "invalid"}):
                with pytest.raises(HTTPException):
                    await preparation.prepare_invoice(db, **{**base, **change})
            assert await db.pos_invoice_preparations.count_documents({}) == 0
            assert "rent_checkout_reservation" not in await db.invoices.find_one({"id": "invalid"})

            results = await asyncio.gather(*(preparation.prepare_invoice(db, **base) for _ in range(5)))
            assert all(result == results[0] for result in results)
            assert results[0]["amount_cents"] == 10015
            assert results[0]["state"] == "prepared_not_dispatchable"
            assert await db.pos_invoice_preparations.count_documents({}) == 1
            invoice = await db.invoices.find_one({"id": "invoice"})
            assert invoice["rent_checkout_reservation"].startswith("pos-preparation:")
            assert await db.pos_terminal_operations.count_documents({}) == 0
            with pytest.raises(HTTPException):
                await dispatch.dispatch(db, company_id="company", obligation_kind="invoice",
                                        obligation_id="invoice", connector_id="connector", transaction_id="transaction")

            for change in ({"request_id": "another-request"}, {"invoice_id": "other-invoice"}):
                with pytest.raises(HTTPException) as error:
                    await preparation.prepare_invoice(db, **{**base, **change})
                assert error.value.status_code == 409
            assert "rent_checkout_reservation" not in await db.invoices.find_one({"id": "other-invoice"})

            await db.invoices.update_one({"id": "invoice"}, {"$unset": {"rent_checkout_reservation": ""}})
            with pytest.raises(HTTPException) as error:
                await preparation.prepare_invoice(db, **base)
            assert error.value.status_code == 409
            with pytest.raises(HTTPException) as error:
                await preparation.prepare_invoice(db, **{**base, "request_id": "after-lost-lock"})
            assert error.value.status_code == 409
            assert "rent_checkout_reservation" not in await db.invoices.find_one({"id": "invoice"})
            assert await db.pos_invoice_preparations.count_documents({"company_id": "company", "invoice_id": "invoice"}) == 1
            assert await db.payments.count_documents({}) == 0

            async def prepare_race():
                try:
                    return await preparation.prepare_invoice(
                        db, company_id="company", tenant_id="tenant", invoice_id="other-invoice", request_id="race",
                    )
                except HTTPException as error:
                    return error

            async def competing_reservation():
                return await db.invoices.update_one(
                    {"id": "other-invoice", "company_id": "company",
                     "rent_checkout_reservation": {"$exists": False}},
                    {"$set": {"rent_checkout_reservation": "online-checkout"}},
                )

            prepared, competing = await asyncio.gather(prepare_race(), competing_reservation())
            if isinstance(prepared, HTTPException):
                assert prepared.status_code == 409 and competing.modified_count == 1
                assert await db.pos_invoice_preparations.count_documents({"request_id": "race"}) == 0
            else:
                assert prepared["state"] == "prepared_not_dispatchable" and competing.modified_count == 0

            async def same_request(invoice_id):
                try:
                    return await preparation.prepare_invoice(
                        db, company_id="company", tenant_id="tenant", invoice_id=invoice_id, request_id="same",
                    )
                except HTTPException as error:
                    return error

            concurrent = await asyncio.gather(same_request("race-a"), same_request("race-b"))
            assert len([result for result in concurrent if isinstance(result, dict)]) == 1
            assert len([result for result in concurrent if isinstance(result, HTTPException)
                        and result.status_code == 409]) == 1
            assert await db.pos_invoice_preparations.count_documents({"request_id": "same"}) == 1
            assert await db.invoices.count_documents({
                "id": {"$in": ["race-a", "race-b"]}, "rent_checkout_reservation": {"$exists": True},
            }) == 1
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_invoice_preparation_blocks_known_unresolved_payment_history():
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_pos_history_test_{uuid.uuid4().hex}"
        db = client[name]
        args = {"company_id": "company", "tenant_id": "tenant", "invoice_id": "invoice", "request_id": "request"}
        try:
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant",
                "status": "open", "amount": 100, "paid_amount": 25,
            })
            conflicts = [
                (db.rent_checkouts, {"status": "open", "superseded_pending": True}),
                (db.rent_checkouts, {"status": "pending"}),
                (db.rent_checkouts, {"status": "review"}),
                (db.payments, {"status": "pending_approval"}),
                (db.payments, {"status": "allocation_review"}),
                (db.payments, {"credit_application_state": "processing"}),
                (db.payments, {"duplicate_receipt_state": "review"}),
            ]
            for collection, conflict in conflicts:
                inserted = await collection.insert_one({"company_id": "company", "tenant_id": "tenant", **conflict})
                with pytest.raises(HTTPException) as error:
                    await preparation.prepare_invoice(db, **args)
                assert error.value.status_code == 409
                assert "rent_checkout_reservation" not in await db.invoices.find_one({"id": "invoice"})
                assert await db.pos_invoice_preparations.count_documents({}) == 0
                await collection.delete_one({"_id": inserted.inserted_id})

            operation = await db.pos_terminal_operations.insert_one({
                "company_id": "company", "obligation_id": "invoice", "state": "review",
            })
            with pytest.raises(HTTPException) as error:
                await preparation.prepare_invoice(db, **args)
            assert error.value.status_code == 409
            await db.pos_terminal_operations.delete_one({"_id": operation.inserted_id})

            await db.rent_checkouts.insert_many([
                {"company_id": "other", "tenant_id": "tenant", "status": "pending"},
                {"company_id": "company", "tenant_id": "other", "superseded_pending": True},
                {"company_id": "company", "tenant_id": "tenant", "status": "paid"},
            ])
            await db.payments.insert_one({
                "company_id": "company", "tenant_id": "other", "status": "allocation_review",
            })
            result = await preparation.prepare_invoice(db, **args)
            assert result["amount_cents"] == 7500 and result["state"] == "prepared_not_dispatchable"
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_existing_invoice_preparation_revalidates_balance_claims_and_guard():
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_pos_retry_test_{uuid.uuid4().hex}"
        db = client[name]
        args = {"company_id": "company", "tenant_id": "tenant", "invoice_id": "invoice", "request_id": "request"}
        try:
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant",
                "status": "open", "amount": 100, "paid_amount": 0, "currency": "SRD",
            })
            original = await preparation.prepare_invoice(db, **args)
            saved = await db.pos_invoice_preparations.find_one({"request_id": "request"})
            invoice = await db.invoices.find_one({"id": "invoice"})
            lock = invoice["rent_checkout_reservation"]

            async def rejected():
                with pytest.raises(HTTPException) as error:
                    await preparation.prepare_invoice(db, **args)
                assert error.value.status_code == 409
                assert (await db.invoices.find_one({"id": "invoice"}))["rent_checkout_reservation"] == lock
                assert await db.payments.count_documents({}) == 0

            for changes, restore in [
                ({"paid_amount": 10}, {"paid_amount": 0}),
                ({"currency": "USD"}, {"currency": "SRD"}),
                ({"status": "paid"}, {"status": "open"}),
            ]:
                await db.invoices.update_one({"_id": invoice["_id"]}, {"$set": changes})
                await rejected()
                await db.invoices.update_one({"_id": invoice["_id"]}, {"$set": restore})
            for field in ("cash_rent_claim_id", "online_rent_claim_id"):
                await db.tenants.update_one({"id": "tenant"}, {"$set": {field: "claim"}})
                await rejected()
                await db.tenants.update_one({"id": "tenant"}, {"$unset": {field: ""}})

            checkout = await db.rent_checkouts.insert_one({
                "company_id": "company", "tenant_id": "tenant", "status": "pending",
            })
            await rejected()
            await db.rent_checkouts.delete_one({"_id": checkout.inserted_id})
            operation = await db.pos_terminal_operations.insert_one({
                "company_id": "company", "obligation_id": "invoice", "state": "review",
            })
            await rejected()
            await db.pos_terminal_operations.delete_one({"_id": operation.inserted_id})

            await db.pos_invoice_preparations.update_one(
                {"_id": saved["_id"]}, {"$set": {"guard_generation": "0" * 32}},
            )
            await rejected()
            await db.pos_invoice_preparations.update_one(
                {"_id": saved["_id"]}, {"$set": {"guard_generation": saved["guard_generation"]}},
            )
            await db.pos_invoice_preparations.update_one({"_id": saved["_id"]}, {"$set": {"amount_cents": True}})
            await rejected()
            await db.pos_invoice_preparations.update_one(
                {"_id": saved["_id"]}, {"$set": {"amount_cents": saved["amount_cents"]}},
            )
            duplicate = await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await rejected()
            await db.tenants.delete_one({"_id": duplicate.inserted_id})
            duplicate_invoice = await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "other",
                "status": "open", "amount": 100, "paid_amount": 0,
            })
            await rejected()
            await db.invoices.delete_one({"_id": duplicate_invoice.inserted_id})

            guard_id = guard._key("company", "invoice")
            await db.pos_obligation_guards.update_one({"_id": guard_id}, {"$unset": {"generation": ""}})
            await rejected()
            await db.pos_obligation_guards.update_one(
                {"_id": guard_id}, {"$set": {"generation": saved["guard_generation"]}},
            )
            assert await preparation.prepare_invoice(db, **args) == original
            assert await db.pos_invoice_preparations.find_one({"_id": saved["_id"]}) == saved
            other_invoice = await db.invoices.insert_one({
                "id": "invalid-guard", "company_id": "company", "tenant_id": "tenant",
                "status": "open", "amount": 100, "paid_amount": 0,
            })
            await guard.ensure_guard(db, company_id="company", obligation_id="invalid-guard")
            await db.pos_obligation_guards.update_one(
                {"_id": guard._key("company", "invalid-guard")}, {"$unset": {"generation": ""}},
            )
            with pytest.raises(HTTPException) as error:
                await preparation.prepare_invoice(
                    db, **{**args, "invoice_id": "invalid-guard", "request_id": "invalid-guard"},
                )
            assert error.value.status_code == 409
            assert "rent_checkout_reservation" not in await db.invoices.find_one({"_id": other_invoice.inserted_id})
            assert await db.pos_invoice_preparations.count_documents({"request_id": "invalid-guard"}) == 0
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_provider_history_blocks_invoice_preparation_and_cancellation():
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_pos_provider_history_{uuid.uuid4().hex}"
        db = client[name]
        args = {"company_id": "company", "tenant_id": "tenant", "invoice_id": "invoice", "request_id": "request"}
        try:
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant",
                "status": "open", "amount": 100, "paid_amount": 0, "currency": "SRD",
            })
            collections = (db.kiosk_uni5pay_payments, db.kiosk_stripe_payments, db.kiosk_mope_payments)
            for collection in collections:
                await collection.insert_many([
                    {"company_id": "other", "tenant_id": "tenant", "status": "pending"},
                    {"company_id": "company", "tenant_id": "other", "status": "pending"},
                ])
                for status in ("pending", "paid", "failed", None):
                    tx = await collection.insert_one({"company_id": "company", "tenant_id": "tenant", "status": status})
                    with pytest.raises(HTTPException) as error:
                        await preparation.prepare_invoice(db, **args)
                    assert error.value.status_code == 409
                    assert "rent_checkout_reservation" not in await db.invoices.find_one({"id": "invoice"})
                    assert await db.pos_invoice_preparations.count_documents({}) == 0
                    await collection.delete_one({"_id": tx.inserted_id})

            first = await preparation.prepare_invoice(db, **args)
            assert first["state"] == "prepared_not_dispatchable"
            for collection in collections:
                tx = await collection.insert_one({"company_id": "company", "tenant_id": "tenant", "status": "paid"})
                inspection = await preparation.inspect_preparation(db, **args)
                assert inspection["known_conflicts"]["provider_history"] is True
                assert not inspection["release_allowed"]
                for action in (
                    lambda: preparation.prepare_invoice(db, **args),
                    lambda: preparation.cancel_unissued_preparation(db, **args, actor_id="admin"),
                ):
                    with pytest.raises(HTTPException) as error:
                        await action()
                    assert error.value.status_code == 409
                assert (await db.invoices.find_one({"id": "invoice"}))["rent_checkout_reservation"].startswith("pos-preparation:")
                await collection.delete_one({"_id": tx.inserted_id})
            assert (await preparation.prepare_invoice(db, **args)) == first
            assert await db.payments.count_documents({}) == 0
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_preparation_inspection_is_scoped_read_only_and_never_authorizes_release():
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_pos_inspect_test_{uuid.uuid4().hex}"
        db = client[name]
        args = {"company_id": "company", "tenant_id": "tenant", "invoice_id": "invoice", "request_id": "request"}
        try:
            await db.tenants.insert_many([
                {"id": "tenant", "company_id": "company"},
                {"id": "tenant", "company_id": "other"},
            ])
            await db.invoices.insert_many([
                {"id": "invoice", "company_id": company, "tenant_id": "tenant",
                 "status": "open", "amount": 100, "paid_amount": 25, "currency": "SRD"}
                for company in ("company", "other")
            ])
            await preparation.prepare_invoice(db, **args)
            for change in ({"company_id": "other"}, {"tenant_id": "other"},
                           {"invoice_id": "other"}, {"request_id": "other"}):
                with pytest.raises(HTTPException) as error:
                    await preparation.inspect_preparation(db, **{**args, **change})
                assert error.value.status_code == 404

            before_invoice = await db.invoices.find_one({"id": "invoice", "company_id": "company"})
            before_preparation = await db.pos_invoice_preparations.find_one({"company_id": "company"})
            before_guard = await db.pos_obligation_guards.find_one({"company_id": "company", "obligation_id": "invoice"})
            initial = await preparation.inspect_preparation(db, **args)
            assert initial["preparation_state"] == "prepared_not_dispatchable"
            assert initial["invoice_lock"] == "held"
            assert initial["preparation_guard"] == "valid" and initial["guard"] == "matches"
            assert initial["known_conflicts"] == {
                "online_checkout": False, "unconfirmed_payment": False, "terminal_operation": False,
                "provider_history": False,
            }
            assert initial["release_allowed"] is False
            assert not initial["cash_claim"] and not initial["online_claim"] and not initial["tenant_missing"]
            assert before_guard["generation"] not in str(initial)
            assert before_preparation["reservation_id"] not in str(initial)
            assert await db.invoices.find_one({"_id": before_invoice["_id"]}) == before_invoice
            assert await db.pos_invoice_preparations.find_one({"_id": before_preparation["_id"]}) == before_preparation
            assert await db.pos_obligation_guards.find_one({"_id": before_guard["_id"]}) == before_guard

            for value, expected in ((None, "missing"), ("invalid", "invalid")):
                await db.pos_invoice_preparations.update_one(
                    {"_id": before_preparation["_id"]}, {"$set": {"guard_generation": value}},
                )
                result = await preparation.inspect_preparation(db, **args)
                assert result["preparation_guard"] == expected and result["guard"] == "unverifiable"
                assert result["release_allowed"] is False
            await db.pos_invoice_preparations.replace_one({"_id": before_preparation["_id"]}, before_preparation)

            for changes, expected in (
                ({"generation": "invalid"}, "invalid"),
                ({"generation": "f" * 32 if before_guard["generation"] != "f" * 32 else "e" * 32}, "changed"),
                ({"company_id": "other"}, "missing"),
            ):
                await db.pos_obligation_guards.update_one({"_id": before_guard["_id"]}, {"$set": changes})
                current = await db.pos_obligation_guards.find_one({"_id": before_guard["_id"]})
                result = await preparation.inspect_preparation(db, **args)
                assert result["preparation_guard"] == "valid" and result["guard"] == expected
                assert result["release_allowed"] is False
                assert await db.pos_obligation_guards.find_one({"_id": before_guard["_id"]}) == current
                await db.pos_obligation_guards.replace_one({"_id": before_guard["_id"]}, before_guard)
            await db.pos_obligation_guards.delete_one({"_id": before_guard["_id"]})
            assert (await preparation.inspect_preparation(db, **args))["guard"] == "missing"
            await db.pos_obligation_guards.insert_one(before_guard)

            await db.pos_terminal_operations.insert_one({
                "company_id": "other", "obligation_id": "invoice", "state": "dispatched",
            })
            assert not (await preparation.inspect_preparation(db, **args))["known_conflicts"]["terminal_operation"]
            await db.pos_terminal_operations.insert_one({
                "company_id": "company", "obligation_kind": "invoice", "obligation_id": "invoice",
                "state": "review",
            })
            await db.rent_checkouts.insert_one({"company_id": "company", "tenant_id": "tenant", "status": "review"})
            await db.payments.insert_one({"company_id": "company", "tenant_id": "tenant", "status": "allocation_review"})
            await db.kiosk_uni5pay_payments.insert_one({"company_id": "company", "tenant_id": "tenant", "status": "paid"})
            await db.tenants.update_one(
                {"company_id": "company", "id": "tenant"},
                {"$set": {"cash_rent_claim_id": "cash", "online_rent_claim_id": "online"}},
            )
            result = await preparation.inspect_preparation(db, **args)
            assert all(result["known_conflicts"].values())
            assert result["cash_claim"] and result["online_claim"] and not result["release_allowed"]

            await db.invoices.update_one({"_id": before_invoice["_id"]}, {"$unset": {"rent_checkout_reservation": ""}})
            assert (await preparation.inspect_preparation(db, **args))["invoice_lock"] == "missing"
            await db.invoices.update_one({"_id": before_invoice["_id"]}, {"$set": {"rent_checkout_reservation": "other"}})
            assert (await preparation.inspect_preparation(db, **args))["invoice_lock"] == "different"
            await db.invoices.delete_one({"_id": before_invoice["_id"]})
            assert (await preparation.inspect_preparation(db, **args))["invoice_lock"] == "invoice_missing"
            await db.pos_invoice_preparations.update_one(
                {"_id": before_preparation["_id"]},
                {"$set": {"reservation_id": "unexpected", "state": "unknown"}},
            )
            result = await preparation.inspect_preparation(db, **args)
            assert result["invoice_lock"] == "invalid_preparation" and result["preparation_state"] == "unexpected"
            assert result["release_allowed"] is False
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_preparation_and_command_creation_are_serialized():
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_pos_guard_test_{uuid.uuid4().hex}"
        db = client[name]
        invoice_ids = ["prepared", "queued", "legacy", "orphan"] + [f"race-{i}" for i in range(10)]
        try:
            await db.tenants.insert_many([
                {"id": "tenant", "company_id": "company"},
                {"id": "tenant", "company_id": "other"},
            ])
            await db.invoices.insert_many([
                {"id": invoice_id, "company_id": "company", "tenant_id": "tenant",
                 "currency": "SRD", "status": "open", "amount": 100, "paid_amount": 0}
                for invoice_id in invoice_ids
            ])

            async def prepare(invoice_id):
                return await preparation.prepare_invoice(
                    db, company_id="company", tenant_id="tenant", invoice_id=invoice_id, request_id=invoice_id,
                )

            async def reserve(invoice_id, *, company="company", kind="invoice"):
                return await dispatch.reserve(
                    db, company_id=company, obligation_kind=kind, obligation_id=invoice_id,
                    connector_id="connector", amount_cents=10000, currency="SRD",
                )

            await prepare("prepared")
            for kind in ("invoice", "other"):
                with pytest.raises(HTTPException) as error:
                    await reserve("prepared", kind=kind)
                assert error.value.status_code == 409
            assert (await reserve("prepared", company="other"))["state"] == "queued"
            assert await db.pos_terminal_operations.count_documents({
                "company_id": "company", "obligation_id": "prepared",
            }) == 0

            await reserve("queued")
            with pytest.raises(HTTPException) as error:
                await prepare("queued")
            assert error.value.status_code == 409
            assert "rent_checkout_reservation" not in await db.invoices.find_one({"id": "queued"})

            legacy = await reserve("legacy")
            await db.pos_invoice_preparations.insert_one({
                "_id": "legacy-preparation", "company_id": "company", "tenant_id": "tenant",
                "invoice_id": "legacy", "state": "prepared_not_dispatchable",
            })
            identity = {key: legacy[key] for key in ("company_id", "obligation_kind", "obligation_id",
                                                      "connector_id", "transaction_id")}
            with pytest.raises(HTTPException) as error:
                await dispatch.dispatch(db, **identity)
            assert error.value.status_code == 409
            token = "A" * 43
            await db.pos_live_connectors.insert_one({
                "_id": "connector", "company_id": "company", "mode": "live", "status": "active",
                "device_hash": hashlib.sha256(token.encode("ascii")).hexdigest(),
            })
            with pytest.raises(HTTPException) as error:
                await dispatch.authenticated_dispatch(db, **identity, device_token=token,
                                                      expected_amount_cents=10000, expected_currency="SRD")
            assert error.value.status_code == 409
            assert (await dispatch.status(db, company_id="company", obligation_kind="invoice",
                                          obligation_id="legacy"))["state"] == "queued"
            async with await client.start_session() as session:
                with pytest.raises(HTTPException) as error:
                    await dispatch.dispatch(db, **identity, session=session)
                assert error.value.status_code == 409

            no_guard = await reserve("legacy-no-guard")
            await db.pos_obligation_guards.delete_one({
                "company_id": "company", "obligation_id": "legacy-no-guard",
            })
            no_guard_identity = {key: no_guard[key] for key in ("company_id", "obligation_kind", "obligation_id",
                                                                 "connector_id", "transaction_id")}
            with pytest.raises(HTTPException) as error:
                await dispatch.authenticated_dispatch(db, **no_guard_identity, device_token=token,
                                                      expected_amount_cents=10000, expected_currency="SRD")
            assert error.value.status_code == 409
            assert (await dispatch.status(db, company_id="company", obligation_kind="invoice",
                                          obligation_id="legacy-no-guard"))["state"] == "queued"

            await db.invoices.update_one(
                {"id": "orphan", "company_id": "company"},
                {"$set": {"rent_checkout_reservation": "pos-preparation:orphan"}},
            )
            with pytest.raises(HTTPException) as error:
                await reserve("orphan")
            assert error.value.status_code == 409

            async def try_prepare(invoice_id):
                try:
                    await prepare(invoice_id)
                    return True
                except HTTPException as error:
                    assert error.status_code == 409
                    return False

            async def try_reserve(invoice_id):
                try:
                    await reserve(invoice_id)
                    return True
                except HTTPException as error:
                    assert error.status_code == 409
                    return False

            for invoice_id in invoice_ids[4:]:
                prepared, queued = await asyncio.gather(try_prepare(invoice_id), try_reserve(invoice_id))
                assert prepared != queued
                assert await db.pos_invoice_preparations.count_documents({
                    "company_id": "company", "invoice_id": invoice_id,
                }) == int(prepared)
                assert await db.pos_terminal_operations.count_documents({
                    "company_id": "company", "obligation_id": invoice_id,
                }) == int(queued)
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_guarded_unissued_preparation_can_be_cancelled_atomically():
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_pos_cancel_test_{uuid.uuid4().hex}"
        db = client[name]
        cases = ("happy", "concurrent", "old", "legacy-guard", "missing-guard", "replaced-guard", "conflict",
                 "online", "cash", "changed-lock", "race", "duplicate-tenant", "duplicate-invoice",
                 "missing-tenant", "missing-invoice", "changed-balance", "changed-currency",
                 "closed-invoice", "invalid-amount")
        try:
            await db.tenants.insert_many([{"id": case, "company_id": "company"} for case in cases])
            await db.invoices.insert_many([
                {"id": case, "company_id": "company", "tenant_id": case,
                 "currency": "SRD", "status": "open", "amount": 100, "paid_amount": 0}
                for case in cases
            ])

            def args(case):
                return {"company_id": "company", "tenant_id": case, "invoice_id": case, "request_id": case}

            async def cancel(case, **overrides):
                return await preparation.cancel_unissued_preparation(
                    db, **{**args(case), "actor_id": "admin", **overrides},
                )

            for case in cases:
                await preparation.prepare_invoice(db, **args(case))
            await db.pos_obligation_guards.update_one(
                {"company_id": "company", "obligation_id": "legacy-guard"}, {"$unset": {"generation": ""}},
            )
            await db.pos_invoice_preparations.update_one(
                {"invoice_id": "legacy-guard"}, {"$unset": {"guard_generation": ""}},
            )

            for changes in ({"company_id": "other"}, {"tenant_id": "other"},
                            {"invoice_id": "other"}, {"request_id": "other"}):
                with pytest.raises(HTTPException) as error:
                    await cancel("happy", **changes)
                assert error.value.status_code == 404
            with pytest.raises(HTTPException) as error:
                await cancel("happy", actor_id="")
            assert error.value.status_code == 400

            result = await cancel("happy")
            assert result["state"] == "cancelled_not_dispatchable"
            assert await cancel("happy") == result
            invoice = await db.invoices.find_one({"id": "happy"})
            assert "rent_checkout_reservation" not in invoice
            doc = await db.pos_invoice_preparations.find_one({"company_id": "company", "invoice_id": "happy"})
            assert doc["cancelled_by"] == "admin" and doc["cancelled_at"] == result["cancelled_at"]
            status = await preparation.inspect_preparation(db, **args("happy"))
            assert status["preparation_state"] == "cancelled_not_dispatchable" and status["release_allowed"] is False
            with pytest.raises(HTTPException) as error:
                await preparation.prepare_invoice(db, **args("happy"))
            assert error.value.status_code == 409
            with pytest.raises(HTTPException) as error:
                await dispatch.reserve(db, company_id="company", obligation_kind="invoice",
                                       obligation_id="happy", connector_id="connector",
                                       amount_cents=10000, currency="SRD")
            assert error.value.status_code == 409
            with pytest.raises(HTTPException) as error:
                await preparation.prepare_invoice(db, **{**args("happy"), "request_id": "new-happy"})
            assert error.value.status_code == 409
            assert "rent_checkout_reservation" not in await db.invoices.find_one({"id": "happy"})
            assert await db.pos_invoice_preparations.count_documents({"company_id": "company", "invoice_id": "happy"}) == 1
            new_lock = "external-new-reservation"
            await db.invoices.update_one({"id": "happy"}, {"$set": {"rent_checkout_reservation": new_lock}})
            assert await cancel("happy") == result
            assert (await db.invoices.find_one({"id": "happy"}))["rent_checkout_reservation"] == new_lock

            await db.tenants.insert_one({"id": "happy", "company_id": "other-company"})
            await db.invoices.insert_one({
                "id": "happy", "company_id": "other-company", "tenant_id": "happy",
                "currency": "SRD", "status": "open", "amount": 100, "paid_amount": 0,
            })
            other = await preparation.prepare_invoice(
                db, **{**args("happy"), "company_id": "other-company", "request_id": "other-company-happy"},
            )
            assert other["state"] == "prepared_not_dispatchable"

            cancelled = await asyncio.gather(*(cancel("concurrent") for _ in range(5)))
            assert all(item == cancelled[0] for item in cancelled)
            assert "rent_checkout_reservation" not in await db.invoices.find_one({"id": "concurrent"})

            await db.pos_invoice_preparations.update_one(
                {"invoice_id": "old"}, {"$unset": {"guard_generation": ""}},
            )
            await db.pos_obligation_guards.delete_one({"company_id": "company", "obligation_id": "missing-guard"})
            await db.pos_obligation_guards.delete_one({"company_id": "company", "obligation_id": "replaced-guard"})
            await guard.ensure_guard(db, company_id="company", obligation_id="replaced-guard")
            await db.pos_terminal_operations.insert_one({
                "company_id": "company", "obligation_id": "conflict", "state": "dispatched",
            })
            await db.tenants.update_one({"id": "online"}, {"$set": {"online_rent_claim_id": "existing"}})
            await db.tenants.update_one({"id": "cash"}, {"$set": {"cash_rent_claim_id": "existing"}})
            await db.invoices.update_one(
                {"id": "changed-lock"}, {"$set": {"rent_checkout_reservation": "different-reservation"}},
            )
            await db.tenants.insert_one({"id": "duplicate-tenant", "company_id": "company",
                                         "online_rent_claim_id": "existing"})
            await db.invoices.insert_one({
                "id": "duplicate-invoice", "company_id": "company", "tenant_id": "other",
                "currency": "SRD", "status": "open", "amount": 100, "paid_amount": 0,
            })
            await db.tenants.delete_one({"id": "missing-tenant", "company_id": "company"})
            await db.invoices.delete_one({"id": "missing-invoice", "company_id": "company"})
            await db.invoices.update_one({"id": "changed-balance"}, {"$set": {"paid_amount": 10}})
            await db.invoices.update_one({"id": "changed-currency"}, {"$set": {"currency": "USD"}})
            await db.invoices.update_one({"id": "closed-invoice"}, {"$set": {"status": "paid"}})
            await db.pos_invoice_preparations.update_one({"invoice_id": "invalid-amount"},
                                                        {"$set": {"amount_cents": True}})
            for case in ("old", "legacy-guard", "missing-guard", "replaced-guard", "conflict", "online",
                         "cash", "changed-lock", "duplicate-tenant", "duplicate-invoice", "missing-tenant",
                         "missing-invoice", "changed-balance", "changed-currency", "closed-invoice", "invalid-amount"):
                before = await db.invoices.find_one({"id": case, "tenant_id": case})
                with pytest.raises(HTTPException) as error:
                    await cancel(case)
                assert error.value.status_code == 409
                assert await db.invoices.find_one({"id": case, "tenant_id": case}) == before
                doc = await db.pos_invoice_preparations.find_one({"company_id": "company", "invoice_id": case})
                assert doc["state"] == "prepared_not_dispatchable"

            duplicate = await db.tenants.insert_one({"id": "happy", "company_id": "company"})
            with pytest.raises(HTTPException) as error:
                await cancel("happy")
            assert error.value.status_code == 409
            assert (await db.invoices.find_one({"id": "happy", "company_id": "company"}))["rent_checkout_reservation"] == new_lock
            await db.tenants.delete_one({"_id": duplicate.inserted_id})
            assert await cancel("happy") == result

            async def competing_reserve():
                try:
                    await dispatch.reserve(db, company_id="company", obligation_kind="invoice", obligation_id="race",
                                           connector_id="connector", amount_cents=10000, currency="SRD")
                except HTTPException as error:
                    assert error.status_code == 409
                    return
                pytest.fail("A non-dispatchable or cancelled preparation must block dispatch")

            async def competing_prepare():
                with pytest.raises(HTTPException) as error:
                    await preparation.prepare_invoice(db, **{**args("race"), "request_id": "race-new"})
                assert error.value.status_code == 409

            cancelled_race, _, _ = await asyncio.gather(cancel("race"), competing_reserve(), competing_prepare())
            assert cancelled_race["state"] == "cancelled_not_dispatchable"
            assert await db.pos_terminal_operations.count_documents({"company_id": "company", "obligation_id": "race"}) == 0
            assert await db.pos_invoice_preparations.count_documents({"company_id": "company", "invoice_id": "race"}) == 1
            assert "rent_checkout_reservation" not in await db.invoices.find_one({"id": "race", "company_id": "company"})
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_preparations_and_coordinated_operations_are_serialized_per_tenant():
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"pos_preparation_tenant_{uuid.uuid4().hex}"
        db = client[name]
        tenants = ["pre-first", "pos-first", "cancel", "missing-tenant", "incomplete", "incomplete-cancel", "ambiguous",
                   *[f"race-{index}" for index in range(8)]]
        try:
            await db.pos_live_connectors.insert_one({
                "_id": "connector", "company_id": "company", "mode": "live",
                "status": "active", "device_hash": "a" * 64,
            })
            await db.tenants.insert_many([{"id": tenant, "company_id": "company"} for tenant in tenants])
            await db.invoices.insert_many([
                {"id": f"{tenant}-{kind}", "company_id": "company", "tenant_id": tenant,
                 "currency": "SRD", "status": "open", "amount": 100, "paid_amount": 0}
                for tenant in tenants for kind in ("preparation", "operation")
            ])

            def prep_args(tenant, company="company"):
                return {"company_id": company, "tenant_id": tenant, "invoice_id": f"{tenant}-preparation",
                        "request_id": f"{tenant}-request"}

            async def prepare(tenant, company="company"):
                return await preparation.prepare_invoice(db, **prep_args(tenant, company))

            async def coordinated(tenant, company="company"):
                return await dispatch.reserve_coordinated_invoice(
                    db, company_id=company, tenant_id=tenant, invoice_id=f"{tenant}-operation",
                    connector_id="connector",
                )

            async def cancel_preparation(tenant):
                return await preparation.cancel_unissued_preparation(
                    db, **prep_args(tenant), actor_id="admin",
                )

            async def must_conflict(coroutine):
                with pytest.raises(HTTPException) as error:
                    await coroutine
                assert error.value.status_code == 409

            await prepare("pre-first")
            await must_conflict(coordinated("pre-first"))
            cancelled, _ = await asyncio.gather(
                cancel_preparation("pre-first"), must_conflict(coordinated("pre-first")),
            )
            assert cancelled["state"] == "cancelled_not_dispatchable"
            await must_conflict(coordinated("pre-first"))

            await coordinated("pos-first")
            await must_conflict(prepare("pos-first"))
            await dispatch.cancel_coordinated_invoice(
                db, company_id="company", tenant_id="pos-first", invoice_id="pos-first-operation", actor_id="admin",
            )
            await must_conflict(prepare("pos-first"))

            await db.tenants.insert_one({"id": "pos-first", "company_id": "other"})
            await db.invoices.insert_one({
                "id": "pos-first-preparation", "company_id": "other", "tenant_id": "pos-first",
                "currency": "SRD", "status": "open", "amount": 100, "paid_amount": 0,
            })
            assert (await prepare("pos-first", "other"))["state"] == "prepared_not_dispatchable"

            await prepare("cancel")
            original_invoice = await db.invoices.find_one({"id": "cancel-preparation", "company_id": "company"})
            for fields in (
                {"state": "coordinated_not_dispatchable"},
                {"state": "queued", "invoice_reservation": "pos-coordinated:old"},
                {"state": "queued", "cancelled_invoice_reservation": "pos-coordinated:old"},
            ):
                inserted = await db.pos_terminal_operations.insert_one({
                    "company_id": "company", "obligation_id": "cancel-operation", **fields,
                })
                await must_conflict(prepare("cancel"))
                await must_conflict(cancel_preparation("cancel"))
                assert await db.invoices.find_one({"_id": original_invoice["_id"]}) == original_invoice
                assert (await db.pos_invoice_preparations.find_one({
                    "company_id": "company", "request_id": "cancel-request",
                }))["state"] == "prepared_not_dispatchable"
                await db.pos_terminal_operations.delete_one({"_id": inserted.inserted_id})
            assert (await cancel_preparation("cancel"))["state"] == "cancelled_not_dispatchable"

            await db.pos_terminal_operations.insert_one({
                "company_id": "company", "obligation_id": "missing-tenant-operation",
                "state": "coordinated_not_dispatchable",
            })
            await must_conflict(prepare("missing-tenant"))
            assert "rent_checkout_reservation" not in await db.invoices.find_one({
                "id": "missing-tenant-preparation", "company_id": "company",
            })

            await db.invoices.insert_many([
                {"id": f"incomplete-extra-{index}", "company_id": "company", "tenant_id": "incomplete"}
                for index in range(99)
            ])
            await must_conflict(prepare("incomplete"))
            await must_conflict(dispatch.reserve(
                db, company_id="company", obligation_kind="other", obligation_id="incomplete-operation",
                connector_id="connector", amount_cents=10000, currency="SRD",
            ))
            await prepare("incomplete-cancel")
            await db.invoices.insert_many([
                {"id": f"incomplete-cancel-extra-{index}", "company_id": "company", "tenant_id": "incomplete-cancel"}
                for index in range(99)
            ])
            await must_conflict(cancel_preparation("incomplete-cancel"))
            assert (await db.invoices.find_one({
                "id": "incomplete-cancel-preparation", "company_id": "company",
            }))["rent_checkout_reservation"].startswith("pos-preparation:")
            await db.invoices.insert_one({
                "id": "ambiguous-operation", "company_id": "company", "tenant_id": "pre-first",
            })
            await must_conflict(prepare("ambiguous"))

            async def attempt(coroutine):
                try:
                    return await coroutine
                except HTTPException as error:
                    assert error.status_code == 409
                    return None

            for index in range(8):
                tenant = f"race-{index}"
                prepared, operation = await asyncio.wait_for(
                    asyncio.gather(attempt(prepare(tenant)), attempt(coordinated(tenant))), timeout=15,
                )
                assert (prepared is None) != (operation is None)
                assert await db.pos_invoice_preparations.count_documents({
                    "company_id": "company", "tenant_id": tenant,
                }) == int(prepared is not None)
                assert await db.pos_terminal_operations.count_documents({
                    "company_id": "company", "tenant_id": tenant,
                }) == int(operation is not None)
                invoices = await db.invoices.find({
                    "company_id": "company", "tenant_id": tenant,
                    "rent_checkout_reservation": {"$exists": True},
                }).to_list(2)
                assert len(invoices) == 1
            assert await db.payments.count_documents({}) == 0
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())
