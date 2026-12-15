"""Physical cash balance calculations for safe counts."""

from decimal import Decimal, InvalidOperation

from fastapi import HTTPException

from utility_cash import VISIBLE_CASH

CURRENCIES = ("SRD", "USD", "EUR")
CENT = Decimal("0.01")
MAX_AMOUNT = Decimal("999999999999999.99")
CASH_BASIS_VERSION = 2
LEGACY_APPROVAL_MESSAGE = (
    "Eerdere goedgekeurde kluistellingen moeten eerst worden gecontroleerd voordat "
    "de nieuwe contante stand betrouwbaar kan worden gebruikt."
)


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
        currency: float((_amount(counted_balances[currency]) - _amount(expected[currency])).quantize(CENT))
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
        if row.get("status") == "approved" and str(row.get("method") or "").strip().lower() in ("cash", "contant"):
            add(row.get("currency"), row.get("amount"))

    for row in deposit_rows:
        method = str(row.get("method") or "").strip().lower()
        if (row.get("cash_excluded") is not True
                and method in ("cash", "contant")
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


async def _sources(db, company_id):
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
        {**scoped, "status": "approved"}, {"_id": 0, "differences": 1, "cash_basis_version": 1},
    ).to_list(None)
    return manual_rows, payment_rows, deposit_rows, salary_periods, approved_counts


def _check_approved_basis(approved_counts):
    if any(count.get("cash_basis_version") != CASH_BASIS_VERSION for count in approved_counts):
        raise HTTPException(status_code=409, detail=LEGACY_APPROVAL_MESSAGE)


async def expected_balances(db, company_id):
    manual_rows, payment_rows, deposit_rows, salary_periods, approved_counts = await _sources(db, company_id)
    _check_approved_basis(approved_counts)
    return calculate_expected_balances(
        manual_rows, payment_rows, deposit_rows, salary_periods, approved_counts,
    )


async def method_summary(db, company_id):
    manual, payments, deposits, salaries, approved = await _sources(db, company_id)
    totals = {key: {currency: Decimal("0.00") for currency in CURRENCIES}
              for key in ("bank", "pin", "online", "unknown")}
    details = {key: {currency: Decimal("0.00") for currency in CURRENCIES}
               for key in ("creditcard", "ideal", "mope", "uni5pay", "stripe")}

    def add(method, currency, amount):
        currency = currency or "SRD"
        if currency not in CURRENCIES:
            raise HTTPException(status_code=409, detail=f"Onbekende kasvaluta: {currency}.")
        key = str(method or "").strip().lower()
        if key in ("cash", "contant"):
            return
        if key in ("bank", "bankoverschrijving"):
            category = "bank"
        elif key == "pin":
            category = "pin"
        elif key in ("creditcard", "ideal", "mope", "uni5pay_qr", "uni5pay_link", "stripe"):
            category = "online"
            detail_key = "uni5pay" if key in ("uni5pay_qr", "uni5pay_link") else key
            details[detail_key][currency] += _amount(amount)
        else:
            category = "unknown"
        totals[category][currency] += _amount(amount)

    for row in payments:
        if row.get("status") == "approved" and str(row.get("method") or "").strip().lower() != "borgverrekening":
            add(row.get("method"), row.get("currency"), row.get("amount"))
    for row in deposits:
        if row.get("cash_excluded") is not True and _amount(row.get("amount")) > 0:
            add(row.get("method"), row.get("currency"), row.get("amount"))

    cash_error = None
    try:
        _check_approved_basis(approved)
        cash = calculate_expected_balances(manual, payments, deposits, salaries, approved)
    except HTTPException as error:
        if error.detail != LEGACY_APPROVAL_MESSAGE:
            raise
        cash = None
        cash_error = error.detail
    registered_total = None if cash is None else {
        currency: float((_amount(cash[currency]) + totals["bank"][currency]
                         + totals["pin"][currency] + totals["online"][currency]).quantize(CENT))
        for currency in CURRENCIES
    }
    return {
        "cash": cash,
        "cash_error": cash_error,
        "registered_total": registered_total,
        "online_details": {key: {currency: float(value.quantize(CENT)) for currency, value in values.items()}
                           for key, values in details.items()},
        **{key: {currency: float(value.quantize(CENT)) for currency, value in values.items()}
           for key, values in totals.items()},
    }
