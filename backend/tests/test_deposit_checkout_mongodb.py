import asyncio
import os
import re
import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import HTTPException
from motor.motor_asyncio import AsyncIOMotorClient
from pymongo.errors import DuplicateKeyError

import deposit_checkout


def test_online_deposit_reservation_is_durable_and_exclusive(monkeypatch):
    url = os.environ.get("TEST_MONGO_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_deposit_checkout_test_{uuid.uuid4().hex}"
        db = client[name]
        args = {
            "company_id": "company", "tenant_id": "tenant", "method": "mope",
            "amount": "125.25", "currency": "SRD", "created_at": "2026-01-01T00:00:00Z",
        }
        try:
            await db.tenants.insert_one({
                "id": "tenant", "company_id": "company", "apartment_id": "apartment",
                "deposit_status": "pending", "deposit_required": True,
            })

            async def attempt(checkout_id):
                try:
                    return await deposit_checkout.reserve(db, checkout_id=checkout_id, **args)
                except HTTPException as error:
                    return error

            results = await asyncio.gather(attempt("first"), attempt("second"))
            successful = [item for item in results if isinstance(item, dict)]
            rejected = [item for item in results if isinstance(item, HTTPException)]
            assert len(successful) == len(rejected) == 1
            assert rejected[0].status_code == 409
            checkout = successful[0]
            assert checkout["status"] == "creating" and checkout["amount_cents"] == 12525
            assert await deposit_checkout.reserve(db, checkout_id=checkout["id"], **args) == checkout
            with pytest.raises(HTTPException) as exc:
                await deposit_checkout.reserve(db, checkout_id=checkout["id"], **{**args, "amount": "126"})
            assert exc.value.status_code == 409
            attached = await deposit_checkout.attach_provider(
                db, company_id="company", tenant_id="tenant", checkout_id=checkout["id"], provider_id="provider",
            )
            assert attached["status"] == "pending" and attached["provider_id"] == "provider"
            assert await deposit_checkout.attach_provider(
                db, company_id="company", tenant_id="tenant", checkout_id=checkout["id"], provider_id="provider",
            ) == attached
            with pytest.raises(HTTPException) as exc:
                await deposit_checkout.attach_provider(
                    db, company_id="company", tenant_id="tenant", checkout_id=checkout["id"], provider_id="other",
                )
            assert exc.value.status_code == 409
            with pytest.raises(HTTPException) as exc:
                await deposit_checkout.reserve(db, checkout_id="third", **{**args, "company_id": "other"})
            assert exc.value.status_code == 404

            verified = {
                "payment_request_id": "provider", "company_id": "company", "tenant_id": "tenant",
                "deposit_checkout_id": checkout["id"], "amount_cents": 12525,
                "currency": "SRD", "status": "paid",
            }
            await db.kiosk_mope_payments.insert_one({**verified, "status": "open", "booked_amount_cents": 0})
            await db.contracts.insert_many([
                {"id": "current", "tenant_id": "tenant", "company_id": "company",
                 "apartment_id": "apartment", "status": "draft", "active": False},
                {"id": "ended", "tenant_id": "tenant", "company_id": "company",
                 "apartment_id": "apartment", "status": "ended", "active": False},
                {"id": "cancelled", "tenant_id": "tenant", "company_id": "company",
                 "apartment_id": "apartment", "status": "cancelled", "active": False},
                {"id": "previous", "tenant_id": "tenant", "company_id": "company",
                 "apartment_id": "old-apartment", "status": "draft", "active": False},
                {"id": "other-company", "tenant_id": "tenant", "company_id": "other",
                 "apartment_id": "apartment", "status": "draft", "active": False},
            ])

            async def book(snapshot):
                return await deposit_checkout._book_verified(
                    db, client, company_id="company", tenant_id="tenant", checkout_id=checkout["id"],
                    verified=snapshot, created_at=args["created_at"], year=2026,
                )

            for change in (
                {"status": "open"}, {"amount_cents": 12526}, {"currency": "USD"},
                {"tenant_id": "other"}, {"company_id": "other"},
                {"payment_request_id": "other"}, {"deposit_checkout_id": "other"},
            ):
                with pytest.raises(HTTPException):
                    await book({**verified, **change})
            assert (await db.kiosk_mope_payments.find_one({"payment_request_id": "provider"}))["booked_amount_cents"] == 0
            assert await db.deposits.count_documents({}) == 0

            for created_at, year in (("2026-01-01", 2026), ("ongeldig", 2026),
                                     ("2026-01-01T00:00:00Z", 2025)):
                with pytest.raises(HTTPException) as exc:
                    await deposit_checkout._book_verified(
                        db, client, company_id="company", tenant_id="tenant", checkout_id=checkout["id"],
                        verified=verified, created_at=created_at, year=year,
                    )
                assert exc.value.status_code == 400
            assert await db.deposits.count_documents({}) == 0

            def fail_audit(*args):
                raise RuntimeError("test transaction rollback")

            with monkeypatch.context() as patch:
                patch.setattr(deposit_checkout.deposit_audit, "record_creation", fail_audit)
                with pytest.raises(RuntimeError, match="test transaction rollback"):
                    await book(verified)
            assert (await db.kiosk_mope_payments.find_one({"payment_request_id": "provider"}))["booked_amount_cents"] == 0
            assert await db.deposits.count_documents({}) == 0
            assert await db.counters.count_documents({}) == 0
            assert "followup" not in (await db.tenants.find_one({"id": "tenant"}))["deposit_checkout"]

            first, second = await asyncio.gather(book(verified), book(verified))
            assert first == second
            assert first["amount"] == 125.25 and first["method"] == "mope"
            assert await db.deposits.count_documents({}) == 1
            assert (await db.kiosk_mope_payments.find_one({"payment_request_id": "provider"}))["booked_amount_cents"] == 12525
            tenant = await db.tenants.find_one({"id": "tenant"})
            assert tenant["deposit_status"] == "paid"
            followup = tenant["deposit_checkout"]["followup"]
            assert followup == {
                "invoice": {"state": "pending", "period_year": 2026, "period_month": 1},
                "notification": {"state": "pending"},
            }
            status = await deposit_checkout.status(db, company_id="company", tenant_id="tenant")
            assert status["invoice_followup"] == status["notification_followup"] == "pending"
            assert await deposit_checkout._book_verified(
                db, client, company_id="company", tenant_id="tenant", checkout_id=checkout["id"],
                verified={}, created_at="2026-02-01T00:00:00Z", year=2026,
            ) == first
            assert (await db.tenants.find_one({"id": "tenant"}))["deposit_checkout"]["followup"] == followup
            await db.tenants.update_one(
                {"id": "tenant"}, {"$unset": {"deposit_checkout.followup": ""}},
            )
            status = await deposit_checkout.status(db, company_id="company", tenant_id="tenant")
            assert status["invoice_followup"] == status["notification_followup"] == "review"
            contracts = await db.contracts.find({"tenant_id": "tenant"}).to_list(None)
            assert {contract["id"] for contract in contracts if contract["active"]} == {"current"}

            for method in ("creditcard", "ideal", "uni5pay_qr", "uni5pay_link"):
                tenant_id = f"tenant-{method}"
                checkout_id = f"checkout-{method}"
                provider_id = f"provider-{method}"
                await db.tenants.insert_one({"id": tenant_id, "company_id": "company", "deposit_status": "pending", "deposit_required": True})
                await db.contracts.insert_one({
                    "tenant_id": tenant_id, "company_id": "company", "status": "draft", "active": False,
                })
                await deposit_checkout.reserve(
                    db, **{**args, "tenant_id": tenant_id, "method": method}, checkout_id=checkout_id,
                )
                await deposit_checkout.attach_provider(
                    db, company_id="company", tenant_id=tenant_id, checkout_id=checkout_id, provider_id=provider_id,
                )
                common = {
                    "company_id": "company", "tenant_id": tenant_id, "deposit_checkout_id": checkout_id,
                    "currency": "SRD", "status": "paid",
                }
                if method in ("creditcard", "ideal"):
                    collection = db.kiosk_stripe_payments
                    tx = {**common, "payment_intent_id": provider_id, "method": "card" if method == "creditcard" else "ideal",
                          "amount": 125.25, "amount_eur_cents": 1000, "mode": "test", "consumed": False}
                else:
                    collection = db.kiosk_uni5pay_payments
                    tx = {**common, "id": provider_id, "method": method.removeprefix("uni5pay_"),
                          "amount_cents": 12525, "original_amount": "125.25", "mode": "test",
                          "payment_link_id": "link", "booked_amount_cents": 0}
                await collection.insert_one(tx.copy())
                with pytest.raises(HTTPException):
                    await deposit_checkout._book_verified(
                        db, client, company_id="company", tenant_id=tenant_id, checkout_id=checkout_id,
                        verified={**tx, "method": "wrong"}, created_at=args["created_at"], year=2026,
                    )
                result = await deposit_checkout._book_verified(
                    db, client, company_id="company", tenant_id=tenant_id, checkout_id=checkout_id,
                    verified=tx, created_at="2026-02-01T01:00:00+02:00", year=2026,
                )
                assert result["method"] == method
                assert await db.deposits.count_documents({"tenant_id": tenant_id}) == 1
                assert (await db.contracts.find_one({"tenant_id": tenant_id}))["active"] is False
                assert (await db.tenants.find_one({"id": tenant_id}))["deposit_checkout"]["followup"]["invoice"] == {
                    "state": "pending", "period_year": 2026, "period_month": 1,
                }

            from routes import _deps

            with monkeypatch.context() as patch:
                patch.setattr(_deps, "get_current_user", lambda: None)
                patch.setattr(_deps, "get_kiosk_session", lambda: None)
                patch.setattr(_deps, "get_tenant_session", lambda: None)
                patch.setattr(_deps, "require_role", lambda role: lambda: None)
                from routes import company_stripe

                tenant_id, checkout_id, provider_id = "tenant-verified", "checkout-verified", "pi-verified"
                await db.tenants.insert_one({"id": tenant_id, "company_id": "company", "deposit_status": "pending", "deposit_required": True})
                await deposit_checkout.reserve(
                    db, **{**args, "tenant_id": tenant_id, "method": "creditcard"}, checkout_id=checkout_id,
                )
                await deposit_checkout.attach_provider(
                    db, company_id="company", tenant_id=tenant_id, checkout_id=checkout_id, provider_id=provider_id,
                )
                await db.kiosk_stripe_payments.insert_one({
                    "company_id": "company", "tenant_id": tenant_id, "deposit_checkout_id": checkout_id,
                    "payment_intent_id": provider_id, "method": "card", "amount": 125.25, "currency": "SRD",
                    "amount_eur_cents": 2000, "mode": "test", "status": "pending", "consumed": False,
                })
                pi = SimpleNamespace(
                    id=provider_id, amount=2000, amount_received=0, currency="eur", livemode=False,
                    payment_method_types=["card"], status="processing",
                    metadata={"company_id": "company", "tenant_id": tenant_id, "source": "surirent_deposit",
                              "deposit_checkout_id": checkout_id},
                )
                retrieve = Mock(return_value=pi)
                patch.setattr(company_stripe, "_cfg_doc", AsyncMock(return_value={
                    "stripe_config": {"test": {"secret_key": "test-key"}},
                }))
                patch.setattr(deposit_checkout.stripe.PaymentIntent, "retrieve", retrieve)

                async def book_from_provider():
                    return await deposit_checkout.book(
                        db, client, company_id="company", tenant_id=tenant_id, checkout_id=checkout_id,
                        created_at=args["created_at"], year=2026,
                    )

                with pytest.raises(HTTPException):
                    await book_from_provider()
                assert await db.deposits.count_documents({"tenant_id": tenant_id}) == 0
                assert not (await db.kiosk_stripe_payments.find_one({"payment_intent_id": provider_id}))["consumed"]
                pi.status, pi.amount_received = "succeeded", 2000
                original_verify = deposit_checkout._verify_provider

                async def changed_after_verification(*args, **kwargs):
                    verified = await original_verify(*args, **kwargs)
                    await db.kiosk_stripe_payments.update_one(
                        {"payment_intent_id": provider_id}, {"$set": {"amount_eur_cents": 2001}},
                    )
                    return verified

                with patch.context() as race_patch:
                    race_patch.setattr(deposit_checkout, "_verify_provider", changed_after_verification)
                    with pytest.raises(HTTPException):
                        await book_from_provider()
                assert await db.deposits.count_documents({"tenant_id": tenant_id}) == 0
                await db.kiosk_stripe_payments.update_one(
                    {"payment_intent_id": provider_id}, {"$set": {"amount_eur_cents": 2000}},
                )
                result = await book_from_provider()
                assert result["tenant_id"] == tenant_id and result["amount"] == 125.25
                assert (await db.kiosk_stripe_payments.find_one({"payment_intent_id": provider_id}))["consumed"]
                assert await book_from_provider() == result
                assert retrieve.call_count == 3
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("method", ["creditcard", "ideal", "mope", "uni5pay_qr", "uni5pay_link"])
def test_booking_rejects_multiple_provider_records_before_and_after_verification(monkeypatch, method):
    url = os.environ.get("TEST_MONGO_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        from routes import _deps

        monkeypatch.setattr(_deps, "get_current_user", lambda: None)
        monkeypatch.setattr(_deps, "get_kiosk_session", lambda: None)
        monkeypatch.setattr(_deps, "get_tenant_session", lambda: None)
        monkeypatch.setattr(_deps, "require_role", lambda role: lambda: None)
        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_deposit_duplicate_{uuid.uuid4().hex}"
        db = client[name]
        checkout = {"id": "checkout", "status": "pending", "method": method, "provider_id": "provider",
                    "currency": "SRD", "amount_cents": 10000, "apartment_id": None}
        common = {"company_id": "company", "tenant_id": "tenant", "deposit_checkout_id": "checkout",
                  "currency": "SRD", "status": "paid"}
        if method in {"creditcard", "ideal"}:
            collection = db.kiosk_stripe_payments
            provider_key = "payment_intent_id"
            tx = {**common, provider_key: "provider", "method": "card" if method == "creditcard" else "ideal",
                  "amount": 100, "amount_eur_cents": 2000, "mode": "test", "consumed": False}
        elif method == "mope":
            collection = db.kiosk_mope_payments
            provider_key = "payment_request_id"
            tx = {**common, provider_key: "provider", "amount_cents": 10000, "booked_amount_cents": 0}
        else:
            collection = db.kiosk_uni5pay_payments
            provider_key = "id"
            tx = {**common, provider_key: "provider", "method": method.removeprefix("uni5pay_"),
                  "provider_method": "link", "amount_cents": 10000, "booked_amount_cents": 0,
                  "original_amount": 100, "mode": "test", "payment_link_id": "link"}
        try:
            await collection.create_index(
                [("company_id", 1), ("tenant_id", 1), ("deposit_checkout_id", 1)],
                unique=True,
                partialFilterExpression={"deposit_checkout_id": {"$type": "string"}},
                name=f"one_kiosk_{collection.name}_record_per_deposit_checkout",
            )
            if method in {"creditcard", "ideal"}:
                await collection.create_index(
                    "payment_intent_id", unique=True, sparse=True,
                    name="unique_kiosk_stripe_payment_intent",
                )
            elif method == "mope":
                await collection.create_index(
                    "payment_request_id", unique=True,
                    name="unique_kiosk_mope_payment_request",
                )
            else:
                await collection.create_index("id", unique=True, name="unique_kiosk_uni5pay_record")
            await db.tenants.insert_one({"id": "tenant", "company_id": "company", "deposit_required": True,
                                         "deposit_status": "pending", "deposit_checkout": checkout})
            original = (await collection.insert_one(tx.copy())).inserted_id
            foreign = (await collection.insert_one({**tx, "company_id": "other", provider_key: "foreign-provider"})).inserted_id
            other_tenant = (await collection.insert_one({**tx, "tenant_id": "other", provider_key: "other-tenant-provider"})).inserted_id
            for other_reference in ("provider", "other-provider"):
                with pytest.raises(DuplicateKeyError):
                    await collection.insert_one({**tx, provider_key: other_reference})
            indexes = await collection.index_information()
            assert any(
                info.get("unique") and "deposit_checkout_id" in str(info["key"])
                for info in indexes.values()
            )
            assert await db.deposits.count_documents({}) == 0
            assert (await db.tenants.find_one({"id": "tenant"}))["deposit_status"] == "pending"
            assert await collection.find_one({"_id": original}) == {**tx, "_id": original}
            assert await collection.find_one({"_id": foreign}) == {
                **tx, "_id": foreign, "company_id": "other", provider_key: "foreign-provider",
            }
            assert await collection.find_one({"_id": other_tenant}) == {
                **tx, "_id": other_tenant, "tenant_id": "other", provider_key: "other-tenant-provider",
            }
            result = await deposit_checkout._book_verified(
                db, client, company_id="company", tenant_id="tenant", checkout_id="checkout",
                verified=tx, created_at="2026-01-01T00:00:00Z", year=2026,
            )
            assert result["id"] == "checkout"
            assert await collection.find_one({"_id": foreign}) == {
                **tx, "_id": foreign, "company_id": "other", provider_key: "foreign-provider",
            }
            assert await collection.find_one({"_id": other_tenant}) == {
                **tx, "_id": other_tenant, "tenant_id": "other", provider_key: "other-tenant-provider",
            }
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_duplicate_deposit_provider_diagnosis_is_read_only(monkeypatch):
    url = os.environ.get("TEST_MONGO_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        os.environ.setdefault("MONGO_URL", url)
        os.environ.setdefault("DB_NAME", "test_unused_deposit_diagnosis")
        os.environ.setdefault("JWT_SECRET", "test-only-deposit-diagnosis-secret")
        import server

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_deposit_diagnosis_{uuid.uuid4().hex}"
        db = client[name]
        before = None
        try:
            await db.kiosk_mope_payments.insert_many([
                {"company_id": "company", "tenant_id": "tenant", "deposit_checkout_id": "checkout",
                 "payment_request_id": "provider-1"},
                {"company_id": "company", "tenant_id": "tenant", "deposit_checkout_id": "checkout",
                 "payment_request_id": "provider-2"},
            ])
            before = await db.kiosk_mope_payments.find({}).sort("_id", 1).to_list(None)
            with pytest.raises(RuntimeError, match="kiosk_mope_payments.*geen records verwijderd"):
                await server._diagnose_duplicate_deposit_provider_records(db)
            assert await db.kiosk_mope_payments.find({}).sort("_id", 1).to_list(None) == before
            await db.kiosk_mope_payments.delete_many({})
            await db.kiosk_mope_payments.insert_one({
                "company_id": "company", "tenant_id": "tenant", "deposit_checkout_id": "checkout",
                "payment_request_id": "provider-1",
            })
            await server._diagnose_duplicate_deposit_provider_records(db)
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("amount", ["0", "-1", "1.001", "NaN", "Infinity"])
def test_online_deposit_rejects_invalid_amount(amount):
    with pytest.raises(HTTPException):
        deposit_checkout._amount_cents(amount)
