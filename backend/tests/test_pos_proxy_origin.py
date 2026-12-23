import asyncio
import socket
from types import SimpleNamespace
from unittest.mock import AsyncMock

from httpx import ASGITransport, AsyncClient
from starlette.requests import Request

from pos_proxy_origin import TrustedPosProxyMiddleware, public_origin


def run_scenario(coro):
    loop = asyncio.new_event_loop()
    try:
        loop.run_until_complete(coro)
    finally:
        loop.close()


def request(*, peer="172.16.4.5", edge="172.16.4.2", host="develop.example",
            proto="https", path="/api/settings/pos-live-connectors", scheme="http"):
    return Request({
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "GET",
        "scheme": scheme,
        "path": path,
        "raw_path": path.encode(),
        "query_string": b"",
        "root_path": "",
        "server": ("app", 8000),
        "client": (peer, 1234) if peer else None,
        "headers": [
            (b"host", host.encode()),
            (b"x-pos-edge-address", edge.encode()),
            (b"x-pos-forwarded-proto", proto.encode()),
        ],
    })


def test_proxy_requires_verified_hops_and_exact_https_origin(monkeypatch):
    async def scenario():
        loop = asyncio.get_running_loop()

        async def lookup(host, port, **kwargs):
            address = {"web": "172.16.4.5", "coolify-proxy": "172.16.4.2"}[host]
            return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", (address, 0))]

        monkeypatch.setattr(loop, "getaddrinfo", lookup)
        monkeypatch.setenv("APP_PUBLIC_URL", "https://develop.example")
        monkeypatch.delenv("POS_TRUSTED_COOLIFY_PROXY", raising=False)
        assert await public_origin(request()) is None
        monkeypatch.setenv("POS_TRUSTED_COOLIFY_PROXY", "1")
        assert await public_origin(request()) == "https://develop.example"
        assert await public_origin(request(peer="172.16.4.9")) is None
        assert await public_origin(request(peer="")) is None
        assert await public_origin(request(edge="172.16.4.9")) is None
        assert await public_origin(request(edge="")) is None
        assert await public_origin(request(proto="http")) is None
        assert await public_origin(request(host="other.example")) is None
        monkeypatch.setenv("APP_PUBLIC_URL", "https://develop.example/path")
        assert await public_origin(request()) is None
        monkeypatch.setenv("APP_PUBLIC_URL", "https://user@develop.example")
        assert await public_origin(request()) is None
        monkeypatch.setenv("APP_PUBLIC_URL", "https://develop.example")

        async def overlapping_lookup(host, port, **kwargs):
            return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("172.16.4.5", 0))]

        monkeypatch.setattr(loop, "getaddrinfo", overlapping_lookup)
        assert await public_origin(request(edge="172.16.4.5")) is None

        async def failed_lookup(*args, **kwargs):
            raise OSError("DNS unavailable")

        monkeypatch.setattr(loop, "getaddrinfo", failed_lookup)
        assert await public_origin(request()) is None
        assert await public_origin(request(scheme="https")) == "https://develop.example"

    run_scenario(scenario())


def test_middleware_only_changes_verified_pos_requests(monkeypatch):
    async def scenario():
        loop = asyncio.get_running_loop()

        async def lookup(host, port, **kwargs):
            address = {"web": "172.16.4.5", "coolify-proxy": "172.16.4.2"}[host]
            return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", (address, 0))]

        monkeypatch.setattr(loop, "getaddrinfo", lookup)
        monkeypatch.setenv("APP_PUBLIC_URL", "https://develop.example")
        monkeypatch.setenv("POS_TRUSTED_COOLIFY_PROXY", "1")
        seen = []

        async def app(scope, receive, send):
            seen.append(scope["scheme"])

        middleware = TrustedPosProxyMiddleware(app)
        cancel_path = "/api/settings/pos-live-invoice-reservations/cancel"
        for item in (request(), request(path=cancel_path), request(path=cancel_path, peer="172.16.4.9"),
                     request(path=cancel_path + "/other"), request(peer="172.16.4.9"),
                     request(path="/api/settings/other"),
                     request(path="/api/settings/pos-live-connectors-evil")):
            await middleware(item.scope, None, None)
        assert seen == ["https", "https", "http", "http", "http", "http", "http"]

    run_scenario(scenario())


def test_cancel_route_through_verified_proxy(monkeypatch):
    monkeypatch.setenv("MONGO_URL", "mongodb://127.0.0.1:27017")
    monkeypatch.setenv("DB_NAME", "pos_proxy_test")
    monkeypatch.setenv("JWT_SECRET", "test-only-pos-proxy")
    import server

    monkeypatch.setenv("APP_PUBLIC_URL", "https://develop.example")
    monkeypatch.setenv("POS_TRUSTED_COOLIFY_PROXY", "1")
    user = {"id": "admin", "active_company_id": "company", "role": "admin"}
    monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user, lambda: user)
    cancel = AsyncMock(return_value={"invoice_id": "invoice", "state": "cancelled_not_dispatchable"})
    monkeypatch.setattr(server.pos_payment_dispatch, "cancel_coordinated_invoice", cancel)

    async def scenario():
        loop = asyncio.get_running_loop()

        async def lookup(host, port, **kwargs):
            address = {"web": "172.16.4.5", "coolify-proxy": "172.16.4.2"}[host]
            return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", (address, 0))]

        monkeypatch.setattr(loop, "getaddrinfo", lookup)
        path = "/api/settings/pos-live-invoice-reservations/cancel"
        headers = {"Origin": "https://develop.example", "X-POS-Edge-Address": "172.16.4.2",
                   "X-POS-Forwarded-Proto": "https"}
        body = {"tenant_id": "tenant", "invoice_id": "invoice", "connector_id": "connector",
                "transaction_id": "transaction", "confirmation": "cancel_unissued_reservation"}
        async with AsyncClient(transport=ASGITransport(app=server.app, client=("172.16.4.5", 1234)),
                               base_url="http://develop.example") as api:
            response = await api.post(path, headers=headers, json=body)
            assert response.status_code == 200
            cancel.assert_awaited_once_with(
                server.db, company_id="company", tenant_id="tenant", invoice_id="invoice", actor_id="admin",
                expected_connector_id="connector", expected_transaction_id="transaction",
            )
            bad = {**headers, "X-POS-Edge-Address": "172.16.4.9"}
            assert (await api.post(path, headers=bad, json=body)).status_code != 200
            assert (await api.post(path, headers={**headers, "Origin": "https://other.example"},
                                   json=body)).status_code == 403
            assert cancel.await_count == 1
        async with AsyncClient(transport=ASGITransport(app=server.app, client=("172.16.4.9", 1234)),
                               base_url="http://develop.example") as api:
            assert (await api.post(path, headers=headers, json=body)).status_code != 200
            assert cancel.await_count == 1

    run_scenario(scenario())


def test_real_connector_route_through_verified_proxy(monkeypatch):
    monkeypatch.setenv("MONGO_URL", "mongodb://127.0.0.1:27017")
    monkeypatch.setenv("DB_NAME", "pos_proxy_test")
    monkeypatch.setenv("JWT_SECRET", "test-only-pos-proxy")
    import server

    monkeypatch.setenv("APP_PUBLIC_URL", "https://develop.example")
    monkeypatch.setenv("POS_TRUSTED_COOLIFY_PROXY", "1")
    monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "1")
    monkeypatch.setenv("POS_LIVE_CONNECTOR_COMPANY_ID", "company")
    monkeypatch.setattr(server, "db", SimpleNamespace(
        pos_live_connectors=SimpleNamespace(find_one=AsyncMock(return_value=None)),
    ))
    user = {"id": "admin", "active_company_id": "company", "role": "admin"}
    monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user, lambda: user)
    create = AsyncMock(return_value={"id": "connector", "enrollment_token": "test-token"})
    monkeypatch.setattr(server.pos_connector_registry, "create", create)

    async def scenario():
        loop = asyncio.get_running_loop()

        async def lookup(host, port, **kwargs):
            address = {"web": "172.16.4.5", "coolify-proxy": "172.16.4.2"}[host]
            return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", (address, 0))]

        monkeypatch.setattr(loop, "getaddrinfo", lookup)
        path = "/api/settings/pos-live-connectors"
        headers = {"Origin": "https://develop.example", "X-POS-Edge-Address": "172.16.4.2",
                   "X-POS-Forwarded-Proto": "https"}
        async with AsyncClient(transport=ASGITransport(app=server.app, client=("172.16.4.5", 1234)),
                               base_url="http://develop.example") as api:
            response = await api.get(path + "/availability", headers=headers)
            assert response.status_code == 200
            assert response.json() == {"enabled": True, "has_connectors": False}
            response = await api.post(path, headers=headers, json={"name": "Kassa"})
            assert response.status_code == 200
            create.assert_awaited_once()
            bad = {**headers, "X-POS-Edge-Address": "172.16.4.9"}
            assert (await api.post(path, headers=bad, json={"name": "Kassa"})).status_code != 200
            assert create.await_count == 1
        async with AsyncClient(transport=ASGITransport(app=server.app, client=("172.16.4.9", 1234)),
                               base_url="http://develop.example") as api:
            assert (await api.post(path, headers=headers, json={"name": "Kassa"})).status_code != 200
            assert create.await_count == 1

    run_scenario(scenario())
