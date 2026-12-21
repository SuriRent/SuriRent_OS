"""Uni5Pay+ payments for SaaS invoices."""
from __future__ import annotations

import base64
import io
import math
import os
import re
import secrets
import time
from decimal import Decimal, InvalidOperation
from datetime import timezone
from email.utils import parsedate_to_datetime
from html.parser import HTMLParser
from typing import Optional
from urllib.parse import parse_qsl, parse_qs, urlencode, urlsplit, urlunsplit

import httpx
import qrcode
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field

from . import _deps
from .saas_stripe import _inv_summary, _invoice_operation, _mark_paid, _protect_invoices, _resolve_invoices
from settings_service import MASK, merge_section, reveal_section

router = APIRouter()

SAAS_SETTINGS_ID = "_saas_settings"
API_BASE = "https://payment.uni5pay.sr"
CURRENCY_CODE = "968"


async def _stored_config() -> dict:
    doc = await _deps.db.saas_settings.find_one(
        {"id": SAAS_SETTINGS_ID}, {"_id": 0, "uni5pay": 1},
    ) or {}
    return doc.get("uni5pay") or {}


async def _config() -> dict:
    return reveal_section("saas_uni5pay", await _stored_config())


async def _active_config() -> dict:
    config = await _config()
    mode = config.get("mode") or "test"
    api_key = config.get("live_api_key" if mode == "live" else "test_api_key") or ""
    return {**config, "mode": mode, "api_key": api_key,
            "enabled": bool(config.get("enabled") and api_key)}


def _mask_key(value: Optional[str]) -> str:
    if not value:
        return ""
    return f"{value[:4]}…{value[-4:]}" if len(value) > 10 else "••••"


class Uni5PayConfigIn(BaseModel):
    mode: str = Field(pattern="^(test|live)$")
    enabled: bool = False
    test_api_key: Optional[str] = Field(default=None, max_length=256)
    live_api_key: Optional[str] = Field(default=None, max_length=256)


class Uni5PayCreateIn(BaseModel):
    invoice_id: Optional[str] = None
    invoice_ids: Optional[list[str]] = None
    all_open: bool = False
    method: str = Field(default="link", pattern="^(link|qr)$")
    return_to: Optional[str] = Field(default=None, max_length=160)
    display_qr: bool = False


@router.get("/superadmin/uni5pay-config")
async def get_uni5pay_config(user: dict = Depends(_deps.require_role("superadmin"))):
    config = await _config()
    return {
        "mode": config.get("mode") or "test",
        "enabled": bool(config.get("enabled")),
        "test_api_key_set": bool(config.get("test_api_key")),
        "test_api_key_masked": _mask_key(config.get("test_api_key")),
        "live_api_key_set": bool(config.get("live_api_key")),
        "live_api_key_masked": _mask_key(config.get("live_api_key")),
    }


@router.get("/superadmin/uni5pay-health")
async def uni5pay_health(response: Response, user: dict = Depends(_deps.require_role("superadmin"))):
    response.headers["Cache-Control"] = "no-store"
    config = await _config()
    mode = config.get("mode") or "test"
    if not config.get("enabled"):
        return {"status": "disabled", "mode": mode}
    if not config.get(f"{mode}_api_key"):
        return {"status": "not_configured", "mode": mode}
    try:
        async with httpx.AsyncClient(timeout=5.0, follow_redirects=False) as client:
            result = await client.get(f"{API_BASE}/")
    except httpx.RequestError:
        return {"status": "unavailable", "mode": mode}
    return {"status": "reachable" if result.is_success else "unavailable", "mode": mode}


@router.put("/superadmin/uni5pay-config")
async def put_uni5pay_config(body: Uni5PayConfigIn, user: dict = Depends(_deps.require_role("superadmin"))):
    stored = await _stored_config()
    incoming = body.model_dump()
    for field in ("test_api_key", "live_api_key"):
        value = (incoming.get(field) or "").strip()
        if value and len(value) < 8:
            raise HTTPException(400, "De Uni5Pay API-key lijkt onvolledig.")
        incoming[field] = value or None

    updated = merge_section("saas_uni5pay", stored, incoming)
    config = reveal_section("saas_uni5pay", updated)
    if body.mode == "live" and body.enabled and not config.get("live_api_key"):
        raise HTTPException(400, "Vul eerst de live Uni5Pay API-key in.")

    await _deps.db.saas_settings.update_one(
        {"id": SAAS_SETTINGS_ID},
        {"$set": {"id": SAAS_SETTINGS_ID, "uni5pay": updated,
                  "updated_at": _deps.iso(_deps.now_utc()), "updated_by": user.get("email")}},
        upsert=True,
    )
    return {"ok": True}


@router.get("/saas-uni5pay/public-config")
async def public_config():
    config = await _active_config()
    return {"enabled": config["enabled"], "mode": config["mode"], "currency": "SRD",
            "methods": ["link"] if config["enabled"] else [], "hosted_qr_supported": True}


def _public_origin(*names: str) -> str:
    value = next((os.environ.get(name, "").strip() for name in names if os.environ.get(name, "").strip()), "")
    parsed = urlsplit(value)
    if (parsed.scheme not in ("https", "http") or not parsed.netloc
            or parsed.username or parsed.password or parsed.query or parsed.fragment):
        raise HTTPException(500, "De publieke URL voor Uni5Pay is niet correct ingesteld.")
    if parsed.scheme != "https" and parsed.hostname not in ("localhost", "127.0.0.1"):
        raise HTTPException(500, "Uni5Pay vereist een publieke HTTPS-URL.")
    return value.rstrip("/")


def _safe_return_path(value: Optional[str]) -> str:
    if not value:
        return "/admin/mijn_abonnement"
    parsed = urlsplit(value)
    registration_path = re.fullmatch(r"/saas/registration-payment/[A-Za-z0-9_-]+", parsed.path)
    invoice_checkout_path = re.fullmatch(r"/saas/factuur-betalen/[A-Za-z0-9_-]+", parsed.path)
    if (registration_path or invoice_checkout_path) and not (parsed.scheme or parsed.netloc or parsed.query or parsed.fragment):
        return parsed.path
    kiosk_path = re.fullmatch(r"/(?:(?:c/)?[A-Za-z0-9_-]+/)?kiosk/?", parsed.path)
    kiosk_invoice = parse_qs(parsed.query).get("subscription_checkout", [])
    if (kiosk_path and not (parsed.scheme or parsed.netloc) and len(kiosk_invoice) == 1
            and re.fullmatch(r"[A-Za-z0-9_-]+", kiosk_invoice[0])):
        return value
    if (parsed.scheme or parsed.netloc or not parsed.path.startswith("/admin/")
            or ".." in parsed.path or parsed.path.startswith("//")):
        return "/admin/mijn_abonnement"
    return parsed.path + (f"#{parsed.fragment}" if parsed.fragment else "")


def _callback_urls(transaction_id: str, return_to: Optional[str]) -> tuple[str, str, str]:
    app_origin = _public_origin("APP_PUBLIC_URL", "PUBLIC_APP_URL", "REACT_APP_BACKEND_URL")
    backend_origin = _public_origin("REACT_APP_BACKEND_URL", "APP_PUBLIC_URL", "PUBLIC_APP_URL")
    if backend_origin.endswith("/api"):
        backend_origin = backend_origin[:-4]
    return_path = _safe_return_path(return_to)
    parsed_return = urlsplit(return_path)
    if parse_qs(parsed_return.query).get("subscription_checkout"):
        params = dict(parse_qsl(parsed_return.query))
        params.update(provider="uni5pay", transaction_id=transaction_id)
        success_path = urlunsplit(("", "", parsed_return.path, urlencode({
            **params, "provider_return": "success",
        }), parsed_return.fragment))
        failure_path = urlunsplit(("", "", parsed_return.path, urlencode({
            **params, "provider_return": "failure",
        }), parsed_return.fragment))
        return (
            f"{app_origin}{success_path}",
            f"{app_origin}{failure_path}",
            f"{backend_origin}/api/saas-uni5pay/notify",
        )
    if return_path.startswith(("/saas/registration-payment/", "/saas/factuur-betalen/")):
        success_params = urlencode({"provider": "uni5pay", "transaction_id": transaction_id, "provider_return": "success"})
        failure_params = urlencode({"provider": "uni5pay", "transaction_id": transaction_id, "provider_return": "failure"})
        return (
            f"{app_origin}{return_path}?{success_params}",
            f"{app_origin}{return_path}?{failure_params}",
            f"{backend_origin}/api/saas-uni5pay/notify",
        )
    return (
        f"{app_origin}/saas/uni5pay/{transaction_id}?{urlencode({'transaction_id': transaction_id, 'back': return_path, 'provider_return': 'success'})}",
        f"{app_origin}/saas/uni5pay/{transaction_id}?{urlencode({'transaction_id': transaction_id, 'back': return_path, 'provider_return': 'failure'})}",
        f"{backend_origin}/api/saas-uni5pay/notify",
    )


def _invoice_balance(invoice: dict) -> Decimal:
    if invoice.get("balance_due") is not None:
        return Decimal(str(invoice["balance_due"]))
    amount = Decimal(str(invoice.get("amount") or 0))
    paid = Decimal(str(invoice.get("paid_amount") or 0))
    return amount - paid


def _payment_amount(invoices: list[dict]) -> Decimal:
    if any((invoice.get("currency") or "SRD").upper() != "SRD" for invoice in invoices):
        raise HTTPException(400, "Uni5Pay+ ondersteunt hier alleen facturen in SRD.")
    try:
        balances = [_invoice_balance(invoice) for invoice in invoices]
        total = sum(balances, Decimal("0"))
        rounded = total.quantize(Decimal("0.01"))
    except (InvalidOperation, ValueError, TypeError):
        raise HTTPException(400, "Het factuurbedrag is ongeldig.")
    if any(not balance.is_finite() or balance < 0 for balance in balances) or not total.is_finite() or total <= 0 or total != rounded:
        raise HTTPException(400, "Het factuurbedrag moet positief zijn en maximaal twee decimalen hebben.")
    return rounded


class ProviderUnavailable(HTTPException):
    pass


class ProviderRateLimited(ProviderUnavailable):
    def __init__(self, detail: str, retry_seconds: int = 60):
        super().__init__(502, detail)
        self.retry_seconds = retry_seconds


def _retry_after_seconds(value: str) -> int:
    value = value.strip()
    if re.fullmatch(r"[0-9]{1,9}", value):
        seconds = int(value)
    else:
        try:
            date = parsedate_to_datetime(value)
            if date.tzinfo is None:
                date = date.replace(tzinfo=timezone.utc)
            seconds = math.ceil(date.timestamp() - time.time())
        except (ValueError, TypeError, OverflowError, OSError):
            seconds = 60
    return max(60, min(seconds, 3600))


def _merchant_order_no() -> str:
    return f"{int(time.time() * 1000)}{secrets.randbelow(1_000_000):06d}"


async def _provider_post(path: str, api_key: str, payload: dict) -> dict:
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(30.0, connect=5.0), follow_redirects=False) as client:
            response = await client.post(
                f"{API_BASE}/v1/{path}",
                headers={"apiKey": api_key, "Accept": "application/json"},
                data=payload,
            )
    except httpx.TimeoutException as error:
        raise ProviderUnavailable(502, "Uni5Pay reageert niet op tijd. De betaalstatus kan later opnieuw worden gecontroleerd.") from error
    except httpx.RequestError as error:
        raise ProviderUnavailable(502, "Uni5Pay is momenteel niet bereikbaar.") from error

    try:
        result = response.json()
    except ValueError:
        result = None

    if response.status_code in (401, 403):
        raise HTTPException(502, "Uni5Pay heeft de API-key geweigerd. Controleer de gekozen modus en sleutel.")
    if not response.is_success:
        message = result.get("rspMsg") if isinstance(result, dict) else None
        if isinstance(message, str) and message.strip():
            detail = f"Uni5Pay antwoordde met HTTP {response.status_code}: {message.strip()[:120]}"
        else:
            detail = f"Uni5Pay antwoordde met HTTP {response.status_code}."
        if response.status_code == 429:
            retry_after = str(getattr(response, "headers", {}).get("Retry-After", "")).strip()
            raise ProviderRateLimited(detail, _retry_after_seconds(retry_after))
        if response.status_code >= 500:
            raise ProviderUnavailable(502, detail)
        raise HTTPException(502, detail)
    if result is None:
        raise HTTPException(502, "Uni5Pay gaf een ongeldig antwoord terug.")
    if not isinstance(result, dict):
        raise HTTPException(502, "Uni5Pay gaf een ongeldig antwoord terug.")
    if str(result.get("rspCode", "")) != "00":
        message = str(result.get("rspMsg") or "verzoek afgewezen")[:120]
        raise HTTPException(502, f"Uni5Pay: {message}")
    return result


def _verify_amount(result: dict, tx: dict, amount_key: Optional[str] = None) -> bool:
    try:
        amount = Decimal(str(result.get("amount")))
        expected = Decimal(str(tx.get("original_amount")))
    except (InvalidOperation, ValueError, TypeError):
        return False
    if not amount_key:
        return amount.is_finite() and amount == expected and str(result.get("currency")) == CURRENCY_CODE
    tx_reference_key = {"extOrderNo": "ext_order_no"}.get(amount_key, amount_key)
    return (
        amount.is_finite()
        and amount == expected
        and str(result.get("currency")) == CURRENCY_CODE
        and str(result.get(amount_key, "")) == str(tx.get(tx_reference_key, ""))
    )


def _qr_image_data(qr_content: Optional[str]) -> Optional[str]:
    if not qr_content:
        return None
    image = qrcode.make(qr_content)
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode("ascii")


class _HostedQrParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.links: set[str] = set()

    def handle_starttag(self, tag, attrs):
        if tag == "a":
            href = dict(attrs).get("href") or ""
            if href.startswith("uni5pay+://payment?"):
                self.links.add(href)


def _qr_from_hosted_html(html: str) -> tuple[str, str]:
    parser = _HostedQrParser()
    parser.feed(html)
    if len(parser.links) == 1:
        deep_link = next(iter(parser.links))
        values = parse_qs(urlsplit(deep_link).query).get("qrcode") or []
        if len(values) == 1 and values[0].startswith("000201") and len(values[0]) <= 4096:
            return values[0], deep_link
    raise HTTPException(502, "De Uni5Pay-betaalpagina bevat geen eenduidige QR-code.")


async def _hosted_payment_qr(payment_link: str) -> tuple[str, str]:
    parsed = urlsplit(payment_link)
    if parsed.scheme != "https" or parsed.netloc not in {"payment.uni5pay.sr", "payment.uni5pay.sr:443"}:
        raise HTTPException(502, "Uni5Pay gaf geen geldige betaalpagina voor de QR-code terug.")
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(35.0, connect=5.0), follow_redirects=False) as client:
            async with client.stream("GET", payment_link, headers={"Accept": "text/html"}) as response:
                if not response.is_success or "text/html" not in response.headers.get("content-type", "").lower():
                    raise HTTPException(502, "De Uni5Pay-betaalpagina kon niet worden gelezen voor de QR-code.")
                content = bytearray()
                async for chunk in response.aiter_bytes():
                    content.extend(chunk)
                    if len(content) > 524288:
                        raise HTTPException(502, "De Uni5Pay-betaalpagina is te groot om de QR-code te lezen.")
    except httpx.RequestError:
        raise HTTPException(502, "Uni5Pay is niet bereikbaar om de QR-code op te halen.")
    try:
        return _qr_from_hosted_html(content.decode("utf-8"))
    except UnicodeDecodeError:
        raise HTTPException(502, "De Uni5Pay-betaalpagina is niet leesbaar voor de QR-code.")


async def _retry_transaction_qr(tx: dict, collection, query: dict) -> dict:
    if tx.get("status") != "pending" or not tx.get("payment_link"):
        raise HTTPException(409, "Deze betaling is niet meer beschikbaar voor een QR-code.")
    if tx.get("qr_image"):
        return {"qr_image": tx["qr_image"], "deep_link": tx.get("deep_link")}
    content, deep_link = await _hosted_payment_qr(tx["payment_link"])
    fields = {"qr_image": _qr_image_data(content), "deep_link": deep_link, "qr_error": None}
    result = await collection.update_one({**query, "status": "pending"}, {"$set": fields})
    if not result.matched_count:
        raise HTTPException(409, "Deze betaling is niet meer beschikbaar voor een QR-code.")
    return fields


async def _verified_provider_status(tx: dict, api_key: str) -> str:
    if tx.get("method") == "link":
        result = await _provider_post("transaction_verify_link", api_key, {"id": tx["payment_link_id"]})
        valid_reference = str(result.get("id", "")) == str(tx.get("payment_link_id", ""))
        valid_amount = _verify_amount(result, tx)
    else:
        result = await _provider_post("transaction_verify", api_key, {
            "extOrderNo": tx["ext_order_no"],
            "amount": f'{Decimal(str(tx["original_amount"])):.2f}',
            "currency": CURRENCY_CODE,
        })
        # A status-only QR reply is sufficient for pending, never for booking.
        if not any(field in result for field in ("extOrderNo", "amount", "currency")):
            status = str(result.get("status", "")).upper()
            if status == "PENDING":
                return "pending"
            if status == "PAID":
                raise HTTPException(
                    502,
                    "Uni5Pay meldt deze betaling als betaald, maar de transactiegegevens "
                    "voor de controle ontbreken. Betaal niet opnieuw en neem contact op met support.",
                )
        valid_reference = _verify_amount(result, tx, "extOrderNo")
        valid_amount = valid_reference

    if not valid_reference or not valid_amount:
        raise HTTPException(502, "Uni5Pay bevestigde de verwachte transactiegegevens niet.")

    status = str(result.get("status", "")).upper()
    if status in {"PAID", "PENDING", "FAILED", "CANCELLED", "CANCELED"}:
        return "cancelled" if status in {"CANCELLED", "CANCELED"} else status.lower()
    return tx.get("status") or "pending"


async def _verify_and_mark_paid(tx: dict) -> str:
    config = await _config()
    api_key = config.get("live_api_key" if tx.get("mode") == "live" else "test_api_key") or ""
    if not api_key:
        raise HTTPException(502, "De Uni5Pay API-key voor deze betaling is niet meer beschikbaar.")
    status = await _verified_provider_status(tx, api_key)
    if status == "paid":
        await _mark_paid(tx["mcht_order_no"], provider="uni5pay")
        return "paid"
    if status in {"failed", "cancelled"}:
        final_status = status
        await _deps.db.saas_uni5pay_transactions.update_one(
            {"mcht_order_no": tx["mcht_order_no"], "status": "pending"},
            {"$set": {"status": final_status, "updated_at": _deps.iso(_deps.now_utc())}},
        )
        return final_status
    return tx.get("status") or "pending"


@router.post("/saas-uni5pay/create-payment")
async def create_payment(body: Uni5PayCreateIn, user: dict = Depends(_deps.get_current_user)):
    if body.method == "qr":
        raise HTTPException(400, "Uni5Pay QR is uitgeschakeld. Kies de Uni5Pay-betaallink.")
    invoices = await _resolve_invoices(body, user)
    async with _invoice_operation(invoices):
        return await _create_invoice_payment(body, user, invoices)


async def _create_invoice_payment(body: Uni5PayCreateIn, user: dict, invoices: list[dict]):
    amount = _payment_amount(invoices)
    config = await _active_config()
    if not config["enabled"]:
        raise HTTPException(400, "Uni5Pay+ is nog niet geactiveerd.")

    transaction_id = _deps.new_id()
    merchant_order_no = _merchant_order_no()
    return_to = body.return_to
    if return_to and return_to.startswith("/saas/registration-payment/"):
        expected = f"/saas/registration-payment/{invoices[0]['id']}" if len(invoices) == 1 else ""
        if return_to != expected:
            raise HTTPException(400, "De registratie-factuur komt niet overeen met de betaling.")
    if return_to and return_to.startswith("/saas/factuur-betalen/"):
        expected = f"/saas/factuur-betalen/{invoices[0]['id']}" if len(invoices) == 1 else ""
        if return_to != expected:
            raise HTTPException(400, "De factuur komt niet overeen met de betaling.")
    if return_to and parse_qs(urlsplit(return_to).query).get("subscription_checkout"):
        kiosk_invoice = parse_qs(urlsplit(return_to).query)["subscription_checkout"]
        if (_safe_return_path(return_to) != return_to or len(invoices) != 1
                or kiosk_invoice != [invoices[0]["id"]]):
            raise HTTPException(400, "De kiosk-factuur komt niet overeen met de betaling.")
    app_success, app_failure, notify_url = _callback_urls(transaction_id, return_to)
    amount_text = f"{amount:.2f}"
    invoice_ids = [invoice["id"] for invoice in invoices]
    invoice_label = ", ".join(
        (invoice.get("invoice_number") or invoice["id"][:8].upper()) for invoice in invoices[:5]
    )
    request_data = {
        "mchtOrderNo": merchant_order_no,
        "amount": amount_text,
        "currency": CURRENCY_CODE,
        "terminalId": "WEB",
        "url_success": app_success,
        "url_failure": app_failure,
        "url_notify": notify_url,
    }
    if body.method == "link":
        request_data["payment_desc"] = f"SuriRent abonnement {invoice_label}"[:1024]

    await _protect_invoices(invoices)
    result = await _provider_post("qrcode_online" if body.method == "link" else "qrcode_get",
                                  config["api_key"], request_data)
    payment_link = result.get("paymentLink") if body.method == "link" else None
    payment_link_id = result.get("id") if body.method == "link" else None
    qr_content = result.get("qrCode") if body.method == "qr" else None
    ext_order_no = result.get("extOrderNo")

    if body.method == "link":
        parsed_link = urlsplit(str(payment_link or ""))
        if (parsed_link.scheme != "https" or parsed_link.hostname != "payment.uni5pay.sr"
                or not payment_link_id):
            raise HTTPException(502, "Uni5Pay gaf geen geldige betaallink terug.")
    elif not qr_content or not ext_order_no:
        raise HTTPException(502, "Uni5Pay gaf geen geldige QR-code terug.")
    qr_image = _qr_image_data(qr_content) if body.method == "qr" else None

    now = _deps.iso(_deps.now_utc())
    tx = {
        "id": transaction_id,
        "mcht_order_no": merchant_order_no,
        "ext_order_no": ext_order_no,
        "payment_link_id": payment_link_id,
        "payment_link": payment_link,
        "qr_image": qr_image,
        "deep_link": result.get("deepLink") if body.method == "qr" else None,
        "company_id": invoices[0].get("company_id"),
        "invoice_id": invoice_ids[0],
        "invoice_ids": invoice_ids,
        "invoice_amounts": {
            invoice["id"]: str(_invoice_balance(invoice)) for invoice in invoices
        },
        "original_amount": str(amount),
        "original_currency": "SRD",
        "currency": "SRD",
        "method": body.method,
        "mode": config["mode"],
        "status": "pending",
        "created_by": user.get("email"),
        "created_at": now,
        "updated_at": now,
    }
    await _deps.db.saas_uni5pay_transactions.insert_one(tx)

    qr_error = None
    if body.display_qr and body.method == "link":
        # Show the hosted QR but keep verification through transaction_verify_link.
        try:
            hosted_content, deep_link = await _hosted_payment_qr(payment_link)
        except HTTPException as error:
            qr_error = str(error.detail)
        else:
            qr_image = _qr_image_data(hosted_content)
            tx.update(qr_image=qr_image, deep_link=deep_link)
            await _deps.db.saas_uni5pay_transactions.update_one(
                {"id": transaction_id}, {"$set": {"qr_image": qr_image, "deep_link": deep_link}},
            )

    total = sum((Decimal(str(value)) for value in tx["invoice_amounts"].values()), Decimal("0"))
    return {
        "transaction_id": transaction_id,
        "merchant_order_no": merchant_order_no,
        "payment_link": payment_link,
        "deep_link": tx.get("deep_link"),
        "qr_image": qr_image,
        "qr_error": qr_error,
        "amount": str(amount),
        "currency": "SRD",
        "method": body.method,
        "mode": config["mode"],
        "invoice": _inv_summary(invoices[0]),
        "invoices": [_inv_summary(invoice) for invoice in invoices],
        "total_amount": str(total),
    }


@router.get("/saas-uni5pay/payment-status/{transaction_id}")
async def payment_status(transaction_id: str, user: dict = Depends(_deps.get_current_user)):
    tx = await _deps.db.saas_uni5pay_transactions.find_one({"id": transaction_id}, {"_id": 0})
    if not tx:
        raise HTTPException(404, "Betaling niet gevonden.")
    if user.get("role") != "superadmin" and tx.get("company_id") != _deps.company_id_of(user):
        raise HTTPException(404, "Betaling niet gevonden.")
    status = tx.get("status") or "pending"
    if status == "pending":
        last_check = tx.get("last_verified_at")
        if not last_check or time.time() - float(last_check) >= 4:
            await _deps.db.saas_uni5pay_transactions.update_one(
                {"id": transaction_id, "status": "pending"},
                {"$set": {"last_verified_at": time.time()}},
            )
            status = await _verify_and_mark_paid(tx)
    tx = await _deps.db.saas_uni5pay_transactions.find_one({"id": transaction_id}, {"_id": 0})
    if not tx:
        raise HTTPException(404, "Betaling niet gevonden.")
    invoices = await _deps.db.subscription_invoices.find(
        {"id": {"$in": tx.get("invoice_ids") or [tx["invoice_id"]]}}, {"_id": 0},
    ).to_list(100)
    return {
        "transaction_id": transaction_id,
        "status": status,
        "method": tx.get("method"),
        "amount": tx.get("original_amount"),
        "currency": tx.get("currency"),
        "qr_image": tx.get("qr_image"),
        "deep_link": tx.get("deep_link"),
        "payment_link": tx.get("payment_link"),
        "invoice_ids": tx.get("invoice_ids") or [tx["invoice_id"]],
        "invoices": [_inv_summary(invoice) for invoice in invoices],
    }


@router.post("/saas-uni5pay/payment-qr/{transaction_id}")
async def retry_payment_qr(transaction_id: str, user: dict = Depends(_deps.get_current_user)):
    collection = _deps.db.saas_uni5pay_transactions
    tx = await collection.find_one({"id": transaction_id}, {"_id": 0})
    if not tx or (user.get("role") != "superadmin" and tx.get("company_id") != _deps.company_id_of(user)):
        raise HTTPException(404, "Betaling niet gevonden.")
    if tx.get("method") != "link":
        raise HTTPException(409, "Deze betaling is niet beschikbaar voor een QR-code.")
    if tx.get("status") == "pending":
        status = await _verify_and_mark_paid(tx)
        if status != "pending":
            raise HTTPException(409, "Deze betaling is niet meer beschikbaar voor een QR-code.")
    return await _retry_transaction_qr(tx, collection, {"id": transaction_id})


@router.post("/saas-uni5pay/notify")
async def uni5pay_notify(request: Request):
    try:
        payload = await request.json()
    except ValueError:
        raise HTTPException(400, "Ongeldige Uni5Pay-notificatie.")
    if not isinstance(payload, dict):
        raise HTTPException(400, "Ongeldige Uni5Pay-notificatie.")
    merchant_order_no = str(payload.get("mchtOrderNo") or "")
    if not merchant_order_no or str(payload.get("status", "")).upper() != "PAID":
        return {"ok": True}

    tx = await _deps.db.saas_uni5pay_transactions.find_one(
        {"mcht_order_no": merchant_order_no, "status": "pending"}, {"_id": 0},
    )
    if not tx:
        return {"ok": True}
    await _verify_and_mark_paid(tx)
    return {"ok": True}
