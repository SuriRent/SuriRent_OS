"""Public, capability-scoped checkout for one subscription invoice."""
from decimal import Decimal, InvalidOperation

import jwt
from fastapi import APIRouter, Header, HTTPException, Response
from pydantic import BaseModel
from typing import Literal

from . import _deps, saas_mope, saas_stripe, saas_uni5pay
from saas_invoice_access import decode_invoice_token, verify_invoice_sms_token

router = APIRouter()


def _private(response: Response):
    response.headers["Cache-Control"] = "no-store"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["X-Robots-Tag"] = "noindex, nofollow"


async def _invoice(invoice_id: str, token: str):
    if token.startswith("s1."):
        invoice = await _deps.db.subscription_invoices.find_one({"id": invoice_id}, {"_id": 0})
        if not invoice:
            raise HTTPException(404, "Deze betaallink is ongeldig of verlopen.")
        try:
            verify_invoice_sms_token(token, invoice_id, invoice["company_id"])
        except jwt.InvalidTokenError:
            raise HTTPException(404, "Deze betaallink is ongeldig of verlopen.")
        return invoice
    try:
        payload = decode_invoice_token(token)
    except jwt.InvalidTokenError:
        raise HTTPException(404, "Deze betaallink is ongeldig of verlopen.")
    if payload["invoice_id"] != invoice_id:
        raise HTTPException(404, "Deze betaallink is ongeldig of verlopen.")
    invoice = await _deps.db.subscription_invoices.find_one(
        {"id": invoice_id, "company_id": payload["company_id"]}, {"_id": 0},
    )
    if not invoice:
        raise HTTPException(404, "Deze factuur is niet meer beschikbaar.")
    return invoice


def _open(invoice: dict):
    try:
        balance = saas_uni5pay._invoice_balance(invoice)
    except (InvalidOperation, ValueError, TypeError):
        raise HTTPException(409, "Het factuursaldo kan niet worden bepaald.")
    if (invoice.get("status") in {*saas_stripe.CLOSED_STATUSES, "archived"}
            or invoice.get("merged_into_invoice_id") or not balance.is_finite() or balance <= Decimal("0")):
        raise HTTPException(409, "Deze factuur staat niet meer open.")


def _guest(invoice):
    return {"role": "invoice_checkout", "active_company_id": invoice["company_id"], "email": "factuur-betaallink"}


@router.get("/public/saas-invoice-checkout/{invoice_id}")
async def summary(invoice_id: str, response: Response, x_invoice_token: str = Header(default="")):
    _private(response)
    invoice = await _invoice(invoice_id, x_invoice_token)
    keys = ("id", "invoice_number", "plan", "amount", "paid_amount", "balance_due", "currency",
            "status", "period_start", "period_end")
    return {"invoice": {key: invoice[key] for key in keys if key in invoice}}


class PaymentIn(BaseModel):
    provider: Literal["stripe", "uni5pay", "mope"]
    method: Literal["card", "ideal", "link"]
    display_qr: bool = False


@router.post("/public/saas-invoice-checkout/{invoice_id}/payment")
async def start_payment(invoice_id: str, body: PaymentIn, response: Response, x_invoice_token: str = Header(default="")):
    _private(response)
    invoice = await _invoice(invoice_id, x_invoice_token)
    async with saas_stripe._invoice_operation([invoice]):
        invoice = await _invoice(invoice_id, x_invoice_token)
        _open(invoice)
        user = _guest(invoice)
        if body.provider == "stripe" and body.method in {"card", "ideal"} and not body.display_qr:
            result = await saas_stripe._create_invoice_intent(
                saas_stripe.CreateIntentIn(invoice_id=invoice_id, method=body.method), user, [invoice],
            )
            result["can_save_card"] = False
            return result
        if body.provider == "uni5pay" and body.method == "link":
            return await saas_uni5pay._create_invoice_payment(
                saas_uni5pay.Uni5PayCreateIn(invoice_id=invoice_id, method="link",
                    display_qr=body.display_qr, return_to=f"/saas/factuur-betalen/{invoice_id}"),
                user, [invoice],
            )
        if body.provider == "mope" and body.method == "link" and not body.display_qr:
            return await saas_mope._create_invoice_payment(
                saas_mope.MopeCreateIn(invoice_id=invoice_id), user, invoice, guest_checkout=True,
            )
        raise HTTPException(400, "Deze betaalmethode is niet beschikbaar.")


async def _transaction(invoice: dict, provider: str, transaction_id: str):
    collections = {
        "stripe": (_deps.db.saas_stripe_transactions, "payment_intent_id"),
        "uni5pay": (_deps.db.saas_uni5pay_transactions, "id"),
        "mope": (_deps.db.saas_mope_transactions, "id"),
    }
    collection, key = collections[provider]
    tx = await collection.find_one({key: transaction_id, "company_id": invoice["company_id"]}, {"_id": 0})
    if not tx or (tx.get("invoice_ids") or [tx.get("invoice_id")]) != [invoice["id"]]:
        raise HTTPException(404, "Betaling niet gevonden.")


@router.get("/public/saas-invoice-checkout/{invoice_id}/{provider}/status/{transaction_id}")
async def status(invoice_id: str, provider: Literal["stripe", "uni5pay", "mope"], transaction_id: str,
                 response: Response, x_invoice_token: str = Header(default="")):
    _private(response)
    invoice = await _invoice(invoice_id, x_invoice_token)
    await _transaction(invoice, provider, transaction_id)
    if provider == "stripe":
        return await saas_stripe.intent_status(transaction_id)
    if provider == "uni5pay":
        return await saas_uni5pay.payment_status(transaction_id, _guest(invoice))
    return await saas_mope.payment_status(transaction_id, _guest(invoice))


@router.post("/public/saas-invoice-checkout/{invoice_id}/uni5pay/qr/{transaction_id}")
async def qr(invoice_id: str, transaction_id: str, response: Response, x_invoice_token: str = Header(default="")):
    _private(response)
    invoice = await _invoice(invoice_id, x_invoice_token)
    await _transaction(invoice, "uni5pay", transaction_id)
    return await saas_uni5pay.retry_payment_qr(transaction_id, _guest(invoice))
