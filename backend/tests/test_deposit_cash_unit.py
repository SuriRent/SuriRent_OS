import ast
import asyncio
import uuid
from pathlib import Path
from types import SimpleNamespace
from typing import Literal, Optional
from unittest.mock import AsyncMock

from fastapi import HTTPException
from pydantic import BaseModel


class Cursor:
    def __init__(self, rows):
        self.rows = list(rows)

    def sort(self, key, direction):
        self.rows.sort(key=lambda row: row.get(key) or "", reverse=direction < 0)
        return self

    def limit(self, count):
        self.rows = self.rows[:count]
        return self

    async def to_list(self, count):
        return [dict(row) for row in (self.rows if count is None else self.rows[:count])]

    def __aiter__(self):
        async def values():
            for row in self.rows:
                yield dict(row)
        return values()


def matches(row, query):
    for key, expected in query.items():
        value = row.get(key)
        if isinstance(expected, dict):
            if "$gt" in expected and not (value is not None and value > expected["$gt"]):
                return False
            if "$ne" in expected and value == expected["$ne"]:
                return False
            if "$in" in expected and value not in expected["$in"]:
                return False
        elif value != expected:
            return False
    return True


class Collection:
    def __init__(self, rows):
        self.rows = rows

    def find(self, query, projection):
        return Cursor(row for row in self.rows if matches(row, query))

    def aggregate(self, pipeline):
        rows = [row for row in self.rows if matches(row, pipeline[0]["$match"])]
        group = pipeline[1]["$group"]["_id"]
        totals = {}
        for row in rows:
            key = row.get("currency")
            if isinstance(group, dict):
                key = (key, row.get("type"))
            totals[key] = totals.get(key, 0) + row["amount"]
        return Cursor([
            {"_id": {"currency": key[0], "type": key[1]} if isinstance(key, tuple) else key, "total": total}
            for key, total in totals.items()
        ])


def test_deposit_receipts_in_both_cash_feeds_and_balances():
    source = Path(__file__).resolve().parents[1] / "server.py"
    names = {
        "_deposit_cash_entries", "_add_deposit_cash_balance", "_list_cash_compute",
        "cash_balance", "kiosk_cash_balance", "kiosk_list_cash",
    }
    nodes = [node for node in ast.parse(source.read_text(encoding="utf-8")).body
             if (isinstance(node, ast.AsyncFunctionDef) and node.name in names)
             or (isinstance(node, ast.ClassDef) and node.name in {"CashEntryIn", "CashEntryOut"})]
    for node in nodes:
        node.decorator_list = []
    deposits = [
        {"id": "d1", "company_id": "a", "tenant_id": "t1", "amount": 100, "currency": "SRD",
         "method": "cash", "receipt_no": "BB1", "status": "held", "created_at": "2026-01-01"},
        {"id": "d2", "company_id": "a", "tenant_id": "t1", "amount": 50, "currency": "USD",
         "method": "bank", "status": "refunded", "refund_amount": 50, "created_at": "2026-01-02"},
        {"id": "d3", "company_id": "a", "tenant_id": "t1", "amount": 30, "status": "partial",
         "created_at": "2026-01-03", "cash_excluded": True},
        {"id": "zero", "company_id": "a", "tenant_id": "t1", "amount": 0, "created_at": "2026-01-04"},
        {"id": "other", "company_id": "b", "tenant_id": "t2", "amount": 999, "created_at": "2026-01-05"},
    ]
    manual = [{"id": "out", "company_id": "a", "type": "out", "amount": 15, "currency": "SRD",
               "description": "Terugbetaling", "created_at": "2026-01-06"}]
    payments = [
        {"id": "p1", "company_id": "a", "status": "approved", "method": "contant", "amount": 20,
         "currency": "SRD", "paid_at": "2026-01-07"},
        {"id": "p2", "company_id": "a", "status": "approved", "method": "borgverrekening", "amount": 10,
         "currency": "SRD", "paid_at": "2026-01-08"},
    ]
    db = SimpleNamespace(deposits=Collection(deposits), kasgeld=Collection(manual), payments=Collection(payments))
    namespace = {
        "db": db, "Optional": Optional, "Depends": lambda fn: None,
        "get_current_user": lambda: None, "get_kiosk_session": lambda: None,
        "scope": lambda user: {"company_id": user["company_id"]},
        "kiosk_scope": lambda session: {"company_id": session["company_id"]},
        "BaseModel": BaseModel, "Literal": Literal, "uuid": uuid,
        "utility_cash": SimpleNamespace(VISIBLE_CASH={"utility_cash_state": {"$in": [None, "committed"]}}),
        "_by_id": AsyncMock(return_value={"t1": {"name": "Huurder"}}),
        "_salary_cash_entries": AsyncMock(return_value=[]),
        "_add_salary_cash_balance": AsyncMock(),
        "_kasgeld_payment_description": AsyncMock(return_value="Huur"),
        "iso": lambda date: str(date), "now_utc": lambda: "now",
    }
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(source), "exec"), namespace)

    async def run():
        user = {"company_id": "a"}
        session = {"company_id": "a"}
        admin_feed = await namespace["_list_cash_compute"](user)
        kiosk_feed = await namespace["kiosk_list_cash"](session)
        for feed in (admin_feed, kiosk_feed):
            receipts = [row for row in feed if row["source"] == "deposit"]
            assert {row["id"] for row in receipts} == {"deposit-d1", "deposit-d2", "deposit-d3"}
            assert next(row for row in receipts if row["id"] == "deposit-d1")["payment_ref"] == "BB1"
            assert next(row for row in receipts if row["id"] == "deposit-d3")["method"] == "Onbekend"
            assert next(row for row in receipts if row["id"] == "deposit-d3")["excluded_from_balance"] is True
            assert next(row for row in receipts if row["id"] == "deposit-d1")["excluded_from_balance"] is False
            for receipt in receipts:
                assert namespace["CashEntryOut"](**receipt).source == "deposit"
        expected = {"SRD": 105, "USD": 50, "EUR": 0}
        assert await namespace["cash_balance"](user) == expected
        assert await namespace["kiosk_cash_balance"](session) == expected
        assert await namespace["cash_balance"](user) == expected

        deposits.extend({
            "id": f"extra-{i}", "company_id": "a", "tenant_id": "t1", "amount": 1,
            "currency": "EUR", "method": "pin", "created_at": f"2027-01-01T00:{i:03d}",
        } for i in range(105))
        kiosk_receipts = [row for row in await namespace["kiosk_list_cash"](session) if row["source"] == "deposit"]
        assert len(kiosk_receipts) == 100
        assert all(row["method"] == "Pinpas" for row in kiosk_receipts)
        assert (await namespace["kiosk_cash_balance"](session))["EUR"] == 105

    asyncio.run(run())


def test_deposit_cash_status_is_scoped_reversible_and_idempotent():
    source = Path(__file__).resolve().parents[1] / "server.py"
    node = next(n for n in ast.parse(source.read_text(encoding="utf-8")).body
                if isinstance(n, ast.AsyncFunctionDef) and n.name == "update_deposit_cash_status")
    node.decorator_list = []
    rows = [{"id": "deposit", "company_id": "a", "amount": 17000},
            {"id": "other", "company_id": "b", "amount": 14000}]

    class Deposits:
        async def find_one_and_update(self, query, update, **kwargs):
            for row in rows:
                if matches(row, query):
                    row.update(update["$set"])
                    row.setdefault("cash_status_history", []).append(update["$push"]["cash_status_history"])
                    return dict(row)
            return None

        async def find_one(self, query, projection):
            return next((dict(row) for row in rows if matches(row, query)), None)

    namespace = {
        "db": SimpleNamespace(deposits=Deposits()), "DepositCashStatusIn": SimpleNamespace,
        "Depends": lambda fn: None, "require_role": lambda *roles: None,
        "HTTPException": HTTPException, "company_id_of": lambda user: user.get("company_id"),
        "iso": str, "now_utc": lambda: "now",
        "_enrich_deposit": AsyncMock(side_effect=lambda row: row),
    }
    exec(compile(ast.Module(body=[node], type_ignores=[]), str(source), "exec"), namespace)
    change = namespace["update_deposit_cash_status"]

    async def run():
        admin = {"company_id": "a", "id": "admin", "name": "Admin"}
        exclude = SimpleNamespace(excluded=True)
        include = SimpleNamespace(excluded=False)
        assert (await change("deposit", exclude, admin))["cash_excluded"] is True
        await change("deposit", exclude, admin)
        assert len(rows[0]["cash_status_history"]) == 1
        assert rows[0]["cash_status_history"][0]["changed_by"] == "admin"
        assert (await change("deposit", include, admin))["cash_excluded"] is False
        assert len(rows[0]["cash_status_history"]) == 2
        for did, user, status in [
            ("other", admin, 404),
            ("deposit", {"company_id": "a", "staff": True}, 403),
            ("deposit", {}, 400),
        ]:
            try:
                await change(did, exclude, user)
                assert False, "expected HTTPException"
            except HTTPException as error:
                assert error.status_code == status
        assert "cash_excluded" not in rows[1]

    asyncio.run(run())
