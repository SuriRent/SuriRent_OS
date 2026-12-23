"""Uni5Pay QR and payment links using each company's own merchant keys."""
from __future__ import annotations

import time
from decimal import Decimal
from typing import Callable, Literal, Optional
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import RedirectResponse
from pydantic import BaseModel, Field
from pymongo.errors import DuplicateKeyError
import direct_rent_attempts

from . import _deps, saas_uni5pay as provider
from .company_mope import _amount_to_cents
from settings_service import merge_section, reveal_section

router = APIRouter()
PAYMENT_METHODS = ("uni5pay_qr", "uni5pay_link")


async def _defer_status_checks(company_id: str, mode: str, error: provider.ProviderRateLimited):
    key = {"_id": {"company_id": company_id, "mode": mode}}
    update = {"$max": {"retry_after": time.time() + error.retry_seconds}}
    try:
        await _deps.db.uni5pay_status_cooldowns.update_one(key, update, upsert=True)
    except DuplicateKeyError:
        await _deps.db.uni5pay_status_cooldowns.update_one(key, update)


async def _verified_company_status(tx: dict, api_key: str) -> str:
    company_id, mode = tx["company_id"], tx["mode"]
    cooldown = await _deps.db.uni5pay_status_cooldowns.find_one(
        {"_id": {"company_id": company_id, "mode": mode}}, {"retry_after": 1},
    )
    remaining = (cooldown or {}).get("retry_after", 0) - time.time()
    if remaining > 0:
        raise provider.ProviderRateLimited("Uni5Pay heeft statuscontroles tijdelijk beperkt.", int(remaining) + 1)
    try:
        return await provider._verified_provider_status(tx, api_key)
    except provider.ProviderRateLimited as error:
        await _defer_status_checks(company_id, mode, error)
        raise


async def _admin(user: dict = Depends(_deps.get_current_user)) -> dict:
    cid = _deps.company_id_of(user)
    if user.get("role") not in ("admin", "owner", "superadmin") or not cid:
        raise HTTPException(403, "Alleen de beheerder kan Uni5Pay instellen")
    await _deps.require_plan_feature(cid, "allow_uni5pay", "Uni5Pay-betalingen")
    return user


async def _stored_config(cid: str) -> dict:
    doc = await _deps.db.company_settings.find_one(
        {"company_id": cid}, {"_id": 0, "uni5pay": 1},
    ) or {}
    return doc.get("uni5pay") or {}


async def _config(cid: str) -> dict:
    return reveal_section("uni5pay", await _stored_config(cid))


def _active(config: dict) -> dict:
    mode = config.get("mode") or "test"
    key = config.get(f"{mode}_api_key") or ""
    return {**config, "mode": mode, "api_key": key, "enabled": bool(config.get("enabled") and key)}


@router.get("/company/uni5pay-config")
async def get_config(user: dict = Depends(_admin)):
    config = await _config(_deps.company_id_of(user))
    return {
        "mode": config.get("mode") or "test",
        "enabled": bool(config.get("enabled")),
        **{
            f"{mode}_api_key_{suffix}": (
                bool(config.get(f"{mode}_api_key")) if suffix == "set"
                else provider._mask_key(config.get(f"{mode}_api_key"))
            )
            for mode in ("test", "live") for suffix in ("set", "masked")
        },
    }


@router.put("/company/uni5pay-config")
async def put_config(body: provider.Uni5PayConfigIn, user: dict = Depends(_admin)):
    cid = _deps.company_id_of(user)
    incoming = body.model_dump()
    for mode in ("test", "live"):
        field = f"{mode}_api_key"
        value = (incoming.get(field) or "").strip()
        if value and len(value) < 8:
            raise HTTPException(400, "De Uni5Pay API-key lijkt onvolledig.")
        incoming[field] = value or None
    stored = merge_section("uni5pay", await _stored_config(cid), incoming)
    config = reveal_section("uni5pay", stored)
    if body.enabled and not config.get(f"{body.mode}_api_key"):
        raise HTTPException(400, f"Vul eerst de {body.mode} Uni5Pay API-key in.")
    await _deps.db.company_settings.update_one(
        {"company_id": cid}, {"$set": {"company_id": cid, "uni5pay": stored}}, upsert=True,
    )
    return {"ok": True}


class PaymentRequestIn(BaseModel):
    amount: float = Field(gt=0)
    currency: Literal["SRD"] = "SRD"
    tenant_id: Optional[str] = None
    method: Literal["qr", "link"] = "qr"
    booking_intent: Optional[direct_rent_attempts.BookingIntent] = None


async def _create_request(
    body: PaymentRequestIn, cid: str, tenant_id: str, *, return_url: Optional[str] = None,
    tenant_portal: bool = False, deposit_checkout_id: Optional[str] = None,
    order_no: Optional[str] = None,
    before_provider_request: Optional[Callable[[], None]] = None,
) -> dict:
    await _deps.require_plan_feature(cid, "allow_uni5pay", "Uni5Pay-betalingen")
    config = _active(await _config(cid))
    if not config["enabled"]:
        raise HTTPException(400, "Uni5Pay-betalingen zijn niet ingeschakeld door de beheerder")
    tenant = await _deps.db.tenants.find_one(
        {"id": tenant_id, "company_id": cid}, {"_id": 0, "name": 1},
    )
    if not tenant:
        raise HTTPException(404, "Huurder niet gevonden")
    cents = _amount_to_cents(body.amount)
    origin = provider._public_origin("REACT_APP_BACKEND_URL", "APP_PUBLIC_URL", "PUBLIC_APP_URL")
    if origin.endswith("/api"):
        origin = origin[:-4]
    return_url = return_url or (
        f"{origin}/api/kiosk/uni5pay/return" + ("?portal=tenant" if tenant_portal else "")
    )
    order_no = order_no if order_no is not None else provider._merchant_order_no()
    payload = {
        "mchtOrderNo": order_no, "amount": f"{Decimal(cents) / 100:.2f}",
        "currency": provider.CURRENCY_CODE, "terminalId": "WEB",
        "url_success": return_url, "url_failure": return_url,
        "url_notify": f"{origin}/api/kiosk/uni5pay/notify",
    }
    payload["payment_desc"] = f"SuriRent {'borgbetaling' if deposit_checkout_id else 'huurbetaling'} - {tenant.get('name') or 'huurder'}"[:120]
    attempt_id = None
    if before_provider_request is not None:
        attempt_id = await direct_rent_attempts.start(
            _deps.db, provider="uni5pay", reference=order_no, company_id=cid, tenant_id=tenant_id,
            method=f"uni5pay_{body.method}", amount_cents=cents, currency="SRD",
            created_at=_deps.iso(_deps.now_utc()), mode=config["mode"], booking_intent=body.booking_intent,
        )
        before_provider_request()
    try:
        result = await provider._provider_post(
            "qrcode_online", config["api_key"], payload,
        )
    except provider.ProviderRateLimited as error:
        await _defer_status_checks(cid, config["mode"], error)
        raise
    link = result.get("paymentLink")
    try:
        parsed = urlsplit(str(link or ""))
    except ValueError:
        raise HTTPException(502, "Uni5Pay gaf geen geldige betaallink terug.")
    if (parsed.scheme != "https" or parsed.hostname != "payment.uni5pay.sr"
            or parsed.username or parsed.password or not result.get("id")):
        raise HTTPException(502, "Uni5Pay gaf geen geldige betaallink terug.")
    now = _deps.iso(_deps.now_utc())
    tx = {
        "id": _deps.new_id(), "company_id": cid, "tenant_id": tenant_id,
        "mcht_order_no": order_no, "ext_order_no": result.get("extOrderNo"),
        "payment_link_id": result.get("id"), "payment_link": link,
        "qr_image": None,
        "method": body.method, "provider_method": "link", "mode": config["mode"], "status": "pending",
        "original_amount": payload["amount"], "amount_cents": cents, "currency": "SRD",
        "booked_amount_cents": 0, "created_at": now, "updated_at": now,
        **({"deposit_checkout_id": deposit_checkout_id} if deposit_checkout_id else {}),
        **({"direct_rent_attempt_id": attempt_id} if attempt_id is not None else {}),
    }
    await direct_rent_attempts.store_transaction(
        _deps.db.kiosk_uni5pay_payments, tx, durable=attempt_id is not None,
    )
    if attempt_id is not None:
        await direct_rent_attempts.finish(
            _deps.db, attempt_id=attempt_id, company_id=cid, tenant_id=tenant_id,
            transaction_id=tx["id"], updated_at=_deps.iso(_deps.now_utc()),
        )
    if body.method == "qr":
        try:
            content, deep_link = await provider._hosted_payment_qr(link)
        except HTTPException as error:
            qr_fields = {"qr_error": str(error.detail)}
        else:
            qr_fields = {"qr_image": provider._qr_image_data(content), "deep_link": deep_link}
        tx.update(qr_fields)
        await _deps.db.kiosk_uni5pay_payments.update_one(
            {"id": tx["id"], "company_id": cid}, {"$set": qr_fields},
        )
    return _summary(tx)


def _summary(tx: dict) -> dict:
    return {key: tx.get(key) for key in (
        "id", "status", "method", "mode", "original_amount", "currency", "qr_image", "payment_link",
        "deep_link", "qr_error",
    )}


async def _refresh(tx: dict) -> dict:
    previous_status = tx["status"]
    retry_direct = (
        tx.get("direct_rent_attempt_id")
        and previous_status in {"failed", "cancelled"}
    )
    if previous_status != "pending" and not retry_direct:
        return tx
    config = await _config(tx["company_id"])
    key = config.get(f'{tx["mode"]}_api_key')
    if not key:
        raise HTTPException(502, "De Uni5Pay API-key voor deze betaling is niet meer beschikbaar.")
    # Keep the cashier's QR booking method separate from provider verification.
    verification_tx = {**tx, "method": tx.get("provider_method", tx["method"])}
    status = await _verified_company_status(verification_tx, key)
    if status != previous_status:
        updated = await _deps.db.kiosk_uni5pay_payments.update_one(
            {"id": tx["id"], "company_id": tx["company_id"], "status": previous_status},
            {"$set": {"status": status, "updated_at": _deps.iso(_deps.now_utc())}},
        )
        if not updated.matched_count:
            current = await _deps.db.kiosk_uni5pay_payments.find_one(
                {"id": tx["id"], "company_id": tx["company_id"]}, {"_id": 0},
            )
            if not current:
                raise HTTPException(502, "De Uni5Pay-betaalstatus vereist controle.")
            return current
        tx["status"] = status
    return tx


async def _get_payment(payment_id: str, cid: str, tenant_id: Optional[str] = None) -> dict:
    query = {"id": payment_id, "company_id": cid}
    if tenant_id is not None:
        query["tenant_id"] = tenant_id
    tx = await _deps.db.kiosk_uni5pay_payments.find_one(query, {"_id": 0})
    if not tx:
        raise HTTPException(404, "Uni5Pay-betaling niet gevonden")
    return await _refresh(tx)


async def consume_uni5pay_payment(
    payment_id: Optional[str], *, method: str, company_id: str, tenant_id: str,
    amount: float, currency: str, before_consume=None,
) -> None:
    if method not in PAYMENT_METHODS:
        if payment_id:
            raise HTTPException(400, "Ongeldige combinatie van methode en Uni5Pay-betaling")
        return
    if not payment_id:
        raise HTTPException(400, "Uni5Pay vereist een voltooide betaling")
    tx = await _get_payment(payment_id, company_id, tenant_id)
    if tx.get("deposit_checkout_id"):
        raise HTTPException(409, "Deze betaling is bestemd voor een borg.")
    if tx["status"] != "paid":
        raise HTTPException(400, "Uni5Pay-betaling is nog niet voltooid")
    if currency != tx["currency"] or method != f'uni5pay_{tx["method"]}':
        raise HTTPException(400, "Valuta of methode komt niet overeen met de Uni5Pay-betaling")
    cents = _amount_to_cents(amount)
    if before_consume:
        await before_consume()
    updated = await _deps.db.kiosk_uni5pay_payments.find_one_and_update(
        {"id": payment_id, "company_id": company_id, "tenant_id": tenant_id, "status": "paid",
         "booked_amount_cents": {"$lte": tx["amount_cents"] - cents}},
        {"$inc": {"booked_amount_cents": cents}},
    )
    if not updated:
        raise HTTPException(409, "Het volledige Uni5Pay-bedrag is al verwerkt")


@router.get("/kiosk/uni5pay/config")
async def kiosk_config(session: dict = Depends(_deps.get_kiosk_session)):
    cid = session["company_id"]
    if not await _deps.company_has_plan_feature(cid, "allow_uni5pay"):
        return {"enabled": False, "methods": [], "hosted_qr_supported": True}
    config = _active(await _config(cid))
    return {"enabled": config["enabled"], "mode": config["mode"], "hosted_qr_supported": True,
            "methods": ["qr", "link"] if config["enabled"] else []}


@router.post("/kiosk/uni5pay/request")
async def kiosk_request(body: PaymentRequestIn, session: dict = Depends(_deps.get_kiosk_session)):
    if not body.tenant_id:
        raise HTTPException(400, "Huurder ontbreekt")
    from .rent_checkout import _start_direct_provider
    return await _start_direct_provider(
        session["company_id"], body.tenant_id, "uni5pay",
        lambda mark: _create_request(body, session["company_id"], body.tenant_id, before_provider_request=mark),
    )


@router.get("/kiosk/uni5pay/status/{payment_id}")
async def kiosk_status(payment_id: str, session: dict = Depends(_deps.get_kiosk_session)):
    return _summary(await _get_payment(payment_id, session["company_id"]))


@router.post("/kiosk/uni5pay/qr/{payment_id}")
async def kiosk_retry_qr(payment_id: str, session: dict = Depends(_deps.get_kiosk_session)):
    tx = await _get_payment(payment_id, session["company_id"])
    if tx.get("method") != "qr":
        raise HTTPException(409, "Deze betaling is niet beschikbaar voor een QR-code.")
    return await provider._retry_transaction_qr(
        tx, _deps.db.kiosk_uni5pay_payments, {"id": payment_id, "company_id": session["company_id"]},
    )


@router.post("/tenant-portal/uni5pay/request")
async def tenant_request(body: PaymentRequestIn, tenant: dict = Depends(_deps.get_tenant_session)):
    from .rent_checkout import _start_direct_provider
    return await _start_direct_provider(
        tenant["company_id"], tenant["id"], "uni5pay",
        lambda mark: _create_request(
            body, tenant["company_id"], tenant["id"], tenant_portal=True, before_provider_request=mark,
        ),
    )


@router.get("/tenant-portal/uni5pay/status/{payment_id}")
async def tenant_status(payment_id: str, tenant: dict = Depends(_deps.get_tenant_session)):
    return _summary(await _get_payment(payment_id, tenant["company_id"], tenant["id"]))


@router.post("/tenant-portal/uni5pay/qr/{payment_id}")
async def tenant_retry_qr(payment_id: str, tenant: dict = Depends(_deps.get_tenant_session)):
    tx = await _get_payment(payment_id, tenant["company_id"], tenant["id"])
    if tx.get("method") != "qr":
        raise HTTPException(409, "Deze betaling is niet beschikbaar voor een QR-code.")
    return await provider._retry_transaction_qr(
        tx, _deps.db.kiosk_uni5pay_payments,
        {"id": payment_id, "company_id": tenant["company_id"], "tenant_id": tenant["id"]},
    )


@router.get("/kiosk/uni5pay/return", response_class=RedirectResponse)
async def payment_return(portal: Literal["kiosk", "tenant"] = "kiosk"):
    path = "/kiosk/huurder" if portal == "tenant" else "/kiosk"
    return RedirectResponse(
        f"{path}?uni5pay_return=1", status_code=303,
        headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"},
    )


@router.post("/kiosk/uni5pay/notify")
async def notify(request: Request):
    try:
        payload = await request.json()
    except ValueError:
        raise HTTPException(400, "Ongeldige Uni5Pay-notificatie")
    if not isinstance(payload, dict):
        raise HTTPException(400, "Ongeldige Uni5Pay-notificatie")
    order_no = str(payload.get("mchtOrderNo") or "")
    if order_no and str(payload.get("status", "")).upper() == "PAID":
        tx = await _deps.db.kiosk_uni5pay_payments.find_one(
            {"mcht_order_no": order_no}, {"_id": 0},
        )
        if tx:
            await _refresh(tx)
        else:
            await direct_rent_attempts.record_unverified_uni5pay_notice(_deps.db, order_no)
    return {"ok": True}
