"""Client voor de POSMiddleware-terminalagent (HMAC-ondertekening, bedragen, antwoorden)."""
from __future__ import annotations

import base64
import hashlib
import hmac
import ipaddress
import json
import secrets
import time
from decimal import Decimal, InvalidOperation
from typing import Any, Optional
from urllib.parse import urlsplit

import httpx

FINAL_STATUSES = {"SUCCESS", "FAILED"}
# Alleen deze providervelden worden bewaard; nooit volledige PAN of PIN.
PROVIDER_FIELDS = (
    "rsp_code", "rsp_msg", "auth_code", "masked_pan", "issuer_name", "reference_no", "trace_no",
    "trans_time", "amount", "invoice_no", "card_entry_mode", "batch_no", "voucher_no",
)


class AgentError(Exception):
    """Agent gaf geen bruikbaar antwoord; `definitive` = de agent heeft het verzoek zeker niet uitgevoerd."""

    def __init__(self, message: str, *, status: Optional[int] = None, definitive: bool = False):
        super().__init__(message)
        self.status = status
        self.definitive = definitive


def validate_base_url(raw: str) -> str:
    value = (raw or "").strip().rstrip("/")
    parts = urlsplit(value)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise ValueError("Gebruik een adres zoals http://192.168.1.50:8080")
    if parts.username or parts.password or parts.query or parts.fragment or parts.path not in ("", "/"):
        raise ValueError("Geef alleen host en poort op, zonder pad of gegevens.")
    try:
        address = ipaddress.ip_address(parts.hostname)
    except ValueError:
        address = None
    if address and (address.is_link_local or address.is_multicast or address.is_unspecified or address.is_reserved):
        raise ValueError("Dit adres is niet toegestaan.")
    if parts.hostname.lower() in {"metadata.google.internal"}:
        raise ValueError("Dit adres is niet toegestaan.")
    return f"{parts.scheme}://{parts.netloc}"


def to_cents(value: Any) -> int:
    amount = Decimal(str(value)).quantize(Decimal("0.01"))
    return int(amount * 100)


def cents_to_amount(cents: int) -> float:
    return float(Decimal(cents) / 100)


def amount_matches(raw: Any, expected_cents: int) -> Optional[bool]:
    """Terminalbedrag kan als decimaal, centen of duizendsten terugkomen; None = niet opgegeven."""
    if raw in (None, ""):
        return None
    try:
        number = Decimal(str(raw).replace(",", "."))
    except InvalidOperation:
        return False
    expected = Decimal(expected_cents)
    return number * 100 == expected or number == expected or number == expected * 10


def sign_headers(client_id: str, secret: str, method: str, path: str, body: bytes) -> dict:
    ts = str(int(time.time()))
    nonce = secrets.token_hex(16)
    canonical = "\n".join([method.upper(), path, ts, nonce, hashlib.sha256(body).hexdigest()])
    sig = base64.b64encode(hmac.new(secret.encode(), canonical.encode(), hashlib.sha256).digest()).decode()
    return {"X-Pos-Client": client_id, "X-Pos-Ts": ts, "X-Pos-Nonce": nonce, "X-Pos-Sig": sig}


def provider_fields(payload: dict) -> dict:
    return {key: payload[key] for key in PROVIDER_FIELDS if payload.get(key) not in (None, "")}


def normalize_status(payload: dict, http_status: int) -> str:
    status = str(payload.get("status") or "").upper()
    if status in ("SUCCESS", "FAILED", "PENDING", "TIMEOUT"):
        return status
    if status in ("APPROVED", "OK", "COMPLETED"):
        return "SUCCESS"
    if status in ("DECLINED", "ERROR", "CANCELLED", "CANCELED"):
        return "FAILED"
    return "PENDING" if http_status == 202 else "TIMEOUT"


def build_request(method: str, path: str, creds: Optional[tuple[str, str]], body: Optional[dict]) -> tuple[bytes, dict]:
    raw = json.dumps(body, separators=(",", ":")).encode() if body is not None else b""
    headers = {"Accept": "application/json"}
    if raw:
        headers["Content-Type"] = "application/json"
    if creds:
        headers.update(sign_headers(creds[0], creds[1], method, path, raw))
    return raw, headers


async def call(
    base_url: str, method: str, path: str, *, creds: Optional[tuple[str, str]] = None,
    body: Optional[dict] = None, params: Optional[dict] = None, timeout: float = 15,
) -> tuple[int, dict]:
    raw, headers = build_request(method, path, creds, body)
    try:
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=False) as client:
            response = await client.request(method, base_url + path, content=raw or None, headers=headers, params=params)
    except httpx.HTTPError as error:
        raise AgentError("Terminal niet bereikbaar of antwoord uitgebleven.") from error
    try:
        payload = response.json()
    except ValueError:
        payload = {}
    return response.status_code, payload if isinstance(payload, dict) else {"data": payload}
