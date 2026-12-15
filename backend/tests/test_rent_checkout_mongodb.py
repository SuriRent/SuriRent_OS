import asyncio
import copy
import os
import re
import uuid
from datetime import timedelta
from typing import List, Optional
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException, Response
from motor.motor_asyncio import AsyncIOMotorClient

from models import PaymentIn
from test_rent_checkout import server_function
from routes import _deps, rent_checkout as checkout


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
