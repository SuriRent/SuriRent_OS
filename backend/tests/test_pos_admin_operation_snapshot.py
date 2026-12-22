import asyncio
from copy import deepcopy

import pytest
from fastapi import HTTPException
from httpx import ASGITransport, AsyncClient

import pos_payment_dispatch as dispatch


class Cursor:
    def __init__(self, rows):
        self.rows = rows

    def sort(self, key, direction):
        self.rows.sort(key=lambda row: row[key], reverse=direction < 0)
        return self

    def limit(self, limit):
        self.rows = self.rows[:limit]
        return self

    async def to_list(self, limit):
        return self.rows[:limit]


class Collection:
    def __init__(self, rows):
        self.rows = rows

    async def find_one(self, query, projection):
        return next((row for row in self.rows if all(row.get(k) == v for k, v in query.items())), None)

    def find(self, query, projection):
        def matches(row):
            return all(row.get(key) > value["$gt"] if isinstance(value, dict) and "$gt" in value
                       else row.get(key) == value for key, value in query.items())
        return Cursor([
            {key: value for key, value in row.items() if projection.get(key)}
            for row in self.rows if matches(row)
        ])


def test_admin_snapshot_is_scoped_bounded_read_only_and_available_after_revocation(monkeypatch):
    import server
    from types import SimpleNamespace

    connector = {"_id": "connector", "company_id": "company", "mode": "live", "status": "revoked"}
    rows = [{
        "_id": dispatch._key("company", "invoice", f"invoice-{index}"),
        "company_id": "company", "connector_id": "connector", "mode": "live",
        "obligation_kind": "invoice", "obligation_id": f"invoice-{index}",
        "transaction_id": f"transaction-{index}", "amount_cents": 1000, "currency": "SRD",
        "state": "review", "device_hash": "never-return-this",
    } for index in range(51)]
    rows.append({**rows[0], "_id": "other", "company_id": "other"})
    before = deepcopy(rows)
    db = SimpleNamespace(pos_live_connectors=Collection([connector]), pos_terminal_operations=Collection(rows))
    monkeypatch.setattr(server, "db", db)
    monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "0")
    user = {"id": "admin", "active_company_id": "company", "role": "admin"}
    path = "/api/settings/pos-live-connectors/connector/operations"

    async def scenario():
        async with AsyncClient(transport=ASGITransport(app=server.app), base_url="https://test") as api:
            assert (await api.get(path)).status_code == 401
            monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user, lambda: user)
            user["role"] = "boekhouder"
            assert (await api.get(path)).status_code == 403
            user["role"] = "admin"
            assert (await api.get(path, headers={"Origin": "https://attacker.example"})).status_code == 403
            response = await api.get(path)
            assert response.status_code == 200
            assert response.headers["cache-control"] == "no-store"
            assert len(response.json()["operations"]) == 50
            assert response.json()["truncated"] is True
            cursor = response.json()["next_cursor"]
            second = await api.get(path, params={"after": cursor})
            assert second.status_code == 200 and second.json()["truncated"] is False
            assert second.json()["next_cursor"] is None and len(second.json()["operations"]) == 1
            assert {item["transaction_id"] for item in response.json()["operations"]}.isdisjoint(
                item["transaction_id"] for item in second.json()["operations"]
            )
            assert (await api.get(path, params={"after": "invalid"})).status_code == 400
            assert "device_hash" not in response.text
            assert "never-return-this" not in response.text
            user["active_company_id"] = "other"
            assert (await api.get(path)).status_code == 404
            user["active_company_id"] = "company"
            async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as insecure:
                assert (await insecure.get(path)).status_code == 400
            rows[0]["state"] = "unknown"
            assert (await api.get(path)).status_code == 409
            rows[0]["state"] = "review"
            first, second = sorted(rows[:51], key=lambda row: row["_id"])[:2]
            old_id = second["transaction_id"]
            second["transaction_id"] = first["transaction_id"]
            assert (await api.get(path)).status_code == 409
            second["transaction_id"] = old_id
        assert rows == before

    asyncio.run(scenario())


def test_admin_snapshot_preserves_manual_review_payment_link_and_rejects_bad_reference():
    from types import SimpleNamespace

    row = {
        "_id": dispatch._key("company", "invoice", "invoice-1"),
        "company_id": "company", "connector_id": "connector", "mode": "live",
        "obligation_kind": "invoice", "obligation_id": "invoice-1",
        "transaction_id": "txn-1", "amount_cents": 10000, "currency": "SRD",
        "state": "review", "terminal_report": "unverified_terminal_success",
        "manual_review_payment_id": "payment-1",
    }
    db = SimpleNamespace(
        pos_live_connectors=Collection([{"_id": "connector", "company_id": "company", "mode": "live"}]),
        pos_terminal_operations=Collection([row]),
    )

    async def scenario():
        result = await dispatch.admin_operation_snapshot(db, company_id="company", connector_id="connector")
        assert result["operations"][0]["manual_review_payment_id"] == "payment-1"
        row["manual_review_payment_id"] = "invalid/reference"
        with pytest.raises(HTTPException) as error:
            await dispatch.admin_operation_snapshot(db, company_id="company", connector_id="connector")
        assert error.value.status_code == 409

    asyncio.run(scenario())
