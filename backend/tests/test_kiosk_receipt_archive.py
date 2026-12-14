import ast
import asyncio
from pathlib import Path
from types import SimpleNamespace
from typing import Literal, Optional
from unittest.mock import AsyncMock


def load_function(name, namespace):
    source = Path(__file__).resolve().parents[1] / "server.py"
    node = next(n for n in ast.parse(source.read_text(encoding="utf-8")).body
                if isinstance(n, ast.AsyncFunctionDef) and n.name == name)
    node.decorator_list = []
    namespace.update({"Depends": lambda fn: None, "get_kiosk_session": lambda: None})
    exec(compile(ast.Module(body=[node], type_ignores=[]), str(source), "exec"), namespace)
    return namespace[name]


def test_archive_includes_historical_receipts_and_isolates_companies():
    class Collection:
        def __init__(self, rows):
            self.rows = rows

        def find(self, query, _projection):
            rows = [r for r in self.rows if r["company_id"] == query["company_id"]
                    and ("status" not in query or r.get("status") == query["status"])
                    and ("id" not in query or r["id"] in query["id"]["$in"])
                    and r.get("utility_cash_state") in (None, "committed")]
            return SimpleNamespace(to_list=AsyncMock(return_value=rows))

    class Database(SimpleNamespace):
        def __getitem__(self, key):
            return getattr(self, key)

    db = Database(
        payments=Collection([
            {"id": "p1", "company_id": "a", "status": "approved", "amount": 25, "paid_at": "2024-01-01"},
            {"id": "p2", "company_id": "a", "status": "pending_approval", "amount": 30},
            {"id": "p3", "company_id": "b", "status": "approved", "amount": 99},
        ]),
        deposits=Collection([
            {"id": "d1", "company_id": "a", "tenant_id": "t1", "amount": 100, "status": "partial",
             "refund_amount": 40, "created_at": "2023-01-01", "refunded_at": "2024-02-01"},
            {"id": "d2", "company_id": "b", "amount": 99, "status": "held"},
            {"id": "d3", "company_id": "a", "amount": 0, "status": "refunded", "refunded_at": "2024-01-01"},
        ]),
        kasgeld=Collection([
            {"id": "c1", "company_id": "a", "type": "out", "amount": 40,
             "description": "Borg terugbetaald", "created_at": "2024-02-01"},
            {"id": "c2", "company_id": "a", "type": "out", "amount": 20, "utility_cash_state": "pending"},
        ]),
        tenants=Collection([{"id": "t1", "company_id": "a", "name": "Huurder", "apartment_id": "a1"},
                            {"id": "t1", "company_id": "b", "name": "Ander bedrijf"}]),
        apartments=Collection([{"id": "a1", "company_id": "a", "number": "7E"}]),
    )
    namespace = {"db": db, "asyncio": asyncio,
                 "utility_cash": SimpleNamespace(VISIBLE_CASH={"utility_cash_state": {"$in": [None, "committed"]}})}
    archive = load_function("kiosk_receipt_archive", namespace)
    rows = asyncio.run(archive(_session={"company_id": "a"}))
    assert {row["id"] for row in rows} == {"payment-p1", "deposit-d1", "settlement-d1", "settlement-d3", "cash-c1"}
    deposit = next(row for row in rows if row["id"] == "deposit-d1")
    assert deposit["tenant_name"] == "Huurder" and deposit["apartment_number"] == "7E"
    assert next(row for row in rows if row["id"] == "settlement-d1")["amount"] == 40
    assert next(row for row in rows if row["id"] == "cash-c1")["direction"] == "out"
    assert [row["date"] for row in rows] == sorted((row["date"] for row in rows), reverse=True)


def test_settled_deposit_can_render_original_receipt():
    from datetime import datetime, timedelta, timezone

    deposit = {"id": "d1", "company_id": "a", "tenant_id": "t1", "amount": 100, "currency": "SRD",
               "status": "partial", "refund_amount": 40, "deduction": 60, "receipt_no": "BB1",
               "created_at": "2024-01-01T10:00:00+00:00", "refunded_at": "2024-03-01T10:00:00+00:00"}
    db = SimpleNamespace(
        deposits=SimpleNamespace(find_one=AsyncMock(return_value=deposit)),
        companies=SimpleNamespace(find_one=AsyncMock(return_value={"name": "Test"})),
        company_settings=SimpleNamespace(find_one=AsyncMock(return_value={})),
    )
    namespace = {
        "db": db, "Optional": Optional, "Literal": Literal, "datetime": datetime, "timedelta": timedelta,
        "timezone": timezone, "_enrich_deposit": AsyncMock(side_effect=lambda doc: doc),
        "_receipt_fonts": lambda _: ("normaal", (11, 12, 13), 100),
        "_kiosk_device_config": AsyncMock(return_value={"printer": "kt-v520", "paper_width": 58}),
        "_custom_bon_lines": lambda *_: [], "_bottom_pad": lambda *_: [],
        "_pick_layout": lambda *_: None, "_wrap_text": lambda text, _: [text],
    }
    render = load_function("_deposit_receipt_data", namespace)
    received = asyncio.run(render("d1", {"company_id": "a"}, kind="received"))
    settlement = asyncio.run(render("d1", {"company_id": "a"}, kind="settlement"))
    assert received["receipt_type"] == "deposit" and received["datum"].startswith("01-01-2024")
    assert received["bedrag"] == "SRD 100,00"
    assert settlement["receipt_type"] == "deposit_refund" and settlement["bedrag"] == "SRD 40,00"


def test_deposit_receipt_uses_recorded_apartment_after_tenant_moves():
    db = SimpleNamespace(
        tenants=SimpleNamespace(find_one=AsyncMock(return_value={"name": "Huurder", "apartment_id": "new"})),
        apartments=SimpleNamespace(find_one=AsyncMock(return_value={"number": "7E"})),
    )
    enrich = load_function("_enrich_deposit", {"db": db})
    result = asyncio.run(enrich({"tenant_id": "t1", "company_id": "a", "apartment_id": "old"}))
    db.apartments.find_one.assert_awaited_once_with({"id": "old", "company_id": "a"}, {"_id": 0, "number": 1})
    assert result["apartment_id"] == "old" and result["apartment_number"] == "7E"
