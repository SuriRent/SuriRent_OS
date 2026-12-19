import asyncio
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from httpx import ASGITransport, AsyncClient


class Connectors:
    def __init__(self, rows):
        self.rows = rows

    async def find_one(self, query, projection):
        assert projection == {"status": 1, "last_seen": 1}
        return next((row for row in self.rows if all(row.get(k) == v for k, v in query.items())), None)


def test_kiosk_status_is_scoped_read_only_and_requires_recent_heartbeat(monkeypatch):
    import server

    now = datetime(2026, 12, 20, tzinfo=timezone.utc)
    row = {"_id": "connector", "company_id": "company", "mode": "live", "status": "active",
           "last_seen": (now - timedelta(seconds=10)).isoformat(), "device_hash": "private"}
    rows = [row]
    monkeypatch.setattr(server, "db", SimpleNamespace(pos_live_connectors=Connectors(rows)))
    monkeypatch.setattr(server, "now_utc", lambda: now)
    monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "1")
    monkeypatch.setenv("POS_LIVE_CONNECTOR_COMPANY_ID", "company")
    session = {"company_id": "company"}
    path = "/api/kiosk/pos-live-connectors/connector/status"

    async def scenario():
        async with AsyncClient(transport=ASGITransport(app=server.app), base_url="https://test") as api:
            assert (await api.get(path)).status_code == 401
            monkeypatch.setitem(server.app.dependency_overrides, server.get_kiosk_session, lambda: session)
            before = deepcopy(row)
            result = await api.get(path)
            assert result.status_code == 200
            assert result.headers["cache-control"] == "no-store"
            assert result.json() == {"online": True, "fresh_for_ms": 20000}
            assert "private" not in result.text
            assert row == before
            assert (await api.get(path, headers={"Origin": "https://other.invalid"})).status_code == 403
            async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as insecure:
                assert (await insecure.get(path)).status_code == 400
            for status, last_seen in [
                ("active", (now - timedelta(seconds=30)).isoformat()),
                ("revoked", now.isoformat()),
            ]:
                row.update(status=status, last_seen=last_seen)
                assert (await api.get(path)).json() == {"online": False, "fresh_for_ms": 0}
            for last_seen in [(now + timedelta(seconds=1)).isoformat(), "invalid", 123]:
                row.update(status="active", last_seen=last_seen)
                assert (await api.get(path)).status_code == 409
            row["status"] = "invalid"
            assert (await api.get(path)).status_code == 409
            session["company_id"] = "other"
            monkeypatch.setenv("POS_LIVE_CONNECTOR_COMPANY_ID", "other")
            assert (await api.get(path)).status_code == 404
            monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "0")
            assert (await api.get(path)).status_code == 503

    asyncio.run(scenario())
