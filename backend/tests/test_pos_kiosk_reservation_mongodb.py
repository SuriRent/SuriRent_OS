import asyncio
import os
import re
import uuid
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from httpx import ASGITransport, AsyncClient
from motor.motor_asyncio import AsyncIOMotorClient


def test_prepared_invoice_pagination_is_authenticated_scoped_and_read_only(monkeypatch):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        import pos_connector_registry as registry
        import pos_payment_dispatch as dispatch
        import server

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"pos_prepared_pagination_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "1")
        monkeypatch.setenv("ENABLE_POS_LIVE_PREPARED_INVOICES", "1")
        monkeypatch.setenv("POS_LIVE_CONNECTOR_COMPANY_ID", "company")
        try:
            created = await registry.create(db, company_id="company", name="Kassa", created_by="admin")
            connector_id = created["id"]
            enrolled = await registry.enroll(db, company_id="company", connector_id=connector_id,
                                             enrollment_token=created["enrollment_token"])
            other_created = await registry.create(db, company_id="company", name="Andere kassa", created_by="admin")
            other_device = await registry.enroll(db, company_id="company", connector_id=other_created["id"],
                                                 enrollment_token=other_created["enrollment_token"])
            rows = [{
                "_id": dispatch._key("company", "invoice", f"invoice-{index}"),
                "company_id": "company", "connector_id": connector_id, "mode": "live",
                "obligation_kind": "invoice", "obligation_id": f"invoice-{index}", "tenant_id": "tenant",
                "transaction_id": f"transaction-{index}", "amount_cents": 1000, "currency": "SRD",
                "state": "coordinated_not_dispatchable",
            } for index in range(51)]
            await db.pos_terminal_operations.insert_many(rows)
            path = f"/api/pos-live-connectors/{connector_id}/operations/prepared-invoices"
            headers = {"Authorization": f"Bearer {enrolled['device_token']}"}
            async with AsyncClient(transport=ASGITransport(app=server.app), base_url="https://test") as api:
                assert (await api.post(path)).status_code == 401
                assert (await api.post(path, headers=headers, params={"after": "../invalid"})).status_code == 400
                other_path = f"/api/pos-live-connectors/{other_created['id']}/operations/prepared-invoices"
                assert (await api.post(other_path, headers=headers)).status_code == 401
                other_response = await api.post(other_path, headers={
                    "Authorization": f"Bearer {other_device['device_token']}",
                })
                assert other_response.json() == {"operations": [], "truncated": False, "next_cursor": None}
                first_response = await api.post(path, headers=headers)
                assert first_response.status_code == 200 and first_response.headers["cache-control"] == "no-store"
                first = first_response.json()
                assert len(first["operations"]) == 50 and first["truncated"] is True
                second_response = await api.post(path, headers=headers, params={"after": first["next_cursor"]})
                assert second_response.status_code == 200 and second_response.headers["cache-control"] == "no-store"
                second = second_response.json()
                assert len(second["operations"]) == 1 and second["truncated"] is False
                assert second["next_cursor"] is None
                assert len({item["invoice_id"] for item in first["operations"] + second["operations"]}) == 51
                assert all(item["dispatch_allowed"] is False for item in first["operations"] + second["operations"])
            assert await db.pos_terminal_operations.count_documents({}) == 51
            assert await db.payments.count_documents({}) == 0
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_new_invoice_credit_is_reserved_before_it_becomes_visible(monkeypatch):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        import pos_connector_registry as registry
        import pos_payment_dispatch as dispatch
        import server

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"pos_new_invoice_credit_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "_reconcile_power_after_payment", AsyncMock())
        monkeypatch.setattr(server, "_enrich_invoice", AsyncMock(side_effect=lambda doc: doc))
        try:
            await db.tenants.insert_many([
                {"id": tenant, "company_id": "company", "apartment_id": "apt"}
                for tenant in ("monthly", "historical", "interrupted")
            ])
            await db.apartments.insert_one({
                "id": "apt", "company_id": "company", "tenant_id": "monthly",
                "status": "occupied", "rent_amount": 100.0, "currency": "SRD",
            })
            await db.payments.insert_many([
                {"id": f"credit-{tenant}", "tenant_id": tenant, "company_id": "company",
                 "currency": "SRD", "status": "approved", "credit_remaining": 40.0}
                for tenant in ("monthly", "historical", "interrupted")
            ])
            connector = await registry.create(db, company_id="company", name="Kassa", created_by="admin")
            await registry.enroll(db, company_id="company", connector_id=connector["id"],
                                  enrollment_token=connector["enrollment_token"])
            original = server._apply_tenant_credit_to_invoice
            user = {"active_company_id": "company", "role": "admin"}

            for tenant in ("monthly", "historical"):
                entered, release = asyncio.Event(), asyncio.Event()
                invoice_id = []

                async def hold_credit(*args, **kwargs):
                    invoice_id.append(args[1])
                    entered.set()
                    await release.wait()
                    return await original(*args, **kwargs)

                monkeypatch.setattr(server, "_apply_tenant_credit_to_invoice", hold_credit)
                if tenant == "monthly":
                    operation = server._generate_month_invoices_for_company("company", 1, 2026)
                else:
                    operation = server.create_historical_invoice(
                        server.HistoricalInvoiceCreate(
                            tenant_id=tenant, date="2020-01-01", amount=100, description="Achterstand",
                        ), user,
                    )
                task = asyncio.create_task(operation)
                await asyncio.wait_for(entered.wait(), timeout=10)
                try:
                    invoice = await db.invoices.find_one({"id": invoice_id[0], "company_id": "company"})
                    assert invoice["rent_checkout_reservation"].startswith("invoice-change:")
                    with pytest.raises(HTTPException) as error:
                        await dispatch.reserve_coordinated_invoice(
                            db, company_id="company", tenant_id=tenant, invoice_id=invoice_id[0],
                            connector_id=connector["id"], expected_amount_cents=10000, expected_currency="SRD",
                        )
                    assert error.value.status_code == 409
                    assert await db.pos_terminal_operations.count_documents({"obligation_id": invoice_id[0]}) == 0
                finally:
                    release.set()
                    await task
                invoice = await db.invoices.find_one({"id": invoice_id[0]})
                assert invoice["paid_amount"] == 40 and "rent_checkout_reservation" not in invoice
                prepared = await dispatch.reserve_coordinated_invoice(
                    db, company_id="company", tenant_id=tenant, invoice_id=invoice_id[0],
                    connector_id=connector["id"], expected_amount_cents=6000, expected_currency="SRD",
                )
                assert prepared["state"] == "coordinated_not_dispatchable"

            async def fail_credit(*args, **kwargs):
                raise RuntimeError("simulated interruption")

            monkeypatch.setattr(server, "_apply_tenant_credit_to_invoice", fail_credit)
            with pytest.raises(HTTPException) as error:
                await server.create_historical_invoice(
                    server.HistoricalInvoiceCreate(
                        tenant_id="interrupted", date="2020-01-01", amount=100, description="Achterstand",
                    ), user,
                )
            assert error.value.status_code == 502 and "factuur is aangemaakt" in error.value.detail.lower()
            invoice = await db.invoices.find_one({"company_id": "company", "tenant_id": "interrupted"})
            assert invoice["rent_invoice_change_state"] == "review"
            with pytest.raises(HTTPException) as error:
                await dispatch.reserve_coordinated_invoice(
                    db, company_id="company", tenant_id="interrupted", invoice_id=invoice["id"],
                    connector_id=connector["id"], expected_amount_cents=10000, expected_currency="SRD",
                )
            assert error.value.status_code == 409
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_invoice_credit_application_and_pos_reservation_exclude_each_other(monkeypatch):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        import pos_connector_registry as registry
        import pos_payment_dispatch as dispatch
        import server

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"pos_credit_coordination_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        try:
            await db.tenants.insert_many([
                {"id": tenant, "company_id": "company"} for tenant in ("tenant-1", "tenant-2", "tenant-3")
            ])
            await db.invoices.insert_many([
                {"id": f"invoice-{index}", "tenant_id": f"tenant-{index}", "company_id": "company",
                 "currency": "SRD", "amount": 100.0, "paid_amount": 0.0, "status": "open"}
                for index in (1, 2, 3)
            ])
            await db.payments.insert_many([
                {"id": f"credit-{index}", "tenant_id": f"tenant-{index}", "company_id": "company",
                 "currency": "SRD", "status": "approved", "credit_remaining": 40.0}
                for index in (1, 2, 3)
            ])
            created = await registry.create(db, company_id="company", name="Kassa", created_by="admin")
            await registry.enroll(db, company_id="company", connector_id=created["id"],
                                  enrollment_token=created["enrollment_token"])
            user = {"active_company_id": "company"}

            reservation = await dispatch.reserve_coordinated_invoice(
                db, company_id="company", tenant_id="tenant-1", invoice_id="invoice-1",
                connector_id=created["id"], expected_amount_cents=10000, expected_currency="SRD",
            )
            with pytest.raises(HTTPException) as error:
                await server.apply_credit_to_invoice("invoice-1", user)
            assert error.value.status_code == 409
            credit = await db.payments.find_one({"id": "credit-1"})
            assert credit["credit_remaining"] == 40 and "credit_application_claim" not in credit
            assert (await db.invoices.find_one({"id": "invoice-1"}))["paid_amount"] == 0
            await dispatch.cancel_coordinated_invoice(
                db, company_id="company", tenant_id="tenant-1", invoice_id="invoice-1", actor_id="admin",
                expected_connector_id=created["id"], expected_transaction_id=reservation["transaction_id"],
            )
            assert (await server.apply_credit_to_invoice("invoice-1", user))["applied"] == 40

            entered, release = asyncio.Event(), asyncio.Event()
            original = server._apply_tenant_credit_to_invoice

            async def hold_credit(*args, **kwargs):
                entered.set()
                await release.wait()
                return await original(*args, **kwargs)

            monkeypatch.setattr(server, "_apply_tenant_credit_to_invoice", hold_credit)
            credit_action = asyncio.create_task(server.apply_credit_to_invoice("invoice-2", user))
            await asyncio.wait_for(entered.wait(), timeout=10)
            try:
                with pytest.raises(HTTPException) as error:
                    await dispatch.reserve_coordinated_invoice(
                        db, company_id="company", tenant_id="tenant-2", invoice_id="invoice-2",
                        connector_id=created["id"], expected_amount_cents=10000, expected_currency="SRD",
                    )
                assert error.value.status_code == 409
                assert await db.pos_terminal_operations.count_documents({"obligation_id": "invoice-2"}) == 0
            finally:
                release.set()
                result = await credit_action
            assert result["applied"] == 40
            invoice = await db.invoices.find_one({"id": "invoice-2"})
            assert invoice["paid_amount"] == 40 and "rent_checkout_reservation" not in invoice
            assert (await db.payments.find_one({"id": "credit-2"}))["credit_remaining"] == 0

            async def interrupted_credit(*args, **kwargs):
                raise RuntimeError("simulated interruption")

            monkeypatch.setattr(server, "_apply_tenant_credit_to_invoice", interrupted_credit)
            with pytest.raises(HTTPException) as error:
                await server.apply_credit_to_invoice("invoice-3", user)
            assert error.value.status_code == 502
            invoice = await db.invoices.find_one({"id": "invoice-3"})
            assert invoice["rent_invoice_change_state"] == "review"
            with pytest.raises(HTTPException) as error:
                await dispatch.reserve_coordinated_invoice(
                    db, company_id="company", tenant_id="tenant-3", invoice_id="invoice-3",
                    connector_id=created["id"], expected_amount_cents=10000, expected_currency="SRD",
                )
            assert error.value.status_code == 409
            assert await db.pos_terminal_operations.count_documents({"obligation_id": "invoice-3"}) == 0
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_kiosk_reservation_requires_opt_in_and_admin_can_release_only_unissued(monkeypatch):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        import pos_connector_registry as registry
        import server

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"pos_kiosk_reservation_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "1")
        monkeypatch.setenv("POS_LIVE_CONNECTOR_COMPANY_ID", "company")
        monkeypatch.delenv("ENABLE_POS_LIVE_KIOSK_RESERVATION", raising=False)

        async def billing_access(_company_id):
            return {"access_restricted": False}

        monkeypatch.setattr(server, "_company_billing_access", billing_access)
        try:
            await db.tenants.insert_one({"id": "tenant", "company_id": "company"})
            await db.invoices.insert_one({
                "id": "invoice", "company_id": "company", "tenant_id": "tenant",
                "status": "partial", "amount_due": 125.25, "paid_amount": 25.10, "currency": "SRD",
            })
            created = await registry.create(db, company_id="company", name="Kassa", created_by="admin")
            connector_id = created["id"]
            enrolled = await registry.enroll(db, company_id="company", connector_id=connector_id,
                                             enrollment_token=created["enrollment_token"])
            path = f"/api/kiosk/pos-live-connectors/{connector_id}/invoice-reservation"
            prepared_path = f"/api/pos-live-connectors/{connector_id}/operations/prepared-invoices"
            cancel_path = "/api/settings/pos-live-invoice-reservations/cancel"
            body = {"tenant_id": "tenant", "invoice_id": "invoice", "confirmation": "prepare_without_payment",
                    "expected_amount_cents": 10015, "expected_currency": "SRD"}
            cancel = {"tenant_id": "tenant", "invoice_id": "invoice", "confirmation": "cancel_unissued_reservation",
                      "connector_id": connector_id, "transaction_id": "not-yet-known"}
            token = server.create_token({"sub": "kiosk", "type": "kiosk", "company_id": "company"}, 60)
            other = server.create_token({"sub": "kiosk", "type": "kiosk", "company_id": "other"}, 60)
            headers = {"Authorization": f"Bearer {token}", "Origin": "https://test"}
            user = {"id": "admin", "active_company_id": "company", "role": "admin"}
            async with AsyncClient(transport=ASGITransport(app=server.app), base_url="https://test") as api:
                assert (await api.post(path, json=body)).status_code == 401
                assert (await api.post(cancel_path, json=cancel)).status_code == 401
                assert (await api.post(path, json=body, headers=headers)).status_code == 503
                assert await db.pos_terminal_operations.count_documents({}) == 0
                monkeypatch.setenv("ENABLE_POS_LIVE_KIOSK_RESERVATION", "1")
                assert (await api.post(path, json=body, headers={
                    "Authorization": f"Bearer {other}", "Origin": "https://test",
                })).status_code == 503
                assert (await api.post(path, json=body, headers={
                    **headers, "Origin": "https://other.invalid",
                })).status_code == 403
                assert (await api.post(path, json={**body, "amount_cents": 1}, headers=headers)).status_code == 422
                assert (await api.post(path, json={**body, "confirmation": "pay"}, headers=headers)).status_code == 422
                assert (await api.post(path, json={**body, "expected_amount_cents": True}, headers=headers)).status_code == 422
                assert (await api.post(path, json={**body, "expected_currency": "XYZ"}, headers=headers)).status_code == 422
                assert (await api.post(path, json={key: value for key, value in body.items()
                                                   if key != "expected_amount_cents"}, headers=headers)).status_code == 422
                async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as insecure:
                    assert (await insecure.post(path, json=body, headers=headers)).status_code == 400
                assert (await api.post(path, json={**body, "tenant_id": "other"}, headers=headers)).status_code == 409
                for changes in ({"expected_amount_cents": 10014}, {"expected_currency": "USD"}):
                    mismatch = await api.post(path, json={**body, **changes}, headers=headers)
                    assert mismatch.status_code == 409
                    assert "saldo is gewijzigd" in mismatch.json()["detail"]
                    assert await db.pos_terminal_operations.count_documents({}) == 0
                    assert "rent_checkout_reservation" not in await db.invoices.find_one({"id": "invoice"})
                await db.invoices.update_one({"id": "invoice"}, {"$set": {"paid_amount": 30}})
                assert (await api.post(path, json=body, headers=headers)).status_code == 409
                assert await db.pos_terminal_operations.count_documents({}) == 0
                assert "rent_checkout_reservation" not in await db.invoices.find_one({"id": "invoice"})
                await db.invoices.update_one({"id": "invoice"}, {"$set": {"paid_amount": 25.10}})
                responses = await asyncio.gather(*(api.post(path, json=body, headers=headers) for _ in range(2)))
                assert all(response.status_code == 200 for response in responses)
                expected = {
                    "invoice_id": "invoice", "connector_id": connector_id, "amount_cents": 10015,
                    "currency": "SRD", "state": "coordinated_not_dispatchable", "dispatch_allowed": False,
                }
                assert all(response.json() == expected and response.headers["cache-control"] == "no-store"
                           for response in responses)
                assert await db.pos_terminal_operations.count_documents({}) == 1
                operation = await db.pos_terminal_operations.find_one({})
                assert (await api.post(path, json={**body, "expected_amount_cents": 10014}, headers=headers)).status_code == 409
                assert (await db.invoices.find_one({"id": "invoice"}))["rent_checkout_reservation"] == operation["invoice_reservation"]
                device_headers = {"Authorization": f"Bearer {enrolled['device_token']}"}
                monkeypatch.delenv("ENABLE_POS_LIVE_PREPARED_INVOICES", raising=False)
                assert (await api.post(prepared_path, headers=device_headers)).status_code == 503
                monkeypatch.setenv("ENABLE_POS_LIVE_PREPARED_INVOICES", "1")
                assert (await api.post(prepared_path)).status_code == 401
                assert (await api.post(prepared_path, headers={"Authorization": f"Bearer {'Z' * 43}"})).status_code == 401
                async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as insecure:
                    assert (await insecure.post(prepared_path, headers=device_headers)).status_code == 400
                prepared = await api.post(prepared_path, headers=device_headers)
                assert prepared.status_code == 200 and prepared.headers["cache-control"] == "no-store"
                assert prepared.json() == {"operations": [{
                    "company_id": "company", "connector_id": connector_id, "tenant_id": "tenant",
                    "invoice_id": "invoice", "transaction_id": operation["transaction_id"],
                    "amount_cents": 10015, "currency": "SRD", "state": "coordinated_not_dispatchable",
                    "dispatch_allowed": False,
                }], "truncated": False, "next_cursor": None}
                other_created = await registry.create(db, company_id="company", name="Andere kassa", created_by="admin")
                other_device = await registry.enroll(
                    db, company_id="company", connector_id=other_created["id"],
                    enrollment_token=other_created["enrollment_token"],
                )
                other_path = f"/api/pos-live-connectors/{other_created['id']}/operations/prepared-invoices"
                assert (await api.post(other_path, headers={
                    "Authorization": f"Bearer {other_device['device_token']}",
                })).json() == {"operations": [], "truncated": False, "next_cursor": None}
                assert (await api.post(other_path, headers=device_headers)).status_code == 401
                await db.pos_terminal_operations.update_one({"_id": operation["_id"]}, {"$set": {"terminal_report": "unexpected"}})
                assert (await api.post(prepared_path, headers=device_headers)).status_code == 409
                await db.pos_terminal_operations.update_one({"_id": operation["_id"]}, {"$unset": {"terminal_report": ""}})
                cancel["transaction_id"] = operation["transaction_id"]
                assert "dispatched_at" not in operation and "terminal_report" not in operation
                assert (await db.invoices.find_one({"id": "invoice"}))["rent_checkout_reservation"] == (
                    operation["invoice_reservation"]
                )
                assert await db.payments.count_documents({}) == 0

                monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user, lambda: user)
                snapshot = await api.get(f"/api/settings/pos-live-connectors/{connector_id}/operations")
                assert snapshot.status_code == 200 and snapshot.json()["operations"][0]["tenant_id"] == "tenant"
                assert (await api.post(cancel_path, json=cancel, headers={
                    "Origin": "https://other.invalid",
                })).status_code == 403
                user["role"] = "viewer"
                assert (await api.post(cancel_path, json=cancel, headers={"Origin": "https://test"})).status_code == 403
                user["role"] = "admin"
                user["active_company_id"] = "other"
                assert (await api.post(cancel_path, json=cancel, headers={"Origin": "https://test"})).status_code == 404
                user["active_company_id"] = "company"
                for field in ("connector_id", "transaction_id"):
                    assert (await api.post(cancel_path, json={**cancel, field: "different"}, headers={
                        "Origin": "https://test",
                    })).status_code == 409
                    assert "rent_checkout_reservation" in await db.invoices.find_one({"id": "invoice"})
                await db.pos_terminal_operations.update_one({"_id": operation["_id"]}, {"$set": {"dispatched_at": "unknown"}})
                assert (await api.post(path, json=body, headers=headers)).status_code == 409
                assert (await api.post(cancel_path, json=cancel, headers={"Origin": "https://test"})).status_code == 409
                assert "rent_checkout_reservation" in await db.invoices.find_one({"id": "invoice"})
                await db.pos_terminal_operations.update_one({"_id": operation["_id"]}, {"$unset": {"dispatched_at": ""}})
                await registry.revoke(db, company_id="company", connector_id=connector_id, revoked_by="admin")
                assert (await api.post(prepared_path, headers=device_headers)).status_code == 401
                monkeypatch.setenv("ENABLE_POS_LIVE_KIOSK_RESERVATION", "0")
                monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "0")
                released = await api.post(cancel_path, json=cancel, headers={"Origin": "https://test"})
                assert released.status_code == 200 and released.headers["cache-control"] == "no-store"
                assert released.json()["state"] == "cancelled_not_dispatchable"
                assert (await api.post(cancel_path, json=cancel, headers={"Origin": "https://test"})).json() == released.json()
                assert "rent_checkout_reservation" not in await db.invoices.find_one({"id": "invoice"})
                assert await db.payments.count_documents({}) == 0
        finally:
            monkeypatch.delitem(server.app.dependency_overrides, server.get_current_user, raising=False)
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())
