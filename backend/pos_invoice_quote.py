"""Read-only invoice balance for a future POS integration.

This snapshot is not a reservation or authorization to dispatch a payment.
Callers must revalidate the balance while coordinating all payment methods.
"""

from decimal import Decimal, InvalidOperation

from fastapi import HTTPException

from pos_connector_registry import valid_identifier


_MAX_CENTS = 9007199254740991
_CURRENCIES = {"SRD", "USD", "EUR"}


def _cents(value):
    try:
        if isinstance(value, bool) or value is None:
            raise InvalidOperation
        amount = Decimal(str(value))
        if not amount.is_finite() or amount < 0 or amount > Decimal(_MAX_CENTS) / 100:
            raise InvalidOperation
        if amount != amount.quantize(Decimal("0.01")):
            raise InvalidOperation
        return int(amount * 100)
    except (InvalidOperation, ValueError, TypeError):
        raise HTTPException(409, "Het actuele factuursaldo kan niet veilig worden vastgesteld.") from None


async def invoice_balance_snapshot(db, *, company_id, tenant_id, invoice_id, session=None):
    if not all(valid_identifier(value) for value in (company_id, tenant_id, invoice_id)):
        raise HTTPException(400, "De factuurreferentie is ongeldig.")

    invoice = await db.invoices.find_one(
        {"id": invoice_id, "company_id": company_id, "tenant_id": tenant_id},
        {"_id": 0, "amount": 1, "amount_due": 1, "paid_amount": 1,
         "currency": 1, "status": 1, "archived": 1},
        session=session,
    )
    if invoice is None:
        raise HTTPException(404, "Factuur niet gevonden.")
    if invoice.get("archived") or invoice.get("status") not in ("open", "partial"):
        raise HTTPException(409, "Deze factuur is niet beschikbaar voor betaling.")
    currency = invoice.get("currency")
    if currency is None or currency == "":
        currency = "SRD"
    if not isinstance(currency, str) or currency not in _CURRENCIES:
        raise HTTPException(409, "De factuurvaluta wordt niet ondersteund.")
    total = _cents(invoice.get("amount_due") if invoice.get("amount_due") is not None else invoice.get("amount"))
    paid = _cents(invoice.get("paid_amount"))
    if paid >= total:
        raise HTTPException(409, "Deze factuur heeft geen openstaand saldo.")
    return {"invoice_id": invoice_id, "amount_cents": total - paid, "currency": currency}
