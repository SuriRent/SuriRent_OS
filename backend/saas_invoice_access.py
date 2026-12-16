"""Short-lived, invoice-only capabilities for links embedded in SaaS invoices."""
import hashlib
import hmac
import os
import re
from datetime import datetime, timedelta, timezone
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


def invoice_payment_url(invoice_id: str, company_id: str) -> str:
    if not re.fullmatch(r"[a-zA-Z0-9_-]+", invoice_id):
        raise ValueError("Ongeldig factuurnummer voor de betaallink")
    app_url = (os.environ.get("APP_PUBLIC_URL") or "https://app.surirent.sr").rstrip("/")
    parsed = urlsplit(app_url)
    if (parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username or parsed.password
            or parsed.query or parsed.fragment or parsed.path not in ("", "/")
            or (parsed.scheme != "https" and parsed.hostname not in ("localhost", "127.0.0.1"))):
        raise ValueError("APP_PUBLIC_URL moet een geldige publieke HTTPS-oorsprong zijn")
    return f"{app_url}/saas/factuur-betalen/{invoice_id}#{make_invoice_token(invoice_id, company_id)}"


def decode_invoice_token(token: str) -> dict:
    payload = jwt.decode(token, _key(), algorithms=["HS256"],
                         options={"require": ["type", "invoice_id", "company_id", "iat", "exp"]})
    if (payload["type"] != "saas_invoice_checkout"
            or not isinstance(payload["invoice_id"], str)
            or not isinstance(payload["company_id"], str)
            or not payload["invoice_id"] or not payload["company_id"]):
        raise jwt.InvalidTokenError("Invalid invoice capability")
    return payload
