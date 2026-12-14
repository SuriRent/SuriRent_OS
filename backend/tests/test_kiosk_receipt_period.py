import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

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
        period, paid, pending = query["$or"]
        rows = [p for p in payments if p["company_id"] == query["company_id"] and (
            (p.get("period_month") == period["period_month"] and p.get("period_year") == period["period_year"])
            or p["paid_at"] >= paid["paid_at"]["$gte"]
            or p.get("status") == pending["status"]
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
        company_settings=SimpleNamespace(find_one=AsyncMock(return_value=None)),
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
        company_settings=SimpleNamespace(find_one=AsyncMock(return_value=None)),
    ))
    session = {"company_id": "c1"}
    assert len(asyncio.run(server.kiosk_print_log(employee="e1", _session=session))) == 1001
    assert asyncio.run(server.kiosk_print_log_employees(_session=session)) == [{"key": "e1", "name": "Medewerker"}]


def test_active_cycle_includes_new_registrations_and_old_pending_even_if_hidden(monkeypatch):
    import server

    start = "2026-11-28T04:00:00+00:00"
    payments = [
        {"id": "during-run", "company_id": "c1", "status": "approved", "created_at": "2026-11-28T04:01:00+00:00",
         "paid_at": "2026-10-10T00:00:00+00:00", "kiosk_employee_id": "e1"},
        {"id": "old", "company_id": "c1", "status": "approved", "created_at": "2026-11-27T00:00:00+00:00",
         "paid_at": "2026-12-01T00:00:00+00:00", "kiosk_employee_id": "e1"},
        {"id": "legacy", "company_id": "c1", "status": "approved",
         "paid_at": "2026-11-29T00:00:00+00:00", "kiosk_employee_id": "e1"},
        {"id": "pending", "company_id": "c1", "status": "pending_approval",
         "paid_at": "2026-10-01T00:00:00+00:00", "kiosk_employee_id": "e1"},
        {"id": "other", "company_id": "c2", "status": "pending_approval",
         "paid_at": "2026-10-01T00:00:00+00:00", "kiosk_employee_id": "e1"},
    ]

    class Cursor:
        def __init__(self, rows):
            self.rows = rows

        async def to_list(self, _length):
            return self.rows

    def find_payments(query, _projection):
        assert query["$or"][0] == {"created_at": {"$gte": start}}
        return Cursor([p for p in payments if p["company_id"] == query["company_id"] and (
            (p.get("created_at") or "") >= start
            or (not p.get("created_at") and p["paid_at"] >= start)
            or p["status"] == "pending_approval"
        )])

    monkeypatch.setattr(server, "_by_id", AsyncMock(return_value={}))
    monkeypatch.setattr(server, "db", SimpleNamespace(
        company_settings=SimpleNamespace(find_one=AsyncMock(return_value={"kiosk_receipt_cycle": {"started_at": start}})),
        payments=SimpleNamespace(find=find_payments),
        kiosk_print_log=SimpleNamespace(find=lambda *_args: Cursor([{"payment_id": "pending", "hidden_at": "old"}])),
    ))
    session = {"company_id": "c1"}
    rows = asyncio.run(server.kiosk_print_log(employee="e1", _session=session))
    assert {row["payment_id"] for row in rows} == {"during-run", "legacy", "pending"}
    assert asyncio.run(server.kiosk_print_log_count(_session=session)) == {"count": 3}
    assert asyncio.run(server.kiosk_print_log_employees(_session=session)) == [{"key": "e1", "name": "Medewerker"}]


def test_existing_scheduled_cycle_does_not_depend_on_partially_created_invoices(monkeypatch):
    import server

    settings = {"invoicing": {"mode": "due_next_month", "billing_day": 28, "last_auto_run": "2026-11-30"}}
    monkeypatch.setattr(server, "db", SimpleNamespace(company_settings=SimpleNamespace(
        find_one=AsyncMock(return_value=settings))))
    query = asyncio.run(server._kiosk_active_receipt_period("c1"))
    assert query["$or"][0] == {"created_at": {"$gte": "2026-11-28T00:00:00+00:00"}}
    assert query["$or"][2] == {"status": "pending_approval"}


def test_auto_invoice_only_advances_cycle_after_success(monkeypatch):
    import server
    from datetime import date, datetime, timedelta, timezone

    today = date.today()
    previous_month = today.replace(day=1) - timedelta(days=1)
    cfg = {"auto_generate": True, "mode": "fixed_day", "billing_day": 1,
           "last_auto_run": previous_month.isoformat()}
    calls = []

    class SettingsCursor:
        def __aiter__(self):
            async def items():
                yield {"company_id": "c1", "invoicing": cfg.copy()}
            return items()

    generate = AsyncMock(side_effect=RuntimeError("generation failed"))
    advance = AsyncMock(side_effect=lambda *args: calls.append(args))
    update = AsyncMock()
    monkeypatch.setattr(server, "db", SimpleNamespace(
        company_settings=SimpleNamespace(find=lambda *_: SettingsCursor(), update_one=update),
    ))
    monkeypatch.setattr(server, "_generate_month_invoices_for_company", generate)
    monkeypatch.setattr(server, "_advance_kiosk_receipt_cycle", advance)
    monkeypatch.setattr(server, "_notify_company_admins", AsyncMock())
    monkeypatch.setattr(server, "now_utc", lambda: datetime(2026, 12, 28, 4, tzinfo=timezone.utc))
    asyncio.run(server._auto_invoice_tick())
    advance.assert_not_awaited()
    update.assert_not_awaited()
    generate.side_effect = None
    generate.return_value = {"created": 1, "skipped": 0, "credit_applied": 0}
    asyncio.run(server._auto_invoice_tick())
    assert calls == [("c1", f"{today.year:04d}-{today.month:02d}", "2026-12-28T04:00:00+00:00")]
    assert update.await_args.args[1]["$set"]["invoicing.last_auto_run"] == today.isoformat()


def test_concurrent_cycle_advances_keep_earliest_start_and_never_rewind(monkeypatch):
    import server

    state = {}

    async def update(query, changes):
        cycle = state.get("cycle")
        if "$or" in query:
            period = changes["$set"]["kiosk_receipt_cycle"]["period"]
            if cycle is None or cycle["period"] < period:
                state["cycle"] = dict(changes["$set"]["kiosk_receipt_cycle"])
        elif cycle and cycle["period"] == query["kiosk_receipt_cycle.period"]:
            cycle["started_at"] = min(cycle["started_at"], changes["$min"]["kiosk_receipt_cycle.started_at"])

    monkeypatch.setattr(server, "db", SimpleNamespace(company_settings=SimpleNamespace(update_one=update)))

    async def run():
        await server._advance_kiosk_receipt_cycle("c1", "2026-12", "2026-12-28T05:00:00+00:00")
        await server._advance_kiosk_receipt_cycle("c1", "2026-12", "2026-12-28T04:00:00+00:00")
        await server._advance_kiosk_receipt_cycle("c1", "2026-11", "2026-11-28T04:00:00+00:00")
        assert state["cycle"] == {"period": "2026-12", "started_at": "2026-12-28T04:00:00+00:00"}

    asyncio.run(run())


def test_existing_installation_does_not_reset_midcycle(monkeypatch):
    import server
    from datetime import date, timedelta

    today = date.today()
    if today.day == 1:
        pytest.skip("No earlier day exists in this month")
    cfg = {"auto_generate": True, "mode": "fixed_day", "billing_day": 1,
           "last_auto_run": (today - timedelta(days=1)).isoformat()}

    class SettingsCursor:
        def __aiter__(self):
            async def items():
                yield {"company_id": "c1", "invoicing": cfg}
            return items()

    advance = AsyncMock()
    monkeypatch.setattr(server, "db", SimpleNamespace(company_settings=SimpleNamespace(
        find=lambda *_: SettingsCursor(), update_one=AsyncMock())))
    monkeypatch.setattr(server, "_generate_month_invoices_for_company", AsyncMock(return_value={
        "created": 0, "skipped": 1, "credit_applied": 0}))
    monkeypatch.setattr(server, "_advance_kiosk_receipt_cycle", advance)
    monkeypatch.setattr(server, "_notify_company_admins", AsyncMock())
    asyncio.run(server._auto_invoice_tick())
    advance.assert_not_awaited()
