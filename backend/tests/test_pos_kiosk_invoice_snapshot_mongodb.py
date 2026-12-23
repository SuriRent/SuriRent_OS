import asyncio
import os
import re
import uuid
from unittest.mock import AsyncMock

import pytest
from httpx import ASGITransport, AsyncClient
from motor.motor_asyncio import AsyncIOMotorClient
from fastapi import Response


def test_trial_online_review_requires_scoped_opt_in_and_explicit_confirmation(monkeypatch):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        import server
        import pos_connector_registry as registry
        from routes import _deps

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"pos_kiosk_online_review_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "company_id_of", lambda user: user.get("company_id"))
        monkeypatch.setattr(_deps, "db", db)
        monkeypatch.setattr(_deps, "enrich_rent_invoices", AsyncMock(
            side_effect=lambda rows: [{**row, "remaining_amount": row["amount"] - row["paid_amount"]} for row in rows],
        ))
        monkeypatch.setattr(server, "_next_receipt_number", AsyncMock(return_value="B001"))
        monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "1")
        monkeypatch.setenv("POS_LIVE_CONNECTOR_COMPANY_ID", "company")
        monkeypatch.setenv("ENABLE_POS_LIVE_SINGLE_TRIAL", "1")
        monkeypatch.setenv("POS_LIVE_SINGLE_TRIAL_COMPANY_ID", "company")
        monkeypatch.setenv("POS_LIVE_SINGLE_TRIAL_INVOICE_ID", "invoice")
        monkeypatch.delenv("ENABLE_POS_LIVE_TRIAL_ONLINE_REVIEW", raising=False)
        for flag in ("ENABLE_POS_LIVE_KIOSK_AUTHORIZATION", "ENABLE_POS_LIVE_OPERATION_QUEUE",
                     "ENABLE_POS_LIVE_OPERATION_DISPATCH", "ENABLE_POS_LIVE_UNVERIFIED_REPORT"):
            monkeypatch.setenv(flag, "1")
        monkeypatch.setattr(server, "_company_billing_access", lambda _: asyncio.sleep(
            0, result={"access_restricted": False},
        ))
        try:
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
            connector = await registry.create(db, company_id="company", name="Kassa", created_by="admin")
            connector_id = connector["id"]
            enrolled = await registry.enroll(
                db, company_id="company", connector_id=connector_id, enrollment_token=connector["enrollment_token"],
            )
            monkeypatch.setenv("POS_LIVE_SINGLE_TRIAL_CONNECTOR_ID", connector_id)
            path = f"/api/kiosk/pos-live-connectors/{connector_id}"
            token = server.create_token({"sub": "kiosk", "type": "kiosk", "company_id": "company"}, 60)
            headers = {"Authorization": f"Bearer {token}", "Origin": "https://test"}
            body = {
                "tenant_id": "tenant", "invoice_id": "invoice", "confirmation": "authorize_terminal_payment",
                "authorization_id": str(uuid.uuid4()), "expected_amount_cents": 100,
                "expected_balance_cents": 10000, "expected_currency": "SRD",
            }
            async with AsyncClient(transport=ASGITransport(app=server.app), base_url="https://test") as api:
                denied = await api.post(f"{path}/invoice-authorization",
                                        json={**body, "acknowledge_online_review": True}, headers=headers)
                assert denied.status_code == 403
                monkeypatch.setenv("ENABLE_POS_LIVE_TRIAL_ONLINE_REVIEW", "1")
                invalid = await api.post(f"{path}/invoice-authorization",
                                         json={**body, "acknowledge_online_review": "true"}, headers=headers)
                assert invalid.status_code == 422
                wrong_scope = await api.post(f"{path}/invoice-authorization", json={
                    **body, "invoice_id": "other", "acknowledge_online_review": True,
                }, headers=headers)
                assert wrong_scope.status_code == 403
                snapshot = await api.post(f"{path}/invoice-snapshot",
                                          json={"tenant_id": "tenant", "invoice_id": "invoice"}, headers=headers)
                assert snapshot.status_code == 200
                assert snapshot.json()["online_review_authorization_available"] is True
                assert snapshot.json()["online_review_claim_allowed"] is True
                assert snapshot.json()["warnings"]["rent_claim"] is True
                assert snapshot.json()["warnings"]["provider_history"] is True
                denied = await api.post(f"{path}/invoice-authorization", json=body, headers=headers)
                assert denied.status_code == 409
                accepted = await api.post(f"{path}/invoice-authorization",
                                          json={**body, "acknowledge_online_review": True}, headers=headers)
                assert accepted.status_code == 200
                transaction_id = accepted.json()["transaction_id"]
                operation = await db.pos_terminal_operations.find_one({"transaction_id": transaction_id})
                assert operation["allow_online_review"] is True
                assert (await db.tenants.find_one({"id": "tenant"}))["online_rent_claim_id"] == "online-rent:old"
                device_path = f"/api/pos-live-connectors/{connector_id}/operations/dispatch"
                device_headers = {"Authorization": f"Bearer {enrolled['device_token']}"}
                issue = {"obligation_kind": "invoice", "obligation_id": "invoice",
                         "transaction_id": transaction_id, "expected_amount_cents": 100,
                         "expected_currency": "SRD"}
                monkeypatch.setenv("ENABLE_POS_LIVE_TRIAL_ONLINE_REVIEW", "0")
                assert (await api.post(device_path, json=issue, headers=device_headers)).status_code == 409
                monkeypatch.setenv("ENABLE_POS_LIVE_TRIAL_ONLINE_REVIEW", "1")
                assert (await api.post(device_path, json=issue, headers=device_headers)).status_code == 200
                assert await db.payments.count_documents({}) == 0
                assert (await db.invoices.find_one({"id": "invoice"}))["paid_amount"] == 0
                review = await server.payment_review_needed(Response(), {"company_id": "company", "role": "admin"})
                pos_review = next(item for item in review["items"] if item["kind"] == "pos-opdracht")
                assert "dubbele betaling is mogelijk" in pos_review["reason"]
                online_payment = await server._book_rent_checkout({
                    "id": "online-confirmed", "company_id": "company", "tenant_id": "tenant",
                    "provider_id": "uni5pay-transaction", "method": "uni5pay_link",
                    "amount_cents": 10000, "currency": "SRD", "invoice_ids": ["invoice"],
                })
                assert online_payment["status"] == "allocation_review"
                assert online_payment["allocation_review_reason"] == "rent_invoice_reserved_by_other_payment"
                assert not online_payment.get("allocations")
                assert (await db.invoices.find_one({"id": "invoice"}))["paid_amount"] == 0
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_direct_paid_receipt_remains_in_review_after_pos_releases_invoice(monkeypatch):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        import direct_rent_attempts
        import server
        from routes import _deps

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"pos_late_direct_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(_deps, "db", db)
        monkeypatch.setattr(_deps, "book_rent_checkout", server._book_rent_checkout)
        monkeypatch.setattr(_deps, "enrich_rent_invoices", AsyncMock(
            side_effect=lambda rows: [{**row, "remaining_amount": row["amount"] - row["paid_amount"]} for row in rows],
        ))
        monkeypatch.setattr(server, "_next_receipt_number", AsyncMock(return_value="B002"))
        try:
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant",
                "status": "open", "amount": 100, "paid_amount": 0, "currency": "SRD",
            })
            await db.pos_terminal_operations.insert_one({
                "company_id": "company", "tenant_id": "tenant", "obligation_kind": "invoice",
                "obligation_id": "invoice", "state": "review",
            })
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
            await direct_rent_attempts.auto_book_invoice_attempt(db, attempt, "uni5pay_transaction_id")
            stored = await db.direct_rent_provider_attempts.find_one({"_id": "direct"})
            payment = await db.payments.find_one({"rent_checkout_id": "direct"})
            invoice = await db.invoices.find_one({"id": "invoice"})
            assert stored["state"] == "review"
            assert stored["review_reason"] == "payment_requires_allocation_review"
            assert payment["status"] == "allocation_review"
            assert payment["allocation_review_reason"] == "pos_payment_requires_review"
            assert not payment.get("allocations")
            assert invoice["paid_amount"] == 0
            assert "rent_checkout_reservation" not in invoice
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_kiosk_invoice_snapshot_is_scoped_read_only_and_cannot_authorize_payment(monkeypatch):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        import server
        import pos_connector_registry as registry

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"pos_kiosk_snapshot_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "1")
        monkeypatch.setenv("POS_LIVE_CONNECTOR_COMPANY_ID", "company")
        monkeypatch.delenv("ENABLE_POS_LIVE_KIOSK_RESERVATION", raising=False)
        monkeypatch.delenv("ENABLE_POS_LIVE_SINGLE_TRIAL", raising=False)
        for flag in ("ENABLE_POS_LIVE_KIOSK_AUTHORIZATION", "ENABLE_POS_LIVE_OPERATION_QUEUE",
                     "ENABLE_POS_LIVE_OPERATION_DISPATCH", "ENABLE_POS_LIVE_UNVERIFIED_REPORT"):
            monkeypatch.delenv(flag, raising=False)

        async def billing_access(_company_id):
            return {"access_restricted": False}

        monkeypatch.setattr(server, "_company_billing_access", billing_access)
        try:
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            invoice = {"id": "invoice", "company_id": "company", "tenant_id": "tenant",
                       "status": "partial", "amount_due": 125.25, "paid_amount": 25.10, "currency": "SRD"}
            await db.invoices.insert_one(invoice.copy())
            created = await registry.create(db, company_id="company", name="Kassa", created_by="admin")
            connector_id = created["id"]
            await registry.enroll(db, company_id="company", connector_id=connector_id,
                                  enrollment_token=created["enrollment_token"])
            path = f"/api/kiosk/pos-live-connectors/{connector_id}/invoice-snapshot"
            body = {"tenant_id": "tenant", "invoice_id": "invoice"}
            token = server.create_token({"sub": "kiosk", "type": "kiosk", "company_id": "company"}, 60)
            other = server.create_token({"sub": "kiosk", "type": "kiosk", "company_id": "other"}, 60)
            headers = {"Authorization": f"Bearer {token}", "Origin": "https://test"}
            before_invoice = await db.invoices.find_one({"id": "invoice"})
            before_connector = await db.pos_live_connectors.find_one({"_id": connector_id})
            async with AsyncClient(transport=ASGITransport(app=server.app), base_url="https://test") as api:
                assert (await api.post(path, json=body)).status_code == 401
                assert (await api.post(path, json=body, headers={"Authorization": "Bearer invalid"})).status_code == 401
                assert (await api.post(path, json=body, headers={
                    "Authorization": f"Bearer {other}", "Origin": "https://test",
                })).status_code == 503
                monkeypatch.setenv("POS_LIVE_CONNECTOR_COMPANY_ID", "other")
                assert (await api.post(path, json=body, headers={
                    "Authorization": f"Bearer {other}", "Origin": "https://test",
                })).status_code == 404
                monkeypatch.setenv("POS_LIVE_CONNECTOR_COMPANY_ID", "company")
                assert (await api.post(path, json=body, headers={
                    **headers, "Origin": "https://other.invalid",
                })).status_code == 403
                assert (await api.post(path, json=body, headers={"Cookie": f"kiosk_token={token}"})).status_code == 403
                async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as insecure:
                    assert (await insecure.post(path, json=body, headers=headers)).status_code == 400
                monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "0")
                assert (await api.post(path, json=body, headers=headers)).status_code == 503
                monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "1")
                assert (await api.post(path, json={**body, "amount_cents": 1}, headers=headers)).status_code == 422
                assert (await api.post(path, json={**body, "tenant_id": "other"}, headers=headers)).status_code == 409
                result = await api.post(path, json=body, headers=headers)
                assert result.status_code == 200 and result.headers["cache-control"] == "no-store"
                assert result.json() == {
                    "invoice_id": "invoice", "connector_id": connector_id, "amount_cents": 10015,
                    "currency": "SRD", "state": "snapshot_only", "dispatch_allowed": False,
                    "reservation_available": False, "authorization_available": False,
                    "partial_authorization_available": False,
                    "trial_only": False,
                    "warnings": {
                        "invoice_reservation": False, "rent_claim": False, "online_checkout": False,
                        "unconfirmed_payment": False, "provider_history": False,
                        "pos_operation": False, "pos_preparation": False,
                    },
                }
                monkeypatch.setenv("ENABLE_POS_LIVE_KIOSK_RESERVATION", "1")
                assert (await api.post(path, json=body, headers=headers)).json()["reservation_available"] is True
                monkeypatch.delenv("ENABLE_POS_LIVE_KIOSK_RESERVATION")
                monkeypatch.setenv("ENABLE_POS_LIVE_KIOSK_AUTHORIZATION", "1")
                assert (await api.post(path, json=body, headers=headers)).json()["authorization_available"] is False
                monkeypatch.setenv("ENABLE_POS_LIVE_OPERATION_QUEUE", "1")
                assert (await api.post(path, json=body, headers=headers)).json()["authorization_available"] is False
                monkeypatch.setenv("ENABLE_POS_LIVE_OPERATION_DISPATCH", "1")
                assert (await api.post(path, json=body, headers=headers)).json()["authorization_available"] is False
                monkeypatch.setenv("ENABLE_POS_LIVE_UNVERIFIED_REPORT", "1")
                assert (await api.post(path, json=body, headers=headers)).json()["authorization_available"] is True
                foreign = []
                for collection, doc in (
                    (db.rent_checkouts, {"tenant_id": "tenant", "status": "pending"}),
                    (db.payments, {"tenant_id": "tenant", "status": "allocation_review"}),
                    (db.kiosk_uni5pay_payments, {"tenant_id": "tenant"}),
                    (db.pos_terminal_operations, {"tenant_id": "tenant", "obligation_id": "invoice"}),
                    (db.pos_invoice_preparations, {"tenant_id": "tenant", "invoice_id": "invoice"}),
                ):
                    foreign.append((collection, (await collection.insert_one({"company_id": "other", **doc})).inserted_id))
                assert not any((await api.post(path, json=body, headers=headers)).json()["warnings"].values())
                for collection, row_id in foreign:
                    await collection.delete_one({"_id": row_id})
                await db.invoices.update_one({"id": "invoice"}, {"$set": {"rent_checkout_reservation": "private-lock"}})
                await db.tenants.update_one({"id": "tenant"}, {"$set": {"online_rent_claim_id": "private-claim"}})
                inserted = []
                for collection, doc in (
                    (db.rent_checkouts, {"tenant_id": "tenant", "status": "pending", "id": "private-checkout"}),
                    (db.payments, {"tenant_id": "tenant", "status": "allocation_review"}),
                    (db.kiosk_uni5pay_payments, {"tenant_id": "tenant", "status": "paid", "secret": "private"}),
                    (db.pos_terminal_operations, {"tenant_id": "tenant", "state": "review", "transaction_id": "private-pos"}),
                    (db.pos_invoice_preparations, {"tenant_id": "tenant", "state": "prepared_not_dispatchable"}),
                ):
                    inserted.append((collection, (await collection.insert_one({"company_id": "company", **doc})).inserted_id))
                result = await api.post(path, json=body, headers=headers)
                assert result.status_code == 200 and result.json()["warnings"] == {
                    "invoice_reservation": True, "rent_claim": True, "online_checkout": True,
                    "unconfirmed_payment": True, "provider_history": True,
                    "pos_operation": True, "pos_preparation": True,
                }
                assert "private" not in result.text
                assert result.json()["dispatch_allowed"] is False
                for collection, row_id in inserted:
                    await collection.delete_one({"_id": row_id})
                await db.invoices.update_one({"id": "invoice"}, {"$unset": {"rent_checkout_reservation": ""}})
                await db.tenants.update_one({"id": "tenant"}, {"$unset": {"online_rent_claim_id": ""}})
                extra = await db.invoices.insert_many([
                    {"id": f"extra-{index}", "tenant_id": "tenant", "company_id": "company"} for index in range(100)
                ])
                result = await api.post(path, json=body, headers=headers)
                assert result.status_code == 200
                assert result.json()["warnings"]["pos_operation"] is None
                assert result.json()["warnings"]["pos_preparation"] is None
                await db.invoices.delete_many({"_id": {"$in": extra.inserted_ids}})
                await db.invoices.insert_one({**invoice, "tenant_id": "other"})
                assert (await api.post(path, json=body, headers=headers)).status_code == 409
                await db.invoices.delete_one({"tenant_id": "other"})
                await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
                assert (await api.post(path, json=body, headers=headers)).status_code == 409
                await db.tenants.delete_one({"id": "tenant", "_id": {"$ne": (
                    await db.tenants.find_one({"id": "tenant"})
                )["_id"]}})
                await db.invoices.update_one({"id": "invoice"}, {"$set": {"paid_amount": 125.25}})
                assert (await api.post(path, json=body, headers=headers)).status_code == 409
                await db.invoices.update_one({"id": "invoice"}, {"$set": {"paid_amount": 25.10}})
                assert await db.invoices.find_one({"id": "invoice"}) == before_invoice
                assert await db.pos_live_connectors.find_one({"_id": connector_id}) == before_connector
                assert await db.pos_terminal_operations.count_documents({}) == 0
                assert await db.payments.count_documents({}) == 0
                assert await db.pos_invoice_preparations.count_documents({}) == 0
                await registry.revoke(db, company_id="company", connector_id=connector_id, revoked_by="admin")
                assert (await api.post(path, json=body, headers=headers)).status_code == 404
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())
