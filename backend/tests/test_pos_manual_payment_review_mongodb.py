import asyncio
import os
import re
import uuid

import pytest
from motor.motor_asyncio import AsyncIOMotorClient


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
