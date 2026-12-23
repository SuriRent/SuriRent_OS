import asyncio
import os
import re
import uuid

import pytest
from httpx import ASGITransport, AsyncClient
from motor.motor_asyncio import AsyncIOMotorClient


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
