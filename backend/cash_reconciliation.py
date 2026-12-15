"""Physical cash balance calculations for safe counts."""

from decimal import Decimal, InvalidOperation

from fastapi import HTTPException

from utility_cash import VISIBLE_CASH

CURRENCIES = ("SRD", "USD", "EUR")
CENT = Decimal("0.01")
MAX_AMOUNT = Decimal("999999999999999.99")


def _amount(value):
    try:
        amount = Decimal(str(value))
        if not amount.is_finite() or abs(amount) > MAX_AMOUNT:
            raise InvalidOperation
        return amount
    except (InvalidOperation, TypeError, ValueError):
        raise HTTPException(
            status_code=409,
            detail="Een kasgegeven heeft een ongeldig bedrag. De kluistelling kan niet betrouwbaar worden berekend.",
        )


def normalize_counted_balances(values):
    if not isinstance(values, dict) or set(values) != set(CURRENCIES):
        raise HTTPException(status_code=422, detail="Vul de telling voor SRD, USD en EUR in.")
    normalized = {}
    for currency in CURRENCIES:
        amount = _amount(values[currency])
        if amount < 0:
            raise HTTPException(status_code=422, detail=f"Het getelde saldo voor {currency} mag niet negatief zijn.")
        if amount != amount.quantize(CENT):
            raise HTTPException(status_code=422, detail=f"Het getelde saldo voor {currency} mag maximaal twee decimalen hebben.")
        normalized[currency] = amount.quantize(CENT)
    return normalized


def calculate_differences(counted_balances, expected):
    return {
        currency: float((counted_balances[currency] - _amount(expected[currency])).quantize(CENT))
        for currency in CURRENCIES
    }


def calculate_expected_balances(manual_rows, payment_rows, deposit_rows, salary_periods, approved_counts):
    balances = {currency: Decimal("0.00") for currency in CURRENCIES}

    def add(currency, value, sign=1):
        currency = currency or "SRD"
        if currency not in balances:
            raise HTTPException(status_code=409, detail=f"Onbekende kasvaluta: {currency}.")
        balances[currency] += _amount(value) * sign

    for row in manual_rows:
        if row.get("type") not in ("in", "out"):
            raise HTTPException(status_code=409, detail="Een kasmutatie heeft geen geldig type.")
        add(row.get("currency"), row.get("amount"), 1 if row["type"] == "in" else -1)

    for row in payment_rows:
        if row.get("status") == "approved" and row.get("method") == "contant":
            add(row.get("currency"), row.get("amount"))

    for row in deposit_rows:
        method = row.get("method")
        if (row.get("cash_excluded") is not True
                and method in (None, "cash", "contant")
                and _amount(row.get("amount")) > 0):
            add(row.get("currency"), row.get("amount"))

    for period in salary_periods:
        for payout in period.get("payouts", []):
            if payout.get("cash_enabled") is True and payout.get("reversed") is False:
                add(period.get("currency"), _amount(payout.get("amount_cents")) / 100, -1)

    for count in approved_counts:
        for currency in CURRENCIES:
            add(currency, (count.get("differences") or {}).get(currency, 0))

    return {currency: float(value.quantize(CENT)) for currency, value in balances.items()}


async def expected_balances(db, company_id):
    scoped = {"company_id": company_id}
    manual_rows = await db.kasgeld.find(
        {**scoped, **VISIBLE_CASH}, {"_id": 0, "type": 1, "amount": 1, "currency": 1},
    ).to_list(None)
    payment_rows = await db.payments.find(
        {**scoped, "status": "approved"}, {"_id": 0, "status": 1, "method": 1, "amount": 1, "currency": 1},
    ).to_list(None)
    deposit_rows = await db.deposits.find(
        {**scoped, "amount": {"$gt": 0}}, {"_id": 0, "amount": 1, "currency": 1, "method": 1, "cash_excluded": 1},
    ).to_list(None)
    salary_periods = await db.salary_periods.find(
        {**scoped, "payouts.cash_enabled": True},
        {"_id": 0, "currency": 1, "payouts.cash_enabled": 1, "payouts.reversed": 1, "payouts.amount_cents": 1},
    ).to_list(None)
    approved_counts = await db.cash_reconciliations.find(
        {**scoped, "status": "approved"}, {"_id": 0, "differences": 1},
    ).to_list(None)
    return calculate_expected_balances(
        manual_rows, payment_rows, deposit_rows, salary_periods, approved_counts,
    )
