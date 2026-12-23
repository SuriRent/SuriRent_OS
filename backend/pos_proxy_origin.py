"""Verify the public origin of POS requests behind the Coolify proxy chain."""

import asyncio
import os
import socket
from urllib.parse import urlsplit

from starlette.requests import Request


_POS_PATHS = (
    "/api/settings/pos-live-connectors",
    "/api/kiosk/pos-live-connectors",
    "/api/pos-live-connectors",
)
_POS_EXACT_PATHS = frozenset({
    "/api/settings/pos-live-invoice-reservations/cancel",
})


async def public_origin(request):
    if request.url.scheme == "https":
        return str(request.base_url).rstrip("/")
    if os.environ.get("POS_TRUSTED_COOLIFY_PROXY") != "1":
        return None
    if request.headers.get("x-pos-forwarded-proto") != "https" or not request.client:
        return None
    edge = request.headers.get("x-pos-edge-address", "")
    if not edge:
        return None

    try:
        configured = urlsplit(os.environ.get("APP_PUBLIC_URL", ""))
        configured.port
    except ValueError:
        return None
    if (configured.scheme != "https" or not configured.hostname or configured.username or configured.password
            or configured.path not in ("", "/") or configured.query or configured.fragment
            or request.headers.get("host", "").lower() != configured.netloc.lower()):
        return None

    try:
        loop = asyncio.get_running_loop()
        web_addresses, edge_addresses = await asyncio.wait_for(
            asyncio.gather(
                loop.getaddrinfo("web", None, type=socket.SOCK_STREAM),
                loop.getaddrinfo("coolify-proxy", None, type=socket.SOCK_STREAM),
            ),
            timeout=1,
        )
    except (OSError, asyncio.TimeoutError):
        return None
    web_ips = {address[4][0] for address in web_addresses}
    edge_ips = {address[4][0] for address in edge_addresses}
    if not web_ips or not edge_ips or web_ips & edge_ips:
        return None
    if request.client.host not in web_ips or edge not in edge_ips:
        return None
    return f"https://{configured.netloc}"


class TrustedPosProxyMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if (scope["type"] == "http" and scope["scheme"] == "http"
                and (scope["path"] in _POS_EXACT_PATHS
                     or any(scope["path"] == path or scope["path"].startswith(path + "/") for path in _POS_PATHS))
                and await public_origin(Request(scope))):
            scope = {**scope, "scheme": "https"}
        await self.app(scope, receive, send)
