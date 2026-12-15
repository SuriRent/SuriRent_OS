import ast
import asyncio
from decimal import Decimal
from pathlib import Path
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock
import uuid

import pytest
from fastapi import HTTPException
from pymongo.errors import DuplicateKeyError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import cash_reconciliation


def test_expected_physical_cash_only_includes_cash_sources_and_approved_corrections():
    expected = cash_reconciliation.calculate_expected_balances(
        [
            {"type": "in", "amount": 40, "currency": "SRD"},
            {"type": "out", "amount": 5, "currency": "SRD"},
        ],
        [
            {"status": "approved", "method": "contant", "amount": 20, "currency": "SRD"},
            {"status": "approved", "method": "pin", "amount": 200, "currency": "SRD"},
            {"status": "pending", "method": "contant", "amount": 100, "currency": "SRD"},
        ],
        [
            {"amount": 30, "currency": "SRD", "method": "cash"},
            {"amount": 500, "currency": "SRD", "method": "pin"},
            {"amount": 10, "currency": "SRD"},
            {"amount": 20, "currency": "SRD", "method": "cash", "cash_excluded": True},
        ],
        [{
            "currency": "SRD",
            "payouts": [
                {"cash_enabled": True, "reversed": False, "amount_cents": 700},
                {"cash_enabled": True, "reversed": True, "amount_cents": 5000},
            ],
        }],
        [{"differences": {"SRD": -3, "USD": 2}}],
    )

    assert expected == {"SRD": 85.0, "USD": 2.0, "EUR": 0.0}


def test_counted_balances_require_all_supported_currencies_and_cent_precision():
    assert cash_reconciliation.normalize_counted_balances(
        {"SRD": "53325.00", "USD": 12, "EUR": 0},
    ) == {
        "SRD": Decimal("53325.00"),
        "USD": Decimal("12.00"),
        "EUR": Decimal("0.00"),
    }

    for invalid in (
        {"SRD": 1, "USD": 2},
        {"SRD": -1, "USD": 0, "EUR": 0},
        {"SRD": 1.001, "USD": 0, "EUR": 0},
        {"SRD": float("nan"), "USD": 0, "EUR": 0},
    ):
        with pytest.raises(HTTPException):
            cash_reconciliation.normalize_counted_balances(invalid)


def test_count_difference_is_signed_per_currency():
    counted = cash_reconciliation.normalize_counted_balances(
        {"SRD": 53325, "USD": 20, "EUR": 5},
    )

    assert cash_reconciliation.calculate_differences(
        counted, {"SRD": 60365, "USD": 18, "EUR": 5},
    ) == {"SRD": -7040.0, "USD": 2.0, "EUR": 0.0}


def test_count_route_is_idempotent_and_rejects_stale_approval():
    source = Path(__file__).resolve().parents[1] / "server.py"
    names = {"_cash_reconciliation_company", "create_cash_reconciliation", "approve_cash_reconciliation"}
    nodes = [node for node in ast.parse(source.read_text(encoding="utf-8")).body
             if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in names]
    for node in nodes:
        node.decorator_list = []

    records = []

    def matches(record, query):
        return all(record.get(key) == value for key, value in query.items())

    class Reconciliations:
        async def find_one(self, query, projection):
            return next((dict(record) for record in records if matches(record, query)), None)

        async def insert_one(self, record):
            if any(matches(existing, {
                "company_id": record["company_id"], "request_id": record["request_id"],
            }) for existing in records):
                raise DuplicateKeyError("duplicate request")
            records.append(dict(record))

        async def find_one_and_update(self, query, update, **_kwargs):
            record = next((record for record in records if matches(record, query)), None)
            if record:
                record.update(update["$set"])
                return dict(record)
            return None

        async def update_one(self, query, update):
            record = next((record for record in records if matches(record, query)), None)
            if record:
                record.update(update["$set"])

    current_expected = {"SRD": 60365.0, "USD": 10.0, "EUR": 0.0}
    expected_balances = AsyncMock(side_effect=lambda *_args: dict(current_expected))
    reconciliation_module = SimpleNamespace(
        normalize_counted_balances=cash_reconciliation.normalize_counted_balances,
        calculate_differences=cash_reconciliation.calculate_differences,
        expected_balances=expected_balances,
    )
    namespace = {
        "db": SimpleNamespace(cash_reconciliations=Reconciliations()),
        "cash_reconciliation": reconciliation_module,
        "DuplicateKeyError": DuplicateKeyError,
        "HTTPException": HTTPException,
        "Depends": lambda value: None,
        "get_current_user": lambda: None,
        "CashReconciliationCountIn": object,
        "company_id_of": lambda user: user.get("company_id"),
        "iso": lambda _value: "2026-01-01T10:00:00Z",
        "now_utc": lambda: None,
        "new_id": lambda: f"count-{len(records) + 1}",
    }
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(source), "exec"), namespace)

    async def run():
        admin = {"id": "admin-1", "name": "Beheerder", "role": "admin", "company_id": "company-a"}
        request_id = uuid.UUID("820cc141-4bd0-4c33-80b1-e77bb38747a9")
        body = SimpleNamespace(
            request_id=request_id,
            counted_balances={"SRD": 53325, "USD": 10, "EUR": 0},
            note="Kluis geteld",
        )
        first = await namespace["create_cash_reconciliation"](body, admin)
        retry = await namespace["create_cash_reconciliation"](body, admin)
        assert retry["id"] == first["id"]
        assert len(records) == 1

        changed_body = SimpleNamespace(
            request_id=request_id,
            counted_balances={"SRD": 50000, "USD": 10, "EUR": 0},
            note="Kluis geteld",
        )
        with pytest.raises(HTTPException) as duplicate:
            await namespace["create_cash_reconciliation"](changed_body, admin)
        assert duplicate.value.status_code == 409

        approved = await namespace["approve_cash_reconciliation"](first["id"], admin)
        assert approved["status"] == "approved"
        assert approved["differences"]["SRD"] == -7040

        second = await namespace["create_cash_reconciliation"](
            SimpleNamespace(
                request_id=uuid.UUID("f20cc141-4bd0-4c33-80b1-e77bb38747a9"),
                counted_balances={"SRD": 53325, "USD": 10, "EUR": 0},
                note="Nieuwe telling",
            ),
            admin,
        )
        current_expected["SRD"] += 1
        with pytest.raises(HTTPException) as stale:
            await namespace["approve_cash_reconciliation"](second["id"], admin)
        assert stale.value.status_code == 409
        assert records[-1]["status"] == "stale"

    asyncio.run(run())
