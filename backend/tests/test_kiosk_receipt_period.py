import asyncio
from types import SimpleNamespace

import pytest


@pytest.fixture(scope="module", autouse=True)
def load_server_with_event_loop():
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    try:
        import server  # noqa: F401
        yield
    finally:
        loop.close()
        asyncio.set_event_loop(None)


def test_receipts_include_payments_made_during_active_period_for_older_invoices(monkeypatch):
    import server

    payments = [
        {"id": "current", "company_id": "c1", "period_month": 12, "period_year": 2026,
         "paid_at": "2026-11-29T12:00:00+00:00", "kiosk_employee_id": "e1", "kiosk_employee_name": "A"},
        {"id": "arrears", "company_id": "c1", "period_month": 11, "period_year": 2026,
         "paid_at": "2026-12-10T12:00:00+00:00", "kiosk_employee_id": "e1", "kiosk_employee_name": "A"},
        {"id": "following-month", "company_id": "c1", "period_month": 11, "period_year": 2026,
         "paid_at": "2027-01-02T12:00:00+00:00", "kiosk_employee_id": "e2", "kiosk_employee_name": "B"},
        {"id": "old", "company_id": "c1", "period_month": 11, "period_year": 2026,
         "paid_at": "2026-11-20T12:00:00+00:00", "kiosk_employee_id": "e1"},
        {"id": "other-company", "company_id": "c2", "period_month": 12, "period_year": 2026,
         "paid_at": "2026-12-10T12:00:00+00:00", "kiosk_employee_id": "e1"},
        {"id": "hidden", "company_id": "c1", "period_month": 11, "period_year": 2026,
         "paid_at": "2026-12-11T12:00:00+00:00", "kiosk_employee_id": "e1"},
    ]

    class Cursor:
        def __init__(self, rows):
            self.rows = rows

        def sort(self, *_args):
            return self

        async def to_list(self, length):
            return self.rows if length is None else self.rows[:length]

    def find_payments(query, _projection):
        period, paid = query["$or"]
        rows = [p for p in payments if p["company_id"] == query["company_id"] and (
            (p.get("period_month") == period["period_month"] and p.get("period_year") == period["period_year"])
            or p["paid_at"] >= paid["paid_at"]["$gte"]
        )]
        return Cursor(rows)

    def find_logs(query, _projection):
        logs = [{"company_id": "c1", "payment_id": "hidden", "hidden_at": "2026-12-12"}]
        return Cursor([log for log in logs if log["company_id"] == query["company_id"]
                       and log["payment_id"] in query["payment_id"]["$in"]])

    async def by_id(*_args):
        return {}

    latest_invoice = {"period_month": 12, "period_year": 2026}
    monkeypatch.setattr(server, "_by_id", by_id)
    monkeypatch.setattr(server, "db", SimpleNamespace(
        invoices=SimpleNamespace(find=lambda *_args: Cursor([latest_invoice])),
        payments=SimpleNamespace(find=find_payments),
        kiosk_print_log=SimpleNamespace(find=find_logs),
    ))
    session = {"company_id": "c1"}
    logs = asyncio.run(server.kiosk_print_log(employee="e1", _session=session))
    assert {row["payment_id"] for row in logs} == {"current", "arrears"}
    assert asyncio.run(server.kiosk_print_log_count(_session=session)) == {"count": 3}
    employees = asyncio.run(server.kiosk_print_log_employees(_session=session))
    assert {e["key"] for e in employees} == {"e1", "e2"}
    latest_invoice.update(period_month=1, period_year=2027)
    assert {row["payment_id"] for row in asyncio.run(server.kiosk_print_log(employee=None, _session=session))} == {"following-month"}


def test_receipt_list_does_not_truncate_at_1000_payments(monkeypatch):
    import server

    payments = [{"id": str(i), "paid_at": "2026-12-10", "kiosk_employee_id": "e1"}
                for i in range(1001)]

    class Cursor:
        def __init__(self, rows):
            self.rows = rows

        def sort(self, *_args):
            return self

        async def to_list(self, length):
            return self.rows if length is None else self.rows[:length]

    async def by_id(*_args):
        return {}

    monkeypatch.setattr(server, "_by_id", by_id)
    monkeypatch.setattr(server, "db", SimpleNamespace(
        invoices=SimpleNamespace(find=lambda *_args: Cursor([{"period_month": 12, "period_year": 2026}])),
        payments=SimpleNamespace(find=lambda *_args: Cursor(payments)),
        kiosk_print_log=SimpleNamespace(find=lambda *_args: Cursor([])),
    ))
    session = {"company_id": "c1"}
    assert len(asyncio.run(server.kiosk_print_log(employee="e1", _session=session))) == 1001
    assert asyncio.run(server.kiosk_print_log_employees(_session=session)) == [{"key": "e1", "name": "Medewerker"}]
