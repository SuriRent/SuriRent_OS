import asyncio
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from routes import superadmin


class Cursor:
    def __init__(self, rows):
        self.rows = rows

    async def to_list(self, length):
        return self.rows if length is None else self.rows[:length]

    def sort(self, key, direction):
        self.rows = sorted(self.rows, key=lambda row: row.get(key) or "", reverse=direction < 0)
        return self

    def __aiter__(self):
        self.iterator = iter(self.rows)
        return self

    async def __anext__(self):
        try:
            return next(self.iterator)
        except StopIteration:
            raise StopAsyncIteration


def test_dashboard_financial_totals_and_active_plans():
    companies = [
        {"id": "a", "name": "Eerste", "plan": "starter", "created_at": "2026-01-01"},
        {"id": "b", "name": "Tweede", "plan": "professional", "created_at": "2026-12-01"},
        {"id": "c", "name": "Derde", "plan": "starter", "created_at": "2026-11-01"},
    ]
    payments = [
        {"amount": 100, "currency": "SRD", "paid_at": "2026-12-01T10:00:00+00:00"},
        {"amount": -15, "currency": "SRD", "paid_at": "2026-12-02T10:00:00+00:00"},
        {"amount": 40, "currency": "EUR", "paid_at": "2027-01-02T10:00:00+00:00"},
        {"amount": 7, "currency": "SRD", "paid_at": "2026-01-01T10:00:00+00:00"},
    ]
    invoices = [
        {"status": "open", "amount": 100, "paid_amount": 40, "currency": "SRD"},
        {"status": "overdue", "amount": 100, "paid_amount": 10, "balance_due": 25, "currency": "SRD"},
        {"status": "open", "amount": 30, "paid_amount": 5, "currency": "EUR"},
        {"status": "open", "amount": 1000, "currency": "SRD", "merged_into_invoice_id": "other"},
    ]
    def find_invoices(query, *_):
        rows = invoices
        if "merged_into_invoice_id" in query:
            rows = [invoice for invoice in rows if "merged_into_invoice_id" not in invoice]
        return Cursor(rows)

    db = SimpleNamespace(
        companies=SimpleNamespace(find=lambda *args: Cursor(companies)),
        users=SimpleNamespace(find=lambda *args: Cursor([
            {"company_id": "b", "name": "Beheerder", "created_at": "2026-12-01"},
        ])),
        subscription_payments=SimpleNamespace(find=lambda *args: Cursor(payments)),
        subscription_invoices=SimpleNamespace(find=find_invoices, count_documents=AsyncMock(return_value=0)),
        saas_payment_requests=SimpleNamespace(count_documents=AsyncMock(return_value=0)),
    )

    async def summary(company):
        return {"billing_status": "expired" if company["id"] == "c" else "active",
                "monthly_amount": 100, "currency": "SRD"}

    with patch.object(superadmin._deps, "db", db), \
         patch.object(superadmin._deps, "billing_summary", summary), \
         patch.object(superadmin._deps, "is_online", lambda _: False), \
         patch.object(superadmin._deps, "now_utc", lambda: datetime(2027, 1, 10, tzinfo=timezone.utc)), \
         patch.object(superadmin._deps, "iso", lambda value: value.isoformat()):
        result = asyncio.run(superadmin.superadmin_overview(user={"role": "superadmin"}))

    assert result["active_plans"] == {"starter": 1, "professional": 1}
    assert [item["id"] for item in result["recent_companies"]] == ["b", "c", "a"]
    assert result["recent_companies"][0]["admin_name"] == "Beheerder"
    assert [item["month"] for item in result["monthly_payments"]] == [
        "2026-08", "2026-09", "2026-10", "2026-11", "2026-12", "2027-01",
    ]
    assert result["monthly_payments"][-2]["by_currency"] == {"SRD": 85}
    assert result["monthly_payments"][-1]["by_currency"] == {"EUR": 40}
    assert result["outstanding_by_currency"] == {"SRD": 85, "EUR": 25}
    assert result["outstanding_invoice_count"] == 3
