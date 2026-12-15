import asyncio
import json
import os
import re
import uuid
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from motor.motor_asyncio import AsyncIOMotorClient


def test_recorded_corrections_do_not_duplicate_events_for_active_payments():
    import payment_audit

    class Cursor:
        def __init__(self, rows):
            self.rows = rows

        def sort(self, *_):
            return self

        async def to_list(self, limit):
            return self.rows[:limit]

    class Collection:
        def __init__(self, rows):
            self.rows = rows

        def find(self, *_):
            return Cursor(self.rows)

    original_event = {
        "action": "payment_created", "at": "2026-12-14T08:00:00Z",
        "before": None, "after": {"status": "approved"},
    }
    db = type("Database", (), {
        "payment_audit": Collection([{
            "id": "correction-a", "company_id": "company-a", "payment_id": "payment-a",
            "action": "reassign", "state": "completed", "at": "2026-12-14T09:00:00Z",
            "before": {"payment_audit": [original_event]},
        }]),
        "payments": Collection([{
            "id": "payment-a", "company_id": "company-a", "payment_audit": [original_event],
        }]),
    })()

    events = asyncio.run(payment_audit.recorded_corrections(db, "company-a"))

    assert [event["action"] for event in events] == ["payment_reassigned"]


def test_payment_deletion_audit_and_interrupted_completion(monkeypatch):
    url = os.environ.get("TEST_MONGO_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to a local test database")

    async def scenario():
        import server

        client = AsyncIOMotorClient(url, serverSelectionTimeoutMS=3000)
        name = f"surirent_payment_audit_test_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "_kiosk_overview_invalidate", AsyncMock())
        monkeypatch.setattr(server, "_enrich_payment", AsyncMock(side_effect=lambda payment: payment))
        user = {"active_company_id": "company-a", "id": "admin-a", "name": "Beheerder"}
        try:
            await client.admin.command("ping")
            await db.tenants.insert_one({
                "id": "tenant-a", "company_id": "company-a", "name": "Testhuurder",
                "apartment_id": "apartment-a",
            })
            monkeypatch.setattr(server, "_next_receipt_number", AsyncMock(return_value="A005"))
            monkeypatch.setattr(server, "_reconcile_power_after_payment", AsyncMock())
            created = await server._create_payment_doc(
                server.PaymentIn(tenant_id="tenant-a", amount=45, category="overig"),
                company_id="company-a", approved_by="Beheerder", approved_by_user_id="admin-a",
                status="pending_approval",
            )
            assert created["payment_audit"][0]["action"] == "payment_created"
            assert created["payment_audit"][0]["by"] == "admin-a"
            original_create_task = server.asyncio.create_task
            server.asyncio.create_task = lambda coroutine: (coroutine.close(), None)[1]
            try:
                await server._approve_payment_core(
                    {"id": created["id"], "company_id": "company-a"}, None, "admin-a", "Beheerder",
                )
            finally:
                server.asyncio.create_task = original_create_task
            approved = await db.payments.find_one({"id": created["id"], "company_id": "company-a"})
            assert [event["action"] for event in approved["payment_audit"]] == [
                "payment_created", "payment_approved",
            ]
            assert approved["payment_audit"][1]["before"]["status"] == "pending_approval"
            assert approved["payment_audit"][1]["after"]["status"] == "approved"

            payments = [
                {"id": payment_id, "company_id": "company-a", "tenant_id": "tenant-a",
                 "status": "approved", "amount": amount, "currency": "SRD",
                 "method": "contant", "receipt_number": receipt}
                for payment_id, amount, receipt in (
                    ("payment-a", 1200, "A001"), ("payment-b", 700, "A002")
                )
            ]
            payments[0] = server.payment_audit.record_creation(payments[0], "collector-a", "Kasmedewerker")
            await db.payments.insert_many(payments)
            result = await server.delete_payment("payment-a", False, user)
            assert result["ok"] is True
            assert await db.payments.find_one({"id": "payment-a"}) is None
            history = await server.cash_change_history(user)
            assert {event["action"] for event in history["items"]} == {
                "payment_created", "payment_approved", "payment_deleted",
            }
            event = next(item for item in history["items"] if item["action"] == "payment_deleted")
            assert event["before"]["amount"] == 1200
            assert event["before"]["receipt_number"] == "A001"
            assert event["by"] == "admin-a"
            assert (await server.cash_change_history({"active_company_id": "company-b"}))["items"] == []

            rejected_payment = server.payment_audit.record_creation({
                "id": "payment-rejected", "company_id": "company-a", "tenant_id": "tenant-a",
                "status": "pending_approval", "amount": 90, "currency": "SRD",
                "method": "bank", "receipt_number": "A004",
            }, "collector-a", "Kasmedewerker")
            await db.payments.insert_one(rejected_payment)
            await server._reject_payment_core(
                {"id": "payment-rejected", "company_id": "company-a"}, "Bewijs ontbreekt",
                "admin-a", "Beheerder",
            )
            rejected_events = [event for event in (await server.cash_change_history(user))["items"]
                               if event["entry_id"] == "payment-rejected"]
            rejected = next(event for event in rejected_events if event["action"] == "payment_rejected")
            assert rejected["before"]["status"] == "pending_approval"
            assert rejected["after"]["status"] == "rejected"
            assert rejected["details"]["reason"] == "Bewijs ontbreekt"

            await db.invoices.insert_many([
                {"id": "invoice-a", "company_id": "company-a", "tenant_id": "tenant-a",
                 "invoice_number": "F001", "amount": 1000, "paid_amount": 200, "status": "partial"},
                {"id": "invoice-b", "company_id": "company-a", "tenant_id": "tenant-a",
                 "invoice_number": "F002", "amount": 1000, "paid_amount": 0, "status": "open"},
            ])
            await db.payments.insert_one({
                "id": "payment-c", "company_id": "company-a", "tenant_id": "tenant-a",
                "status": "approved", "amount": 200, "currency": "SRD", "invoice_id": "invoice-a",
                "invoice_number": "F001", "method": "contant", "receipt_number": "A003",
            })
            await server.reassign_payment_invoice("payment-c", {"invoice_id": "invoice-b"}, user)
            moved = next(item for item in (await server.cash_change_history(user))["items"]
                         if item["entry_id"] == "payment-c")
            assert moved["action"] == "payment_reassigned"
            assert moved["before"]["invoice_number"] == "F001"
            assert moved["after"]["invoice_number"] == "F002"

            await db.companies.insert_many([
                {"id": "company-a", "name": "Source"},
                {"id": "company-b", "name": "Restore"},
            ])
            admin = {**user, "role": "superadmin"}
            backup = json.loads((await server.export_company_backup(admin)).body)
            assert len(backup["collections"]["payment_audit"]) == 2
            await server.restore_company_backup(
                server.BackupRestoreRequest(backup=backup, target_company_id="company-b"), admin,
            )
            restored = await server.cash_change_history({"active_company_id": "company-b"})
            assert {item["action"] for item in restored["items"]} == {
                "payment_created", "payment_approved", "payment_rejected",
                "payment_deleted", "payment_reassigned",
            }

            monkeypatch.setattr(server.payment_audit, "complete_correction",
                                AsyncMock(side_effect=RuntimeError("completion failed")))
            with pytest.raises(HTTPException, match="gedeeltelijk uitgevoerd"):
                await server.delete_payment("payment-b", False, user)
            assert await db.payments.find_one({"id": "payment-b", "company_id": "company-a"}) is None
            history = await server.cash_change_history(user)
            pending = next(item for item in history["items"] if item["entry_id"] == "payment-b")
            assert pending["action"] == "payment_deletion_review"
            assert pending["before"]["amount"] == 700
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_payment_corrections_are_scoped_when_companies_share_ids(monkeypatch):
    url = os.environ.get("TEST_MONGO_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to a local test database")

    async def scenario():
        import server

        client = AsyncIOMotorClient(url, serverSelectionTimeoutMS=3000)
        name = f"surirent_payment_audit_test_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "_kiosk_overview_invalidate", AsyncMock())
        monkeypatch.setattr(server, "_enrich_payment", AsyncMock(side_effect=lambda payment: payment))
        user = {"active_company_id": "company-a", "id": "admin-a"}
        try:
            await client.admin.command("ping")
            for company in ("company-b", "company-a"):
                await db.invoices.insert_many([
                    {"id": invoice, "company_id": company, "tenant_id": "tenant",
                     "amount": 100, "paid_amount": paid, "status": "partial" if paid else "open"}
                    for invoice, paid in (("old", 30), ("new", 0), ("delete-invoice", 20))
                ])
                await db.payments.insert_many([
                    {"id": "move", "company_id": company, "tenant_id": "tenant",
                     "status": "approved", "amount": 30, "invoice_id": "old"},
                    {"id": "delete", "company_id": company, "tenant_id": "tenant",
                     "status": "approved", "amount": 20, "invoice_id": "delete-invoice",
                     "plan_items": [{"plan_id": "plan", "sequence": 1}]},
                ])
                await db.payment_plans.insert_one({
                    "id": "plan", "company_id": company, "paid_installments": 1, "status": "completed",
                })
                await db.payment_plan_installments.insert_one({
                    "id": f"installment-{company}", "company_id": company, "plan_id": "plan",
                    "sequence": 1, "status": "paid", "payment_id": "delete",
                })
            await server.reassign_payment_invoice("move", {"invoice_id": "new"}, user)
            await server.delete_payment("delete", False, user)
            other_invoices = await db.invoices.find({"company_id": "company-b"}, {"_id": 0}).to_list(None)
            assert {row["id"]: row["paid_amount"] for row in other_invoices} == {
                "old": 30, "new": 0, "delete-invoice": 20,
            }
            other = await db.payments.find({"company_id": "company-b"}, {"_id": 0}).to_list(None)
            assert {row["id"]: row["invoice_id"] for row in other} == {"move": "old", "delete": "delete-invoice"}
            assert (await db.payment_plans.find_one({"id": "plan", "company_id": "company-b"}))["paid_installments"] == 1
            assert (await db.payment_plan_installments.find_one({"company_id": "company-b"}))["status"] == "paid"
            assert (await db.payment_plans.find_one({"id": "plan", "company_id": "company-a"}))["paid_installments"] == 0
            assert (await db.payment_plan_installments.find_one({"company_id": "company-a"}))["status"] == "pending"

            await db.payments.insert_one({
                "id": "legacy", "company_id": "company-a", "tenant_id": "tenant",
                "status": "approved", "amount": 10, "plan_items": [{"plan_id": "legacy-plan", "sequence": 1}],
            })
            await db.payment_plans.insert_one({"id": "legacy-plan", "company_id": "company-a"})
            await db.payment_plan_installments.insert_one({
                "id": "legacy-installment", "plan_id": "legacy-plan", "sequence": 1, "payment_id": "legacy",
            })
            with pytest.raises(HTTPException, match="regelingtermijn ontbreekt"):
                await server.delete_payment("legacy", False, user)
            assert await db.payments.find_one({"id": "legacy", "company_id": "company-a"})
            assert await db.payment_audit.count_documents({"payment_id": "legacy"}) == 0
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())
