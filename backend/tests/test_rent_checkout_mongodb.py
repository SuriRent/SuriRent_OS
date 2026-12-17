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


@pytest.mark.parametrize("case", [
    "scoped-start", "fresh-retry", "private-pending", "currency", "owner-revoked",
    "source-revoked", "source-expired", "source-paid", "revoke-during-start", "parallel-start",
    "late-original-receipt", "late-retry-receipt", "receipt-after-retransfer", "review-settled",
    "stale-start", "stale-history", "missing-target", "cycle-target", "different-tenant",
    "provider-error", "creation-error", "tracking-error", "null-revocation", "duplicate-receipt-review",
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
                    monkeypatch.setattr(checkout, "_sync_superseded", AsyncMock(side_effect=lambda link: link))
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
                receipt = await checkout._legacy_summary(
                    await db.rent_checkouts.find_one({"id": "old"}, {"_id": 0}),
                    await checkout._legacy_target(await db.rent_checkouts.find_one({"id": "old"}, {"_id": 0}), force=True),
                )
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
            with pytest.raises(HTTPException) as missing_ack:
                await checkout.start_payment(token, checkout.StartIn(method="uni5pay_link"), Response())
            assert missing_ack.value.status_code == 409
            assert (await db.rent_checkouts.find_one({"id": "old"}))["status"] == old["status"]
            body = checkout.StartIn(method="uni5pay_link", acknowledge_previous_payment=True)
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
                assert sum(payment.get("duplicate_receipt_amount", 0) for payment in payments) == 200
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
                                  "same-balance-new-first", "same-balance-concurrent"])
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
            cash_amount = 0 if order.startswith("same-balance-") else (100 if order == "full-cash" else 40)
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
                assert link["provider_id"] == "new-provider" and link["amount_cents"] == (100 - cash_amount) * 100
                statuses["old-provider"] = "paid"
                statuses["new-provider"] = "paid"
                if order in {"old-first", "same-balance-old-first"}:
                    await checkout._sync_superseded(link)
                    await checkout._sync(await db.rent_checkouts.find_one({"id": "link"}, {"_id": 0}), force=True)
                elif order in {"new-first", "legacy-new-first", "same-balance-new-first"}:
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
