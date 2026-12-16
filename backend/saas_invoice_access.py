"""Short-lived, invoice-only capabilities for links embedded in SaaS invoices."""
import hashlib
import hmac
import os
import re
import base64
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from urllib.parse import urlsplit

import jwt


def _key():
    secret = os.environ.get("JWT_SECRET")
    if not secret:
        raise RuntimeError("JWT_SECRET is required for invoice payment links")
    return hmac.new(secret.encode(), b"saas-invoice-checkout-v1", hashlib.sha256).digest()


def make_invoice_token(invoice_id: str, company_id: str) -> str:
    if not invoice_id or not company_id:
        raise ValueError("Factuur en bedrijf zijn verplicht voor een betaallink")
    now = datetime.now(timezone.utc)
    return jwt.encode({
        "type": "saas_invoice_checkout",
        "invoice_id": invoice_id,
        "company_id": company_id,
        "iat": now,
        "exp": now + timedelta(days=180),
    }, _key(), algorithm="HS256")


def _invoice_url(invoice_id: str, token: str) -> str:
    if not re.fullmatch(r"[a-zA-Z0-9_-]+", invoice_id):
        raise ValueError("Ongeldig factuurnummer voor de betaallink")
    app_url = (os.environ.get("APP_PUBLIC_URL") or "https://app.surirent.sr").rstrip("/")
    parsed = urlsplit(app_url)
    if (parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username or parsed.password
            or parsed.query or parsed.fragment or parsed.path not in ("", "/")
            or (parsed.scheme != "https" and parsed.hostname not in ("localhost", "127.0.0.1"))):
        raise ValueError("APP_PUBLIC_URL moet een geldige publieke HTTPS-oorsprong zijn")
    return f"{app_url}/saas/factuur-betalen/{invoice_id}#{token}"


def invoice_payment_url(invoice_id: str, company_id: str) -> str:
    return _invoice_url(invoice_id, make_invoice_token(invoice_id, company_id))


def _sms_signature(invoice_id: str, company_id: str, expires: str) -> str:
    message = f"sms-v1\0{invoice_id}\0{company_id}\0{expires}".encode()
    signature = hmac.new(_key(), message, hashlib.sha256).digest()[:16]
    return base64.urlsafe_b64encode(signature).rstrip(b"=").decode()


def invoice_sms_payment_url(invoice_id: str, company_id: str) -> str:
    if not invoice_id or not company_id:
        raise ValueError("Factuur en bedrijf zijn verplicht voor een betaallink")
    expires = format(int((datetime.now(timezone.utc) + timedelta(days=180)).timestamp()), "x")
    token = f"s1.{expires}.{_sms_signature(invoice_id, company_id, expires)}"
    return _invoice_url(invoice_id, token)


def verify_invoice_sms_token(token: str, invoice_id: str, company_id: str) -> None:
    match = re.fullmatch(r"s1\.([0-9a-f]{1,16})\.([A-Za-z0-9_-]{22})", token)
    if not match:
        raise jwt.InvalidTokenError("Invalid invoice capability")
    expires, signature = match.groups()
    expected = _sms_signature(invoice_id, company_id, expires)
    if not hmac.compare_digest(signature, expected) or int(expires, 16) <= int(datetime.now(timezone.utc).timestamp()):
        raise jwt.InvalidTokenError("Invalid or expired invoice capability")


def invoice_is_payable(invoice: dict | None) -> bool:
    if not invoice or invoice.get("status") not in {"open", "overdue"} or invoice.get("merged_into_invoice_id"):
        return False
    try:
        balance = invoice.get("balance_due")
        if balance is None:
            balance = Decimal(str(invoice.get("amount") or 0)) - Decimal(str(invoice.get("paid_amount") or 0))
        balance = Decimal(str(balance))
        return balance.is_finite() and balance > 0
    except (InvalidOperation, ValueError, TypeError):
        return False


def decode_invoice_token(token: str) -> dict:
    payload = jwt.decode(token, _key(), algorithms=["HS256"],
                         options={"require": ["type", "invoice_id", "company_id", "iat", "exp"]})
    if (payload["type"] != "saas_invoice_checkout"
            or not isinstance(payload["invoice_id"], str)
            or not isinstance(payload["company_id"], str)
            or not payload["invoice_id"] or not payload["company_id"]):
        raise jwt.InvalidTokenError("Invalid invoice capability")
    return payload
