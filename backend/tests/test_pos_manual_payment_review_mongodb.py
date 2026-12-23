import asyncio
import os
import re
import uuid

import pytest
from motor.motor_asyncio import AsyncIOMotorClient
from unittest.mock import AsyncMock


def test_terminal_success_creates_one_pending_pin_review_without_booking(monkeypatch):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        import server
        import pos_payment_dispatch as dispatch

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_pos_manual_review_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        company_id, connector_id = "company", str(uuid.uuid4())
        tenant_id, invoice_id, transaction_id = "tenant", "invoice-1", "txn-1"
        reservation = f"pos-coordinated:{uuid.uuid4().hex}"
        operation = {
            "_id": dispatch._key(company_id, "invoice", invoice_id),
            "company_id": company_id, "connector_id": connector_id, "mode": "live",
            "obligation_kind": "invoice", "obligation_id": invoice_id, "tenant_id": tenant_id,
            "transaction_id": transaction_id, "amount_cents": 10000, "currency": "SRD",
            "state": "review", "terminal_report": "unverified_terminal_success",
            "invoice_reservation": reservation, "guard_generation": "a" * 32,
        }
        try:
            await db.tenants.insert_one({"id": tenant_id, "company_id": company_id, "apartment_id": "apt-1"})
            await db.invoices.insert_one({
                "id": invoice_id, "company_id": company_id, "tenant_id": tenant_id,
                "status": "open", "amount": 100, "paid_amount": 0, "currency": "SRD",
                "rent_checkout_reservation": reservation,
            })
            await db.pos_terminal_operations.insert_one(operation)

            payment_id = await server._record_pos_terminal_review_payment(
                company_id=company_id, connector_id=connector_id, invoice_id=invoice_id,
                transaction_id=transaction_id,
            )
            repeated_id = await server._record_pos_terminal_review_payment(
                company_id=company_id, connector_id=connector_id, invoice_id=invoice_id,
                transaction_id=transaction_id,
            )

            payment = await db.payments.find_one({"id": payment_id}, {"_id": 0})
            invoice = await db.invoices.find_one({"id": invoice_id}, {"_id": 0})
            linked_operation = await db.pos_terminal_operations.find_one({"_id": operation["_id"]}, {"_id": 0})
            assert payment_id == repeated_id
            assert await db.payments.count_documents({"pos_terminal_operation_id": transaction_id}) == 1
            assert payment["status"] == "pending_approval"
            assert payment["method"] == "pin" and payment["invoice_ids"] == [invoice_id]
            assert payment["amount"] == 100 and payment["currency"] == "SRD"
            assert "niet onafhankelijk geverifieerd" in payment["note"]
            assert "allocations" not in payment
            assert "rent_checkout_reservation" not in invoice
            assert invoice["paid_amount"] == 0 and invoice["status"] == "open"
            assert linked_operation["manual_review_payment_id"] == payment_id
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("items,plain_cents,invoice_ids", [
    ([{"kind": "invoice", "invoice_id": "invoice-a", "amount": 20}], 1900, ["invoice-a"]),
    ([{"kind": "charge", "category": "boete", "amount": 20}], 1900, []),
    ([{"kind": "charge", "category": "huur", "amount": 20}], 2000, []),
])
def test_manual_pin_plain_items_requires_exact_split(items, plain_cents, invoice_ids):
    from fastapi import HTTPException
    import server

    with pytest.raises(HTTPException):
        server._manual_pin_batch_plain_items(items, plain_cents, invoice_ids)


def test_direct_paid_receipt_without_invoice_selection_stays_visible(monkeypatch):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        import direct_rent_attempts
        import server
        from fastapi import Response
        from routes import company_uni5pay

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"pos_direct_no_selection_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "company_id_of", lambda user: user.get("company_id"))
        provider = AsyncMock(return_value={
            "status": "paid", "currency": "SRD", "amount_cents": 10000, "method": "link",
        })
        monkeypatch.setattr(company_uni5pay, "_get_payment", provider)
        try:
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant",
                "status": "open", "amount": 100, "paid_amount": 1, "currency": "SRD",
            })
            attempt = {
                "_id": "direct", "id": "direct", "company_id": "company", "tenant_id": "tenant",
                "state": "created", "provider": "uni5pay", "transaction_id": "online",
                "method": "uni5pay_link", "amount_cents": 10000, "currency": "SRD",
                "booking_intent": {"category": "huur", "plain_amount_cents": 10000, "invoice_ids": []},
            }
            await db.direct_rent_provider_attempts.insert_one(attempt)
            for _ in range(2):
                current = await db.direct_rent_provider_attempts.find_one({"_id": "direct"})
                await direct_rent_attempts.check_created(db, current)
            stored = await db.direct_rent_provider_attempts.find_one({"_id": "direct"})
            review = await server.payment_review_needed(Response(), {"company_id": "company", "role": "admin"})
            assert provider.await_count == 2
            assert stored["state"] == "paid_unbooked"
            assert stored["provider_status"] == "paid"
            assert any(item["kind"] == "online-betaalpoging" and item["id"] == "direct"
                       for item in review["items"])
            assert await db.payments.count_documents({}) == 0
            assert (await db.invoices.find_one({"id": "invoice"}))["paid_amount"] == 1
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("online_first", [True, False])
def test_pos_approval_and_late_direct_receipt_stay_separate(monkeypatch, online_first):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        import direct_rent_attempts
        import pos_obligation_guard
        import pos_payment_dispatch as dispatch
        import server
        from routes import _deps

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"pos_manual_online_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(_deps, "db", db)
        monkeypatch.setattr(_deps, "book_rent_checkout", server._book_rent_checkout)
        monkeypatch.setattr(_deps, "enrich_rent_invoices", AsyncMock(
            side_effect=lambda rows: [{**row, "remaining_amount": row["amount"] - row["paid_amount"]} for row in rows],
        ))
        monkeypatch.setattr(server, "_next_receipt_number", AsyncMock(side_effect=["B001", "B002"]))
        monkeypatch.setattr(server, "_reconcile_power_after_payment", AsyncMock())
        monkeypatch.setattr(server, "_notify_tenant_payment", AsyncMock())
        monkeypatch.setattr(server, "_sync_plan_installments_with_invoice", AsyncMock())
        monkeypatch.setattr(server, "_enrich_payment", AsyncMock(side_effect=lambda payment: payment))
        reservation = f"pos-coordinated:{uuid.uuid4().hex}"
        try:
            await db.tenants.insert_one({
                "id": "tenant", "company_id": "company", "online_rent_claim_id": "online-rent:old",
                "online_rent_claim_state": "review",
            })
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant",
                "status": "open", "amount": 100, "paid_amount": 0, "currency": "SRD",
                "rent_checkout_reservation": reservation,
            })
            generation = await pos_obligation_guard.ensure_guard(db, company_id="company", obligation_id="invoice")
            await db.pos_terminal_operations.insert_one({
                "_id": dispatch._key("company", "invoice", "invoice"),
                "company_id": "company", "tenant_id": "tenant", "connector_id": "connector", "mode": "live",
                "obligation_kind": "invoice", "obligation_id": "invoice", "transaction_id": "terminal-txn",
                "amount_cents": 100, "invoice_balance_cents": 10000, "currency": "SRD",
                "state": "review", "terminal_report": "unverified_terminal_success",
                "invoice_reservation": reservation, "guard_generation": generation, "allow_online_review": True,
            })
            pin_id = await server._record_pos_terminal_review_payment(
                company_id="company", connector_id="connector", invoice_id="invoice", transaction_id="terminal-txn",
            )
            attempt = {
                "_id": "direct", "company_id": "company", "tenant_id": "tenant", "state": "paid_unbooked",
                "provider": "uni5pay", "transaction_id": "online", "method": "uni5pay_link",
                "amount_cents": 10000, "currency": "SRD",
                "booking_intent": {"category": "huur", "plain_amount_cents": 10000,
                                   "invoice_ids": ["invoice"], "plan_items": []},
            }
            await db.direct_rent_provider_attempts.insert_one(attempt)
            await db.kiosk_uni5pay_payments.insert_one({
                "id": "online", "company_id": "company", "tenant_id": "tenant", "status": "paid",
                "currency": "SRD", "method": "link", "amount_cents": 10000, "booked_amount_cents": 0,
                "direct_rent_attempt_id": "direct",
            })

            async def process_online():
                await direct_rent_attempts.auto_book_invoice_attempt(db, attempt, "uni5pay_transaction_id")

            if online_first:
                await process_online()
            approved = await server._approve_payment_core(
                {"id": pin_id, "company_id": "company"}, "data:image/png;base64,dGVzdA==", "admin", "Beheerder",
            )
            if not online_first:
                await process_online()
            online = await db.payments.find_one({"rent_checkout_id": "direct"})
            pin = await db.payments.find_one({"id": pin_id})
            invoice = await db.invoices.find_one({"id": "invoice"})
            attempt_stored = await db.direct_rent_provider_attempts.find_one({"_id": "direct"})
            assert approved["status"] == pin["status"] == "approved"
            assert pin["allocations"][0]["amount"] == 1
            assert invoice["paid_amount"] == 1
            assert online["status"] == "allocation_review"
            assert not online.get("allocations")
            assert attempt_stored["state"] == "review"
            assert (await db.online_rent_review_history.find_one({"_id.claim_id": "online-rent:old"})) is not None
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())
