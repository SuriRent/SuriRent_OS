import asyncio
import os
import re
import uuid
from datetime import timedelta

import pytest
from httpx import ASGITransport, AsyncClient
from motor.motor_asyncio import AsyncIOMotorClient


def test_pos_connector_registration_is_scoped_single_use_and_revocable(monkeypatch):
    url = os.environ.get("TEST_MONGO_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        os.environ.setdefault("MONGO_URL", url)
        os.environ.setdefault("DB_NAME", "test_unused_pos_connector")
        os.environ.setdefault("JWT_SECRET", "test-only-pos-connector-secret")
        import server

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        db_name = f"surirent_pos_connector_{uuid.uuid4().hex}"
        db = client[db_name]
        monkeypatch.setattr(server, "db", db)
        user = {"id": "admin", "company_id": "company", "active_company_id": "company", "role": "admin"}
        try:
            async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as api:
                path = "/api/settings/pos-connectors"
                assert (await api.post(path, json={"name": "Kassa"})).status_code == 401
                monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user, lambda: user)
                monkeypatch.delenv("ENABLE_POS_CONNECTOR", raising=False)
                monkeypatch.setenv("POS_CONNECTOR_COMPANY_ID", "company")
                availability = await api.get(f"{path}/availability")
                assert availability.json() == {"enabled": False}
                assert availability.headers["cache-control"] == "no-store"
                assert (await api.post(path, json={"name": "Kassa"})).status_code == 503
                monkeypatch.setenv("ENABLE_POS_CONNECTOR", "1")
                assert (await api.get(f"{path}/availability")).json() == {"enabled": True}
                assert (await api.post(path, json={"name": "   "})).status_code == 400
                user["active_company_id"] = "other"
                assert (await api.get(f"{path}/availability")).json() == {"enabled": False}
                assert (await api.post(path, json={"name": "Kassa"})).status_code == 503
                user["active_company_id"] = "company"
                user["staff"] = True
                assert (await api.get(f"{path}/availability")).status_code == 403
                assert (await api.post(path, json={"name": "Kassa"})).status_code == 403
                user.pop("staff")
                user["original_user_id"] = "support"
                assert (await api.get(f"{path}/availability")).status_code == 403
                assert (await api.post(path, json={"name": "Kassa"})).status_code == 403
                user.pop("original_user_id")
                user["role"] = "boekhouder"
                assert (await api.get(f"{path}/availability")).status_code == 403
                assert (await api.post(path, json={"name": "Kassa"})).status_code == 403
                user["role"] = "admin"

                created = await api.post(path, json={"name": " Kassa "})
                assert created.status_code == 200 and created.headers["cache-control"] == "no-store"
                item = created.json()
                assert item["name"] == "Kassa"
                connector_id, token = item["id"], item["enrollment_token"]
                stored = await db.pos_connectors.find_one({"_id": connector_id})
                assert stored["enrollment_hash"] == server._hash_device_token(token)
                assert token not in str(stored)
                listing = await api.get(path)
                assert listing.json()[0]["status"] == "pending"
                assert listing.json()[0]["online"] is False
                assert listing.json()[0]["simulation_job"] is None
                assert token not in listing.text and "hash" not in listing.text
                user["active_company_id"] = "other"
                assert (await api.get(path)).json() == []
                assert (await api.post(f"{path}/{connector_id}/revoke")).status_code == 404
                user["active_company_id"] = "company"

                enroll = f"/api/pos-connectors/{connector_id}/enroll"
                assert (await api.post(enroll)).status_code == 401
                assert (await api.post(enroll, headers={"Authorization": "Bearer " + "x" * 43})).status_code == 401
                headers = {"Authorization": f"Bearer {token}"}
                responses = await asyncio.gather(api.post(enroll, headers=headers), api.post(enroll, headers=headers))
                assert sorted(response.status_code for response in responses) == [200, 401]
                result = next(response for response in responses if response.status_code == 200)
                assert result.headers["cache-control"] == "no-store"
                device_token = result.json()["device_token"]
                stored = await db.pos_connectors.find_one({"_id": connector_id})
                assert stored["status"] == "active" and "enrollment_hash" not in stored
                assert stored["device_hash"] == server._hash_device_token(device_token)
                assert token not in str(stored) and device_token not in str(stored)

                heartbeat = f"/api/pos-connectors/{connector_id}/heartbeat"
                assert (await api.post(heartbeat, headers=headers)).status_code == 401
                device_headers = {"Authorization": f"Bearer {device_token}"}
                history_path = f"{path}/{connector_id}/simulation-review-history"
                empty_history = await api.get(history_path)
                assert empty_history.status_code == 200 and empty_history.headers["cache-control"] == "no-store"
                assert empty_history.json() == {"connector_id": connector_id, "entries": []}
                release_code_path = f"{path}/{connector_id}/local-release-code"
                release_path = f"/api/pos-connectors/{connector_id}/release-local"
                assert (await api.post(release_code_path)).status_code == 409
                beat = await api.post(heartbeat, headers=device_headers)
                assert beat.status_code == 200 and beat.headers["cache-control"] == "no-store"
                assert (await api.get(path)).json()[0]["online"] is True
                await db.pos_connectors.update_one(
                    {"_id": connector_id}, {"$set": {"last_seen": server.iso(server.now_utc() - timedelta(seconds=60))}},
                )
                assert (await api.get(path)).json()[0]["online"] is False
                assert (await api.post(heartbeat, headers=device_headers)).status_code == 200

                job_path = f"{path}/{connector_id}/simulation-jobs"
                created_job = await api.post(job_path)
                assert created_job.status_code == 200
                job = created_job.json()
                assert job["mode"] == "simulation" and job["state"] == "queued"
                assert (await api.get(path)).json()[0]["simulation_job"] == {
                    "id": job["id"], "mode": "simulation", "state": "queued",
                }
                assert (await api.post(job_path)).status_code == 409
                user["active_company_id"] = "other"
                assert (await api.get(f"{path}/{connector_id}/simulation-job")).status_code == 404
                user["active_company_id"] = "company"
                claim_path = f"/api/pos-connectors/{connector_id}/simulation-jobs/claim"
                assert (await api.post(claim_path, headers=headers)).status_code == 401
                claims = await asyncio.gather(
                    api.post(claim_path, headers=device_headers), api.post(claim_path, headers=device_headers),
                )
                assert all(response.status_code == 200 for response in claims)
                claimed_jobs = [response.json()["job"] for response in claims]
                assert sum(item is not None for item in claimed_jobs) == 1
                assert next(item for item in claimed_jobs if item)["id"] == job["id"]
                assert sum(response.json()["blocked"] for response in claims) == 1
                assert (await api.post(claim_path, headers=device_headers)).json() == {"job": None, "blocked": True}
                assert (await api.post(job_path)).status_code == 409
                status = (await api.get(f"{path}/{connector_id}/simulation-job")).json()["job"]
                assert status["state"] == "dispatched"
                result_path = f"/api/pos-connectors/{connector_id}/simulation-jobs/{job['id']}/result"
                assert (await api.post(result_path, headers=device_headers, json={"status": "paid"})).status_code == 422
                assert (await api.post(result_path, headers=device_headers, json={"status": "simulated_success"})).status_code == 200
                assert (await api.post(result_path, headers=device_headers, json={"status": "simulated_success"})).status_code == 200
                assert (await api.post(result_path, headers=device_headers, json={"status": "review"})).status_code == 409
                new_job = (await api.post(job_path)).json()
                assert new_job["id"] != job["id"]
                assert (await api.post(claim_path, headers=device_headers)).json()["job"]["id"] == new_job["id"]
                result_path = f"/api/pos-connectors/{connector_id}/simulation-jobs/{new_job['id']}/result"
                resolve_path = f"{path}/{connector_id}/simulation-jobs/{new_job['id']}/resolve-review"
                confirmation = {"confirmation": "simulation_only"}
                assert (await api.post(resolve_path, json=confirmation)).status_code == 409
                assert (await api.post(resolve_path, json={"confirmation": "paid"})).status_code == 422
                assert (await api.post(result_path, headers=device_headers, json={"status": "review"})).status_code == 200
                assert (await api.post(job_path)).status_code == 409
                assert (await api.post(claim_path, headers=device_headers)).json() == {"job": None, "blocked": True}
                user["active_company_id"] = "other"
                assert (await api.post(resolve_path, json=confirmation)).status_code == 503
                user["active_company_id"] = "company"
                assert (await api.post(resolve_path, json=confirmation)).json() == {"status": "review_resolved"}
                assert (await api.post(resolve_path, json=confirmation)).status_code == 200
                assert (await api.post(claim_path, headers=device_headers)).json() == {"job": None, "blocked": False}
                history = (await db.pos_connectors.find_one({"_id": connector_id}))["simulation_review_history"]
                assert len(history) == 1 and history[0]["job_id"] == new_job["id"]
                assert history[0]["resolved_by"] == "admin" and history[0]["outcome"] == "closed_without_payment"
                response = await api.get(history_path)
                assert response.json() == {"connector_id": connector_id, "entries": history}
                assert token not in response.text and device_token not in response.text
                user["role"] = "boekhouder"
                assert (await api.get(history_path)).status_code == 403
                user["role"] = "admin"
                user["active_company_id"] = "other"
                monkeypatch.setenv("POS_CONNECTOR_COMPANY_ID", "other")
                assert (await api.get(history_path)).status_code == 404
                monkeypatch.setenv("POS_CONNECTOR_COMPANY_ID", "company")
                user["active_company_id"] = "company"
                assert (await api.post(job_path)).status_code == 200
                assert (await api.post(result_path, headers=device_headers, json={"status": "simulated_success"})).status_code == 409
                assert len((await db.pos_connectors.find_one({"_id": connector_id}))["simulation_review_history"]) == 1
                await db.pos_connectors.update_one(
                    {"_id": connector_id}, {"$set": {"simulation_job.state": "unexpected"}},
                )
                assert (await api.post(claim_path, headers=device_headers)).json() == {"job": None, "blocked": True}

                monkeypatch.delenv("ENABLE_POS_CONNECTOR")
                assert (await api.post(heartbeat, headers=device_headers)).status_code == 503
                assert (await api.get(history_path)).status_code == 503
                assert (await api.post(f"{path}/{connector_id}/revoke")).status_code == 200
                monkeypatch.setenv("ENABLE_POS_CONNECTOR", "1")
                assert (await api.post(heartbeat, headers=device_headers)).status_code == 401
                assert (await api.get(history_path)).json()["entries"] == history
                assert (await api.post(claim_path, headers=device_headers)).status_code == 401
                assert (await api.post(release_path, headers=device_headers)).status_code == 401
                user["active_company_id"] = "other"
                assert (await api.post(release_code_path)).status_code == 503
                monkeypatch.setenv("POS_CONNECTOR_COMPANY_ID", "other")
                assert (await api.post(release_code_path)).status_code == 409
                monkeypatch.setenv("POS_CONNECTOR_COMPANY_ID", "company")
                user["active_company_id"] = "company"
                user["role"] = "boekhouder"
                assert (await api.post(release_code_path)).status_code == 403
                user["role"] = "admin"
                issued = await api.post(release_code_path)
                assert issued.status_code == 200 and issued.headers["cache-control"] == "no-store"
                release_token = issued.json()["release_token"]
                stored = await db.pos_connectors.find_one({"_id": connector_id})
                assert stored["local_release_hash"] == server._hash_device_token(release_token)
                assert release_token not in str(stored)
                await db.pos_connectors.update_one(
                    {"_id": connector_id}, {"$set": {"local_release_expires": server.now_utc() - timedelta(seconds=1)}},
                )
                assert (await api.post(release_path, headers={"Authorization": f"Bearer {release_token}"})).status_code == 401
                rotated = (await api.post(release_code_path)).json()["release_token"]
                assert (await api.post(release_path, headers={"Authorization": f"Bearer {release_token}"})).status_code == 401
                release_headers = {"Authorization": f"Bearer {rotated}"}
                assert (await api.post(f"/api/pos-connectors/{uuid.uuid4()}/release-local", headers=release_headers)).status_code == 401
                releases = await asyncio.gather(
                    api.post(release_path, headers=release_headers), api.post(release_path, headers=release_headers),
                )
                assert sorted(response.status_code for response in releases) == [200, 401]
                assert next(response for response in releases if response.status_code == 200).json() == {"status": "release_approved"}
                assert "local_release_hash" not in await db.pos_connectors.find_one({"_id": connector_id})

                entries = [
                    {"job_id": str(index), "resolved_at": server.iso(server.now_utc()),
                     "resolved_by": "admin", "outcome": "closed_without_payment", "private": "do-not-return"}
                    for index in range(101)
                ]
                await db.pos_connectors.update_one(
                    {"_id": connector_id}, {"$set": {"simulation_review_history": entries}},
                )
                limited_history = (await api.get(history_path)).json()["entries"]
                assert len(limited_history) == 100
                assert limited_history[0]["job_id"] == "100" and limited_history[-1]["job_id"] == "1"
                assert "private" not in limited_history[0]

                expired = (await api.post(path, json={"name": "Verlopen"})).json()
                await db.pos_connectors.update_one(
                    {"_id": expired["id"]}, {"$set": {"enrollment_expires": server.now_utc() - timedelta(seconds=1)}},
                )
                assert (await api.post(
                    f"/api/pos-connectors/{expired['id']}/enroll",
                    headers={"Authorization": f"Bearer {expired['enrollment_token']}"},
                )).status_code == 401
                assert await db.payments.count_documents({}) == 0
        finally:
            monkeypatch.delitem(server.app.dependency_overrides, server.get_current_user, raising=False)
            await client.drop_database(db_name)
            client.close()

    asyncio.run(scenario())
