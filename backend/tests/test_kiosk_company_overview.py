import asyncio
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import HTTPException


def test_company_overview_counts_only_net_open_balances_by_currency(monkeypatch):
    import server

    def inv(iid, month, currency, total, paid=None):
        return {
            "id": iid, "period_month": month, "period_year": 2026,
            "currency": currency, "amount_due": total, "paid_amount": paid,
        }

    invoices = [
        {**inv("legacy", 10, "SRD", 120), "due_date": "2026-11-03"},
        inv("partial", 11, "USD", 200, 150),
        inv("future", 12, "SRD", 500, 0),
        inv("settled", 10, "SRD", 100, 100),
    ]
    db = SimpleNamespace(
        companies=SimpleNamespace(find_one=AsyncMock(return_value={"kiosk_utility_months": {"2026-11": {"ebs": 0}}})),
        company_settings=SimpleNamespace(find_one=AsyncMock(return_value=None)),
        invoices=SimpleNamespace(find=Mock(return_value=SimpleNamespace(to_list=AsyncMock(return_value=invoices)))),
        payments=SimpleNamespace(find=Mock(return_value=SimpleNamespace(to_list=AsyncMock(return_value=[
            {"invoice_id": "legacy", "amount": 20},
        ])))),
        kasgeld=SimpleNamespace(find=Mock(return_value=Mock(sort=Mock(return_value=SimpleNamespace(
            to_list=AsyncMock(return_value=[{"id": "cash-a", "kiosk_utility": {"provider": "ebs"}, "amount": 75}]),
        ))))),
    )
    paid = AsyncMock(return_value={"USD": {"total": 150, "count": 1}})
    monkeypatch.setattr(server, "db", db)
    monkeypatch.setattr(server, "now_utc", lambda: datetime(2026, 11, 10, tzinfo=timezone.utc))
    monkeypatch.setattr(server, "_agg_by_currency", paid)
    result = asyncio.run(server.kiosk_company_overview(session={"company_id": "company-a"}))

    assert result["paid"] == {"USD": 150}
    assert result["outstanding"] == {"SRD": 100, "USD": 50}
    assert result["overdue"] == {"SRD": 100}
    assert result["utilities"] == {"ebs": 0}
    assert result["period"] == "2026-11"
    assert [entry["id"] for entry in result["utility_payments"]["ebs"]] == ["cash-a"]
    assert db.kasgeld.find.call_args.args[0]["kiosk_utility.period"] == "2026-11"
    assert db.companies.find_one.await_args.args[0] == {"id": "company-a"}
    assert db.invoices.find.call_args.args[0]["company_id"] == "company-a"
    assert db.payments.find.call_args.args[0]["company_id"] == "company-a"
    match = paid.await_args.args[1][0]["$match"]
    assert match["company_id"] == "company-a"
    assert match["status"] == "approved"
    assert match["method"] == {"$ne": "borgverrekening"}
    assert match["paid_at"] == {"$gte": "2026-11-01T03:00:00+00:00", "$lt": "2026-12-01T03:00:00+00:00"}


def test_company_overview_excludes_deposit_settlement_from_received_amount(monkeypatch):
    import server

    payments = [
        {"status": "approved", "method": "contant", "currency": "SRD", "amount": 200},
        {"status": "approved", "method": "borgverrekening", "currency": "SRD", "amount": 100},
    ]

    async def aggregate(_, pipeline):
        match = pipeline[0]["$match"]
        rows = [p for p in payments if p["status"] == match["status"]
                and p["method"] != match.get("method", {}).get("$ne")]
        return {"SRD": {"total": sum(p["amount"] for p in rows), "count": len(rows)}}

    empty_cursor = SimpleNamespace(to_list=AsyncMock(return_value=[]))
    monkeypatch.setattr(server, "db", SimpleNamespace(
        companies=SimpleNamespace(find_one=AsyncMock(return_value={})),
        company_settings=SimpleNamespace(find_one=AsyncMock(return_value=None)),
        invoices=SimpleNamespace(find=Mock(return_value=empty_cursor)),
        payments=SimpleNamespace(),
        kasgeld=SimpleNamespace(find=Mock(return_value=SimpleNamespace(sort=Mock(return_value=empty_cursor)))),
    ))
    monkeypatch.setattr(server, "_agg_by_currency", aggregate)
    monkeypatch.setattr(server, "now_utc", lambda: datetime(2026, 12, 17, tzinfo=timezone.utc))
    result = asyncio.run(server.kiosk_company_overview(session={"company_id": "company-a"}))
    assert result["paid"] == {"SRD": 200}


def test_company_overview_details_scopes_and_groups_real_balances(monkeypatch):
    import server

    def cursor(rows):
        return SimpleNamespace(to_list=AsyncMock(return_value=rows))

    recent = [{"id": "p1", "tenant_id": "t1", "apartment_id": "a1", "method": "contant",
               "amount": 75, "currency": "USD", "paid_at": "2026-11-05T05:00:00+00:00"}]
    invoices = [
        {"id": "i1", "tenant_id": "t1", "apartment_id": "a1", "invoice_number": "F1",
         "period_month": 10, "period_year": 2026, "due_date": "2026-11-03",
         "currency": "SRD", "amount_due": 120, "paid_amount": None},
        {"id": "i2", "tenant_id": "t1", "period_month": 11, "period_year": 2026,
         "currency": "USD", "amount_due": 200, "paid_amount": 150},
        {"id": "i3", "period_month": 12, "period_year": 2026, "amount_due": 500, "paid_amount": 0},
    ]
    grouped = [
        {"_id": {"apartment_id": "a1", "method": "contant", "currency": "USD"}, "total": 75, "count": 1},
        {"_id": {"apartment_id": "removed", "method": "bank", "currency": "SRD"}, "total": 50, "count": 1},
    ]
    payments = SimpleNamespace(
        aggregate=Mock(return_value=cursor(grouped)),
        find=Mock(side_effect=[
            SimpleNamespace(sort=Mock(return_value=cursor(recent))),
            cursor([{"invoice_id": "i1", "amount": 20}]),
        ]),
    )
    db = SimpleNamespace(
        payments=payments,
        apartments=SimpleNamespace(find=Mock(return_value=cursor([
            {"id": "a1", "number": "101", "location_id": "l1", "status": "occupied"},
            {"id": "a2", "location_id": "l1", "status": "vacant"},
        ]))),
        locations=SimpleNamespace(find=Mock(return_value=cursor([{"id": "l1", "name": "Locatie A"}]))),
        invoices=SimpleNamespace(find=Mock(return_value=cursor(invoices))),
        tenants=SimpleNamespace(find=Mock(return_value=cursor([{"id": "t1", "name": "Demo"}]))),
        company_settings=SimpleNamespace(find_one=AsyncMock(return_value=None)),
    )
    aggregate = AsyncMock(side_effect=[{}, {}, {}, {}, {}, {"USD": {"total": 75, "count": 1}}])
    monkeypatch.setattr(server, "db", db)
    monkeypatch.setattr(server, "now_utc", lambda: datetime(2026, 11, 10, tzinfo=timezone.utc))
    monkeypatch.setattr(server, "_agg_by_currency", aggregate)
    result = asyncio.run(server.kiosk_company_overview_details(session={"company_id": "company-a"}))

    assert [row["period"] for row in result["months"]] == [
        "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11",
    ]
    assert result["months"][-1]["paid"] == {"USD": 75}
    assert result["occupancy"] == {"occupied": 1, "vacant": 1, "other": 0}
    assert result["locations"][0]["paid"] == {"USD": 75}
    assert result["locations"][1]["paid"] == {"SRD": 50}
    assert result["recent_payments"][0]["tenant_name"] == "Demo"
    assert result["invoices"]["open_count"] == 2
    assert result["invoices"]["overdue_count"] == 1
    assert result["invoices"]["items"][0]["balance"] == 100
    assert result["invoices"]["items"][1]["balance"] == 50
    match = payments.aggregate.call_args.args[0][0]["$match"]
    assert match["company_id"] == "company-a"
    assert match["status"] == "approved"
    assert match["method"] == {"$ne": "borgverrekening"}
    assert match["paid_at"] == {"$gte": "2026-11-01T03:00:00+00:00", "$lt": "2026-12-01T03:00:00+00:00"}
    assert payments.find.call_args_list[0].args[0]["method"] == {"$ne": "borgverrekening"}
    assert all(call.args[1][0]["$match"]["method"] == {"$ne": "borgverrekening"}
               for call in aggregate.await_args_list)
    for collection in (db.apartments, db.locations, db.invoices, db.tenants):
        assert collection.find.call_args.args[0]["company_id"] == "company-a"
    assert payments.find.call_args.args[0]["company_id"] == "company-a"


def test_company_admin_and_staff_can_save_utility_amounts(monkeypatch):
    import server

    update = AsyncMock(return_value=SimpleNamespace(matched_count=1))
    monkeypatch.setattr(server, "db", SimpleNamespace(companies=SimpleNamespace(update_one=update)))
    body = server.KioskUtilityAmounts(company_id="company-a", period="2025-11", ebs=125.5, swm=0, telesur=None)
    admin = {"role": "admin", "active_company_id": "company-a"}
    assert asyncio.run(server.kiosk_utility_edit_access(admin)) == {"company_id": "company-a"}
    assert asyncio.run(server.kiosk_utility_edit_access({**admin, "staff": True})) == {"company_id": "company-a"}
    assert asyncio.run(server.kiosk_utility_edit_access(None)) == {"company_id": None}

    for unauthorized in ({**admin, "active_company_id": "company-b"}, {**admin, "role": "boekhouder"}):
        with pytest.raises(HTTPException) as exc:
            asyncio.run(server.kiosk_save_utility_amounts(body, unauthorized))
        assert exc.value.status_code == 403
    update.assert_not_awaited()

    expected = {"ebs": 125.5, "swm": 0, "telesur": None}
    assert asyncio.run(server.kiosk_save_utility_amounts(body, admin)) == {"utilities": expected}
    update.assert_awaited_once_with({"id": "company-a"}, {"$set": {"kiosk_utility_months.2025-11": expected}})


def test_link_updates_only_the_existing_company_expense(monkeypatch):
    import server

    update = AsyncMock(side_effect=[SimpleNamespace(matched_count=1), SimpleNamespace(matched_count=0)])
    monkeypatch.setattr(server, "db", SimpleNamespace(kasgeld=SimpleNamespace(update_one=update)))
    body = server.KioskUtilityExpense(company_id="company-a", period="2025-11", provider="ebs", entry_id="cash-a", linked=True)
    admin = {"role": "admin", "active_company_id": "company-a"}
    with pytest.raises(HTTPException) as exc:
        asyncio.run(server.kiosk_link_utility_expense(body, {**admin, "active_company_id": "company-b"}))
    assert exc.value.status_code == 403
    update.assert_not_awaited()

    asyncio.run(server.kiosk_link_utility_expense(body, admin))
    criteria, change = update.await_args.args
    assert {key: criteria[key] for key in ("id", "company_id", "type", "currency")} == {
        "id": "cash-a", "company_id": "company-a", "type": "out", "currency": "SRD",
    }
    assert criteria["$or"] == [
        {"kiosk_utility": {"$exists": False}}, {"kiosk_utility": {"period": "2025-11", "provider": "ebs"}},
    ]
    assert change == {"$set": {"kiosk_utility": {"period": "2025-11", "provider": "ebs"}}}

    with pytest.raises(HTTPException) as exc:
        asyncio.run(server.kiosk_link_utility_expense(body.model_copy(update={"provider": "swm"}), admin))
    assert exc.value.status_code == 409
