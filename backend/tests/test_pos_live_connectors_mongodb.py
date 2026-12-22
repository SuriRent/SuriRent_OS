import asyncio
import hashlib
import os
import re
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from httpx import ASGITransport, AsyncClient
from motor.motor_asyncio import AsyncIOMotorClient


def test_unverified_report_route_requires_opt_in_https_and_valid_input(monkeypatch):
    import server
    from unittest.mock import AsyncMock

    token = "A" * 43
    identity = {"obligation_kind": "invoice", "obligation_id": "invoice-1", "transaction_id": "txn-1"}
    body = {**identity, "report": "unverified_terminal_success"}
    expected = {"mode": "live", "state": "review", "terminal_report": body["report"]}
    report = AsyncMock(side_effect=lambda *_args, **_kwargs: dict(expected))
    monkeypatch.setattr(server.pos_payment_dispatch, "authenticated_report_unverified", report)
    manual_review = AsyncMock(return_value="payment-1")
    monkeypatch.setattr(server, "_record_pos_terminal_review_payment", manual_review)
    monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "1")
    monkeypatch.setenv("POS_LIVE_CONNECTOR_COMPANY_ID", "company")
    monkeypatch.delenv("ENABLE_POS_LIVE_UNVERIFIED_REPORT", raising=False)
    headers = {"Authorization": f"Bearer {token}"}
    endpoint = "/api/pos-live-connectors/connector/operations/report"

    async def scenario():
        async with AsyncClient(transport=ASGITransport(app=server.app), base_url="https://test") as api:
            assert (await api.post(endpoint, json=body, headers=headers)).status_code == 503
            monkeypatch.setenv("ENABLE_POS_LIVE_UNVERIFIED_REPORT", "1")
            async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as insecure:
                assert (await insecure.post(endpoint, json=body, headers=headers)).status_code == 400
            assert (await api.post(endpoint, json=body)).status_code == 401
            assert (await api.post(endpoint, json={**body, "company_id": "other"}, headers=headers)).status_code == 422
            assert (await api.post(endpoint, json={**body, "report": "success"}, headers=headers)).status_code == 422
            assert (await api.post(endpoint, json={**body, "transaction_id": 1}, headers=headers)).status_code == 422
            assert report.await_count == 0
            result = await api.post(endpoint, json=body, headers=headers)
            assert result.status_code == 200 and result.json() == {
                **expected, "manual_review_payment_id": "payment-1",
            }
            assert result.headers["cache-control"] == "no-store"
            report.assert_awaited_once_with(server.db, company_id="company", connector_id="connector",
                                            device_token=token, **body)
            manual_review.assert_awaited_once_with(
                company_id="company", connector_id="connector", invoice_id="invoice-1",
                transaction_id="txn-1",
            )
            manual_review.reset_mock()
            non_invoice = await api.post(endpoint, json={**body, "obligation_kind": "deposit"}, headers=headers)
            assert non_invoice.status_code == 200 and "manual_review_payment_id" not in non_invoice.json()
            manual_review.assert_not_awaited()
            monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "0")
            assert (await api.post(endpoint, json=body, headers=headers)).status_code == 503

    asyncio.run(scenario())


def test_live_connector_routes_are_scoped_https_only_and_separate(monkeypatch):
    url = os.environ.get("TEST_MONGO_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        os.environ.setdefault("MONGO_URL", url)
        os.environ.setdefault("DB_NAME", "test_unused_pos_live_connector")
        os.environ.setdefault("JWT_SECRET", "test-only-pos-live-connector-secret")
        import server

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        db_name = f"surirent_pos_live_routes_{uuid.uuid4().hex}"
        db = client[db_name]
        monkeypatch.setattr(server, "db", db)
        user = {"id": "admin", "active_company_id": "company", "role": "admin"}
        path = "/api/settings/pos-live-connectors"
        try:
            monkeypatch.setenv("ENABLE_POS_CONNECTOR", "1")
            monkeypatch.setenv("POS_CONNECTOR_COMPANY_ID", "company")
            monkeypatch.delenv("ENABLE_POS_LIVE_CONNECTOR", raising=False)
            monkeypatch.setenv("POS_LIVE_CONNECTOR_COMPANY_ID", "company")
            async with AsyncClient(transport=ASGITransport(app=server.app), base_url="https://test") as api:
                assert (await api.post(path, json={"name": "Kassa"})).status_code == 401
                monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user, lambda: user)
                availability = await api.get(f"{path}/availability")
                assert availability.json() == {"enabled": False, "has_connectors": False}
                assert availability.headers["cache-control"] == "no-store"
                assert (await api.post(path, json={"name": "Kassa"})).status_code == 503
                monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "1")
                assert (await api.get(f"{path}/availability")).json() == {"enabled": True, "has_connectors": False}
                user["role"] = "boekhouder"
                assert (await api.post(path, json={"name": "Kassa"})).status_code == 403
                user["role"] = "admin"
                user["staff"] = True
                assert (await api.post(path, json={"name": "Kassa"})).status_code == 403
                user.pop("staff")
                user["active_company_id"] = "other"
                assert (await api.post(path, json={"name": "Kassa"})).status_code == 503
                user["active_company_id"] = "company"

                async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as insecure:
                    response = await insecure.post(path, json={"name": "Kassa"},
                                                   headers={"X-Forwarded-Proto": "https"})
                    assert response.status_code == 400
                assert (await api.post(path, json={"name": "Kassa"},
                                       headers={"Origin": "https://attacker.example"})).status_code == 403
                assert (await api.post(path, json={"name": "Kassa"},
                                       headers={"Cookie": "session_token=example"})).status_code == 403
                assert await db.pos_live_connectors.count_documents({}) == 0

                created = await api.post(path, json={"name": "Kassa"}, headers={"Origin": "https://test"})
                assert created.status_code == 200 and created.headers["cache-control"] == "no-store"
                item = created.json()
                assert item["mode"] == "live"
                connector_id, token = item["id"], item["enrollment_token"]
                assert (await api.get(f"{path}/availability")).json() == {"enabled": True, "has_connectors": True}
                assert await db.pos_connectors.count_documents({}) == 0
                listing = await api.get(path)
                assert listing.headers["cache-control"] == "no-store"
                assert listing.json()[0]["id"] == connector_id
                assert (await api.get(path, headers={"Origin": "https://attacker.example"})).status_code == 403
                assert token not in listing.text and "hash" not in listing.text
                assert (await api.get("/api/settings/pos-connectors")).json() == []
                user["active_company_id"] = "other"
                assert (await api.get(path)).json() == []
                assert (await api.post(f"{path}/{connector_id}/revoke",
                                       json={"confirmation": "revoke_live_connector"})).status_code == 404
                user["active_company_id"] = "company"

                enroll = f"/api/pos-live-connectors/{connector_id}/enroll"
                assert (await api.post(enroll)).status_code == 401
                headers = {"Authorization": f"Bearer {token}"}
                async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as insecure:
                    assert (await insecure.post(enroll, headers=headers)).status_code == 400
                attempts = await asyncio.gather(api.post(enroll, headers=headers), api.post(enroll, headers=headers))
                assert sorted(item.status_code for item in attempts) == [200, 401]
                result = next(item for item in attempts if item.status_code == 200)
                assert result.headers["cache-control"] == "no-store" and result.json()["mode"] == "live"
                device_token = result.json()["device_token"]
                assert device_token not in (await api.get(path)).text
                heartbeat = f"/api/pos-live-connectors/{connector_id}/heartbeat"
                device_headers = {"Authorization": f"Bearer {device_token}"}
                assert (await api.post(heartbeat, headers=headers)).status_code == 401
                assert (await api.post(heartbeat, headers={"Authorization": f"Bearer {'Z' * 43}"})).status_code == 401
                monkeypatch.setenv("POS_LIVE_CONNECTOR_COMPANY_ID", "other")
                assert (await api.post(heartbeat, headers=device_headers)).status_code == 401
                monkeypatch.setenv("POS_LIVE_CONNECTOR_COMPANY_ID", "company")
                async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as insecure:
                    assert (await insecure.post(heartbeat, headers=device_headers)).status_code == 400
                assert (await api.get(path)).json()[0]["online"] is False
                beat = await api.post(heartbeat, headers=device_headers)
                assert beat.json() == {"id": connector_id, "mode": "live", "status": "connected"}
                assert beat.headers["cache-control"] == "no-store"
                assert (await api.get(path)).json()[0]["online"] is True
                probe_url = f"{path}/{connector_id}/connection-probe"
                ack_url = f"/api/pos-live-connectors/{connector_id}/connection-probe/ack"
                assert (await api.get(probe_url)).json() == {"state": "none"}
                assert (await api.post(probe_url, headers={"Origin": "https://attacker.example"})).status_code == 403
                async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as insecure:
                    assert (await insecure.post(probe_url)).status_code == 400
                probe_response = await api.post(probe_url, headers={"Origin": "https://test"})
                assert probe_response.status_code == 200 and probe_response.headers["cache-control"] == "no-store"
                probe = probe_response.json()
                assert probe["state"] == "pending"
                assert (await api.post(probe_url)).status_code == 409
                assert (await api.get(probe_url)).json() == probe
                user["active_company_id"] = "other"
                assert (await api.get(probe_url)).status_code == 404
                user["active_company_id"] = "company"
                beat = await api.post(heartbeat, headers=device_headers)
                assert beat.json()["probe_id"] == probe["id"]
                assert (await api.post(ack_url, json={"probe_id": probe["id"]})).status_code == 401
                assert (await api.post(ack_url, json={"probe_id": probe["id"]}, headers=headers)).status_code == 409
                assert (await api.post(ack_url, json={"probe_id": probe["id"], "amount": 5},
                                       headers=device_headers)).status_code == 422
                ack = await api.post(ack_url, json={"probe_id": probe["id"]}, headers=device_headers)
                assert ack.json() == {"id": probe["id"], "mode": "live", "status": "received"}
                assert (await api.get(probe_url)).json()["state"] == "received"
                assert "probe_id" not in (await api.post(heartbeat, headers=device_headers)).json()
                assert (await api.post(ack_url, json={"probe_id": probe["id"]}, headers=device_headers)).status_code == 409
                expired = (await api.post(probe_url)).json()
                await db.pos_live_connectors.update_one({"_id": connector_id}, {
                    "$set": {"probe_expires": datetime.now(timezone.utc) - timedelta(seconds=1)},
                })
                assert (await api.get(probe_url)).json()["state"] == "expired"
                assert (await api.post(ack_url, json={"probe_id": expired["id"]}, headers=device_headers)).status_code == 409
                assert "probe_id" not in (await api.post(heartbeat, headers=device_headers)).json()
                await db.pos_live_connectors.update_one(
                    {"_id": connector_id}, {"$set": {"last_seen": (datetime.now(timezone.utc) - timedelta(seconds=60)).isoformat()}},
                )
                assert (await api.get(path)).json()[0]["online"] is False
                assert (await api.post(heartbeat, headers=device_headers)).status_code == 200
                issue_release = f"{path}/{connector_id}/local-release-code"
                confirmation = {"confirmation": "release_live_connector"}
                assert (await api.post(issue_release, json=confirmation)).status_code == 409

                monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "0")
                assert (await api.post(path, json={"name": "Kassa 2"})).status_code == 503
                assert (await api.get(f"{path}/availability")).json() == {"enabled": False, "has_connectors": True}
                assert (await api.post(heartbeat, headers=device_headers)).status_code == 503
                assert (await api.get(path)).json()[0]["online"] is False
                revoke = f"{path}/{connector_id}/revoke"
                assert (await api.post(revoke, json={"confirmation": "simulation_only"})).status_code == 422
                assert (await api.post(revoke, json={"confirmation": "revoke_live_connector"},
                                       headers={"Origin": "https://attacker.example"})).status_code == 403
                revoked = await api.post(revoke, json={"confirmation": "revoke_live_connector"})
                assert revoked.status_code == 200 and revoked.headers["cache-control"] == "no-store"
                assert (await db.pos_live_connectors.find_one({"_id": connector_id}))["status"] == "revoked"
                assert "device_hash" not in await db.pos_live_connectors.find_one({"_id": connector_id})
                monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "1")
                assert (await api.post(heartbeat, headers=device_headers)).status_code == 401
                assert (await api.get(path)).json()[0]["online"] is False
                monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "0")
                user["active_company_id"] = "other"
                assert (await api.post(issue_release, json=confirmation)).status_code == 409
                user["active_company_id"] = "company"
                assert (await api.post(issue_release, json=confirmation,
                                       headers={"Origin": "https://attacker.example"})).status_code == 403
                assert (await api.post(issue_release, json={"confirmation": "simulation_only"})).status_code == 422
                issued = await api.post(issue_release, json=confirmation)
                assert issued.status_code == 200 and issued.headers["cache-control"] == "no-store"
                release_token = issued.json()["release_token"]
                assert issued.json()["id"] == connector_id and issued.json()["mode"] == "live"
                stored = await db.pos_live_connectors.find_one({"_id": connector_id})
                assert release_token not in str(stored) and release_token not in (await api.get(path)).text
                release = f"/api/pos-live-connectors/{connector_id}/release-local"
                assert (await api.post(release, headers={"Authorization": f"Bearer {device_token}"})).status_code == 401
                await db.pos_live_connectors.update_one(
                    {"_id": connector_id}, {"$set": {"local_release_expires": datetime.now(timezone.utc) - timedelta(seconds=1)}},
                )
                assert (await api.post(release, headers={"Authorization": f"Bearer {release_token}"})).status_code == 401
                issued = await api.post(issue_release, json=confirmation)
                new_token = issued.json()["release_token"]
                assert (await api.post(release, headers={"Authorization": f"Bearer {release_token}"})).status_code == 401
                release_headers = {"Authorization": f"Bearer {new_token}"}
                attempts = await asyncio.gather(api.post(release, headers=release_headers),
                                                api.post(release, headers=release_headers))
                assert sorted(item.status_code for item in attempts) == [200, 401]
                approved = next(item for item in attempts if item.status_code == 200)
                assert approved.headers["cache-control"] == "no-store"
                assert approved.json() == {"id": connector_id, "mode": "live", "status": "release_approved"}
                assert await db.payments.count_documents({}) == 0
        finally:
            await client.drop_database(db_name)
            client.close()

    asyncio.run(scenario())


def test_live_recovery_candidates_are_opt_in_scoped_bounded_and_do_not_issue(monkeypatch):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        os.environ.setdefault("MONGO_URL", url)
        os.environ.setdefault("DB_NAME", "test_unused_pos_recovery_candidates")
        os.environ.setdefault("JWT_SECRET", "test-only-pos-recovery-secret")
        import server
        import pos_connector_registry as registry
        import pos_payment_dispatch as dispatch

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"pos_recovery_candidates_{uuid.uuid4().hex}"
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        connector_id, other_connector = str(uuid.uuid4()), str(uuid.uuid4())
        token = "A" * 43
        headers = {"Authorization": f"Bearer {token}"}
        endpoint = f"/api/pos-live-connectors/{connector_id}/operations/recovery-candidates"

        def candidate(index, *, company="company", connector=connector_id, mode="live", state="dispatched"):
            obligation_id = f"invoice-{index}"
            return {
                "_id": dispatch._key(company, "invoice", obligation_id), "company_id": company,
                "connector_id": connector, "mode": mode, "state": state, "obligation_kind": "invoice",
                "obligation_id": obligation_id, "transaction_id": f"txn-{index}",
                "tenant_id": "private-tenant", "amount_cents": 1234, "guard_generation": "private-guard",
            }

        try:
            await db.pos_live_connectors.insert_one({
                "_id": connector_id, "company_id": "company", "mode": "live", "status": "active",
                "device_hash": hashlib.sha256(token.encode()).hexdigest(),
            })
            monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "1")
            monkeypatch.setenv("POS_LIVE_CONNECTOR_COMPANY_ID", "company")
            monkeypatch.setenv("ENABLE_POS_LIVE_OPERATION_INSPECTION", "1")
            monkeypatch.delenv("ENABLE_POS_LIVE_RECOVERY_CANDIDATES", raising=False)
            async with AsyncClient(transport=ASGITransport(app=server.app), base_url="https://test") as api:
                assert (await api.post(endpoint, headers=headers)).status_code == 503
                monkeypatch.setenv("ENABLE_POS_LIVE_RECOVERY_CANDIDATES", "1")
                monkeypatch.setenv("ENABLE_POS_LIVE_OPERATION_INSPECTION", "0")
                assert (await api.post(endpoint, headers=headers)).status_code == 503
                monkeypatch.setenv("ENABLE_POS_LIVE_OPERATION_INSPECTION", "1")
                async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as insecure:
                    assert (await insecure.post(endpoint, headers=headers)).status_code == 400
                assert (await api.post(endpoint)).status_code == 401
                assert (await api.post(endpoint, headers={"Authorization": f"Bearer {'B' * 43}"})).status_code == 401
                monkeypatch.setenv("POS_LIVE_CONNECTOR_COMPANY_ID", "other")
                assert (await api.post(endpoint, headers=headers)).status_code == 401
                monkeypatch.setenv("POS_LIVE_CONNECTOR_COMPANY_ID", "company")
                assert (await api.post(endpoint, headers=headers)).json() == {"operations": [], "truncated": False}
                await db.pos_terminal_operations.insert_many([
                    candidate(1), candidate(2, state="review"), candidate(3, state="queued"),
                    candidate(4, connector=other_connector), candidate(5, company="other"),
                    candidate(6, mode="simulation"),
                ])
                before = await db.pos_terminal_operations.find({}).sort("_id", 1).to_list(None)
                response = await api.post(endpoint, headers=headers)
                assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
                result = response.json()
                assert result["truncated"] is False
                assert {item["transaction_id"] for item in result["operations"]} == {"txn-1", "txn-2"}
                assert all(set(item) == {"company_id", "connector_id", "obligation_kind", "obligation_id",
                                         "transaction_id", "state"} for item in result["operations"])
                assert token not in response.text and "private-tenant" not in response.text
                assert "private-guard" not in response.text and "amount_cents" not in response.text
                assert await db.pos_terminal_operations.find({}).sort("_id", 1).to_list(None) == before
                malformed = {**candidate(7), "_id": "!invalid"}
                await db.pos_terminal_operations.insert_one(malformed)
                assert (await api.post(endpoint, headers=headers)).status_code == 409
                await db.pos_terminal_operations.delete_one({"_id": malformed["_id"]})
                record = candidate(1)
                await db.pos_terminal_operations.update_one({"_id": record["_id"]}, {"$set": {"transaction_id": "bad/id"}})
                assert (await api.post(endpoint, headers=headers)).status_code == 409
                await db.pos_terminal_operations.update_one({"_id": record["_id"]}, {"$set": {"transaction_id": "txn-1"}})
                duplicate = candidate(7)
                duplicate["transaction_id"] = "txn-1"
                await db.pos_terminal_operations.insert_one(duplicate)
                assert (await api.post(endpoint, headers=headers)).status_code == 409
                await db.pos_terminal_operations.delete_one({"_id": duplicate["_id"]})
                reserved = await dispatch.reserve(
                    db, company_id="company", connector_id=connector_id, obligation_kind="invoice",
                    obligation_id="invoice-real-shape", amount_cents=1025, currency="SRD",
                )
                identity = {field: reserved[field] for field in (
                    "company_id", "connector_id", "obligation_kind", "obligation_id", "transaction_id",
                )}
                await dispatch.dispatch(db, **identity)
                found = (await api.post(endpoint, headers=headers)).json()
                assert identity["transaction_id"] in {row["transaction_id"] for row in found["operations"]}
                await db.pos_terminal_operations.insert_many([candidate(i) for i in range(10, 57)])
                exact = (await api.post(endpoint, headers=headers)).json()
                assert len(exact["operations"]) == 50 and exact["truncated"] is False
                await db.pos_terminal_operations.insert_one(candidate(57))
                limited = (await api.post(endpoint, headers=headers)).json()
                assert len(limited["operations"]) == 50 and limited["truncated"] is True
                assert await db.payments.count_documents({}) == 0
                result, revoked = await asyncio.gather(
                    api.post(endpoint, headers=headers),
                    registry.revoke(db, company_id="company", connector_id=connector_id, revoked_by="admin"),
                )
                assert result.status_code in (200, 401) and revoked == {"status": "revoked"}
                assert (await api.post(endpoint, headers=headers)).status_code == 401
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_live_operation_inspection_route_is_opt_in_scoped_and_read_only(monkeypatch):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        os.environ.setdefault("MONGO_URL", url)
        os.environ.setdefault("DB_NAME", "test_unused_pos_live_inspection")
        os.environ.setdefault("JWT_SECRET", "test-only-pos-live-inspection-secret")
        import server
        import pos_payment_dispatch as dispatch

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        db_name = f"surirent_pos_live_inspect_{uuid.uuid4().hex}"
        db = client[db_name]
        monkeypatch.setattr(server, "db", db)
        token = "A" * 43
        connector_id = str(uuid.uuid4())
        params = {
            "company_id": "company", "connector_id": connector_id, "obligation_kind": "invoice",
            "obligation_id": "invoice-1", "amount_cents": 1025, "currency": "SRD",
        }
        try:
            await db.pos_live_connectors.insert_one({
                "_id": connector_id, "company_id": "company", "mode": "live", "status": "active",
                "device_hash": hashlib.sha256(token.encode()).hexdigest(),
            })
            operation = await dispatch.reserve(db, **params)
            identity = {field: operation[field] for field in (
                "company_id", "connector_id", "obligation_kind", "obligation_id", "transaction_id",
            )}
            body = {field: identity[field] for field in ("obligation_kind", "obligation_id", "transaction_id")}
            headers = {"Authorization": f"Bearer {token}"}
            endpoint = f"/api/pos-live-connectors/{connector_id}/operations/inspect"
            monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "1")
            monkeypatch.setenv("POS_LIVE_CONNECTOR_COMPANY_ID", "company")
            monkeypatch.delenv("ENABLE_POS_LIVE_OPERATION_INSPECTION", raising=False)
            async with AsyncClient(transport=ASGITransport(app=server.app), base_url="https://test") as api:
                assert (await api.post(endpoint, json=body, headers=headers)).status_code == 503
                monkeypatch.setenv("ENABLE_POS_LIVE_OPERATION_INSPECTION", "1")
                async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as insecure:
                    assert (await insecure.post(endpoint, json=body, headers=headers)).status_code == 400
                assert (await api.post(endpoint, json=body)).status_code == 401
                assert (await api.post(endpoint, json=body, headers={"Authorization": f"Bearer {'B' * 43}"})).status_code == 401
                assert (await api.post(endpoint, json={**body, "company_id": "other"}, headers=headers)).status_code == 422
                assert (await api.post(endpoint, json={**body, "obligation_id": 1}, headers=headers)).status_code == 422
                assert (await api.post(endpoint, json=body, headers=headers)).status_code == 404
                await dispatch.dispatch(db, **identity)
                before = await db.pos_terminal_operations.find_one({"transaction_id": identity["transaction_id"]})
                result = await api.post(endpoint, json=body, headers=headers)
                assert result.status_code == 200 and result.headers["cache-control"] == "no-store"
                assert result.json()["state"] == "dispatched"
                assert result.json()["company_id"] == "company" and result.json()["connector_id"] == connector_id
                assert "guard_generation" not in result.text and token not in result.text
                assert await db.pos_terminal_operations.find_one({"_id": before["_id"]}) == before
                assert (await api.post(endpoint, json={**body, "transaction_id": "different"}, headers=headers)).status_code == 404
                monkeypatch.setenv("POS_LIVE_CONNECTOR_COMPANY_ID", "other")
                assert (await api.post(endpoint, json=body, headers=headers)).status_code == 401
                monkeypatch.setenv("POS_LIVE_CONNECTOR_COMPANY_ID", "company")
                monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "0")
                assert (await api.post(endpoint, json=body, headers=headers)).status_code == 503
                monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "1")
                await db.pos_live_connectors.update_one({"_id": connector_id}, {"$set": {"status": "revoked"}})
                assert (await api.post(endpoint, json=body, headers=headers)).status_code == 401
                assert await db.payments.count_documents({}) == 0
        finally:
            await client.drop_database(db_name)
            client.close()

    asyncio.run(scenario())


def test_live_unverified_report_route_does_not_book_payments(monkeypatch):
    url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        os.environ.setdefault("MONGO_URL", url)
        os.environ.setdefault("DB_NAME", "test_unused_pos_live_report")
        os.environ.setdefault("JWT_SECRET", "test-only-pos-live-report-secret")
        import server
        import pos_payment_dispatch as dispatch

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        db_name = f"surirent_pos_live_report_{uuid.uuid4().hex}"
        db = client[db_name]
        monkeypatch.setattr(server, "db", db)
        token, connector_id = "A" * 43, str(uuid.uuid4())
        params = {"company_id": "company", "connector_id": connector_id, "obligation_kind": "invoice",
                  "obligation_id": "invoice-1", "amount_cents": 1025, "currency": "SRD"}
        monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "1")
        monkeypatch.setenv("POS_LIVE_CONNECTOR_COMPANY_ID", "company")
        monkeypatch.setenv("ENABLE_POS_LIVE_UNVERIFIED_REPORT", "1")
        try:
            await db.pos_live_connectors.insert_one({
                "_id": connector_id, "company_id": "company", "mode": "live", "status": "active",
                "device_hash": hashlib.sha256(token.encode()).hexdigest(),
            })
            operation = await dispatch.reserve(db, **params)
            identity = {field: operation[field] for field in (
                "company_id", "connector_id", "obligation_kind", "obligation_id", "transaction_id",
            )}
            body = {field: identity[field] for field in ("obligation_kind", "obligation_id", "transaction_id")}
            headers = {"Authorization": f"Bearer {token}"}
            endpoint = f"/api/pos-live-connectors/{connector_id}/operations/report"
            async with AsyncClient(transport=ASGITransport(app=server.app), base_url="https://test") as api:
                pending = {**body, "report": "unverified_terminal_pending"}
                assert (await api.post(endpoint, json=pending, headers=headers)).status_code == 409
                await dispatch.dispatch(db, **identity)
                assert (await api.post(endpoint, json=pending, headers={"Authorization": f"Bearer {'B' * 43}"})).status_code == 401
                assert (await api.post(endpoint, json={**pending, "transaction_id": "other"}, headers=headers)).status_code == 409
                reported = await api.post(endpoint, json=pending, headers=headers)
                assert reported.status_code == 200 and reported.json()["state"] == "dispatched"
                final = {**body, "report": "unverified_terminal_success"}
                review = await api.post(endpoint, json=final, headers=headers)
                assert review.status_code == 200 and review.json()["state"] == "review"
                assert review.json()["terminal_report"] == "unverified_terminal_success"
                assert (await api.post(endpoint, json=final, headers=headers)).json() == review.json()
                assert (await api.post(endpoint, json=pending, headers=headers)).status_code == 409
                assert token not in review.text and "device_hash" not in review.text
                monkeypatch.setenv("POS_LIVE_CONNECTOR_COMPANY_ID", "other")
                assert (await api.post(endpoint, json=final, headers=headers)).status_code == 401
                monkeypatch.setenv("POS_LIVE_CONNECTOR_COMPANY_ID", "company")
                await db.pos_live_connectors.update_one({"_id": connector_id}, {"$set": {"status": "revoked"}})
                assert (await api.post(endpoint, json=final, headers=headers)).status_code == 401
                assert await db.payments.count_documents({}) == 0
                assert await db.invoices.count_documents({}) == 0
        finally:
            await client.drop_database(db_name)
            client.close()

    asyncio.run(scenario())
