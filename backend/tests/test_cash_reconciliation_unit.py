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

    assert expected == {"SRD": 75.0, "USD": 2.0, "EUR": 0.0}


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
    names = {"_cash_reconciliation_company", "create_cash_reconciliation", "approve_cash_reconciliation",
             "delete_cash_reconciliation"}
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

    current_expected = {"SRD": 60365.0, "USD": 10.0, "EUR": -60.0}
    expected_balances = AsyncMock(side_effect=lambda *_args: dict(current_expected))
    reconciliation_module = SimpleNamespace(
        normalize_counted_balances=cash_reconciliation.normalize_counted_balances,
        calculate_differences=cash_reconciliation.calculate_differences,
        expected_balances=expected_balances,
        CASH_BASIS_VERSION=cash_reconciliation.CASH_BASIS_VERSION,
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
        assert approved["differences"]["EUR"] == 60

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

        records.append({
            "id": "legacy", "company_id": "company-a", "status": "pending_approval",
        })
        with pytest.raises(HTTPException) as legacy:
            await namespace["approve_cash_reconciliation"]("legacy", admin)
        assert legacy.value.status_code == 409
        assert records[-1]["status"] == "pending_approval"

        staff = {
            "id": "admin-1", "role": "admin", "company_id": "company-a", "staff": True,
            "kiosk_account_id": "employee:staff-1", "name": "Medewerker",
        }
        staff_count = await namespace["create_cash_reconciliation"](
            SimpleNamespace(
                request_id=uuid.UUID("d20cc141-4bd0-4c33-80b1-e77bb38747a9"),
                counted_balances={"SRD": 53325, "USD": 10, "EUR": 0},
                note="Geteld door medewerker",
            ), staff,
        )
        assert staff_count["status"] == "pending_approval"
        assert staff_count["recorded_by"] == "employee:staff-1"
        assert staff_count["recorded_by_name"] == "Medewerker"
        for action in ("approve_cash_reconciliation", "delete_cash_reconciliation"):
            with pytest.raises(HTTPException) as denied:
                await namespace[action](staff_count["id"], staff)
            assert denied.value.status_code == 403
        assert records[-1]["status"] == "pending_approval"
        with pytest.raises(HTTPException) as impersonation:
            await namespace["create_cash_reconciliation"](body, {**staff, "original_user_id": "support"})
        assert impersonation.value.status_code == 403

    asyncio.run(run())


def test_method_summary_separates_unknown_and_protects_legacy_approvals():
    rows = {
        "kasgeld": [{"type": "in", "amount": 100, "currency": "SRD"}],
        "payments": [
            {"status": "approved", "method": "contant", "amount": 20, "currency": "SRD"},
            {"status": "approved", "method": "bank", "amount": 30, "currency": "SRD"},
            {"status": "approved", "method": "pin", "amount": 40, "currency": "USD"},
            {"status": "approved", "method": "uni5pay_qr", "amount": 50, "currency": "SRD"},
            {"status": "approved", "method": "uni5pay_link", "amount": 5, "currency": "SRD"},
            {"status": "approved", "method": "mope", "amount": 9, "currency": "SRD"},
            {"status": "approved", "method": "creditcard", "amount": 11, "currency": "USD"},
            {"status": "approved", "method": "ideal", "amount": 12, "currency": "EUR"},
            {"status": "approved", "method": "stripe", "amount": 13, "currency": "EUR"},
            {"status": "approved", "method": " Borgverrekening ", "amount": 60, "currency": "SRD"},
            {"status": "approved", "method": "new-provider", "amount": 5, "currency": "EUR"},
        ],
        "deposits": [
            {"amount": 10, "currency": "SRD", "method": None},
            {"amount": 7, "currency": "SRD", "method": "bank"},
            {"amount": 1000, "currency": "SRD", "method": None, "cash_excluded": True},
        ],
        "salary_periods": [],
        "cash_reconciliations": [],
    }

    class Collection:
        def __init__(self, name):
            self.name = name

        def find(self, query, _projection):
            assert query["company_id"] == "company-a"
            return self

        async def to_list(self, _limit):
            return rows[self.name]

    db = SimpleNamespace(**{name: Collection(name) for name in rows})

    async def run():
        result = await cash_reconciliation.method_summary(db, "company-a")
        assert result["cash"]["SRD"] == 120
        assert result["unknown"]["SRD"] == 10
        assert result["unknown"]["EUR"] == 5
        assert result["bank"]["SRD"] == 37
        assert result["pin"]["USD"] == 40
        assert result["online"]["SRD"] == 64
        assert result["online_details"]["uni5pay"]["SRD"] == 55
        assert result["online_details"]["mope"]["SRD"] == 9
        assert result["online_details"]["creditcard"]["USD"] == 11
        assert result["online_details"]["ideal"]["EUR"] == 12
        assert result["online_details"]["stripe"]["EUR"] == 13
        assert result["registered_total"] == {"SRD": 221.0, "USD": 51.0, "EUR": 25.0}
        rows["cash_reconciliations"].append({"differences": {"SRD": 3}})
        result = await cash_reconciliation.method_summary(db, "company-a")
        assert result["cash"] is None
        assert result["registered_total"] is None
        assert result["cash_error"] == cash_reconciliation.LEGACY_APPROVAL_MESSAGE
        with pytest.raises(HTTPException) as error:
            await cash_reconciliation.expected_balances(db, "company-a")
        assert error.value.status_code == 409
        rows["cash_reconciliations"][0]["cash_basis_version"] = cash_reconciliation.CASH_BASIS_VERSION
        assert (await cash_reconciliation.expected_balances(db, "company-a"))["SRD"] == 123

    asyncio.run(run())


def test_delete_count_preserves_audit_and_rejects_approved_or_other_company():
    source = Path(__file__).resolve().parents[1] / "server.py"
    names = {"_cash_reconciliation_company", "delete_cash_reconciliation"}
    nodes = [node for node in ast.parse(source.read_text(encoding="utf-8")).body
             if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in names]
    for node in nodes:
        node.decorator_list = []

    records = [
        {"id": "pending", "company_id": "company-a", "status": "pending_approval", "note": "Test"},
        {"id": "stale", "company_id": "company-a", "status": "stale"},
        {"id": "approved", "company_id": "company-a", "status": "approved"},
        {"id": "other", "company_id": "company-b", "status": "pending_approval"},
    ]

    class Reconciliations:
        async def find_one_and_update(self, query, update, **_kwargs):
            for record in records:
                if (record["id"] == query["id"] and record["company_id"] == query["company_id"]
                        and record["status"] in query["status"]["$in"]):
                    record.update(update["$set"])
                    return dict(record)
            return None

    namespace = {
        "db": SimpleNamespace(cash_reconciliations=Reconciliations()),
        "HTTPException": HTTPException,
        "Depends": lambda value: None,
        "get_current_user": lambda: None,
        "company_id_of": lambda user: user.get("company_id"),
        "iso": lambda _value: "2026-01-01T10:00:00Z",
        "now_utc": lambda: None,
    }
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(source), "exec"), namespace)

    async def run():
        admin = {"id": "admin-1", "name": "Beheerder", "role": "admin", "company_id": "company-a"}
        for count_id in ("pending", "stale"):
            assert await namespace["delete_cash_reconciliation"](count_id, admin) == {"ok": True}
        assert records[0]["status"] == "deleted"
        assert records[0]["note"] == "Test"
        assert records[0]["deleted_by"] == "admin-1"
        assert records[0]["deleted_at"] == "2026-01-01T10:00:00Z"
        for count_id in ("pending", "approved", "other"):
            with pytest.raises(HTTPException) as error:
                await namespace["delete_cash_reconciliation"](count_id, admin)
            assert error.value.status_code == 409
        assert records[2]["status"] == "approved"
        with pytest.raises(HTTPException) as error:
            await namespace["delete_cash_reconciliation"](
                "other", {"id": "staff", "role": "staff", "company_id": "company-b"},
            )
        assert error.value.status_code == 403

    asyncio.run(run())


def test_deleted_counts_are_hidden_from_reconciliation_history():
    source = Path(__file__).resolve().parents[1] / "server.py"
    names = {"_cash_reconciliation_company", "get_cash_reconciliation"}
    nodes = [node for node in ast.parse(source.read_text(encoding="utf-8")).body
             if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in names]
    for node in nodes:
        node.decorator_list = []
    records = [
        {"id": "visible", "company_id": "company-a", "status": "pending_approval"},
        {"id": "deleted", "company_id": "company-a", "status": "deleted"},
        {"id": "other", "company_id": "company-b", "status": "pending_approval"},
    ]

    class Cursor:
        def __init__(self, query):
            self.query = query

        def sort(self, *_args):
            return self

        async def to_list(self, _limit):
            return [record for record in records
                    if record["company_id"] == self.query["company_id"]
                    and record["status"] != self.query["status"]["$ne"]]

    expected = AsyncMock(return_value={})
    namespace = {
        "db": SimpleNamespace(cash_reconciliations=SimpleNamespace(find=lambda query, _projection: Cursor(query))),
        "cash_reconciliation": SimpleNamespace(
            expected_balances=expected,
            LEGACY_APPROVAL_MESSAGE=cash_reconciliation.LEGACY_APPROVAL_MESSAGE,
        ),
        "HTTPException": HTTPException,
        "Depends": lambda value: None,
        "get_current_user": lambda: None,
        "company_id_of": lambda user: user.get("company_id"),
    }
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(source), "exec"), namespace)
    async def run():
        admin = {"id": "admin-1", "role": "admin", "company_id": "company-a"}
        result = await namespace["get_cash_reconciliation"](admin)
        assert [record["id"] for record in result["counts"]] == ["visible"]
        staff = {"id": "admin-1", "role": "admin", "staff": True, "company_id": "company-a",
                 "kiosk_account_id": "employee:staff-1"}
        result = await namespace["get_cash_reconciliation"](staff)
        assert [record["id"] for record in result["counts"]] == ["visible"]
        other_staff = {**staff, "company_id": "company-b"}
        result = await namespace["get_cash_reconciliation"](other_staff)
        assert [record["id"] for record in result["counts"]] == ["other"]
        for forbidden in (
            {"id": "bookkeeper", "role": "boekhouder", "company_id": "company-a"},
            {**staff, "original_user_id": "support"},
        ):
            with pytest.raises(HTTPException) as denied:
                await namespace["get_cash_reconciliation"](forbidden)
            assert denied.value.status_code == 403
        expected.side_effect = HTTPException(status_code=409, detail=cash_reconciliation.LEGACY_APPROVAL_MESSAGE)
        result = await namespace["get_cash_reconciliation"](admin)
        assert result["expected_balances"] is None
        assert result["cash_error"] == cash_reconciliation.LEGACY_APPROVAL_MESSAGE
        assert [record["id"] for record in result["counts"]] == ["visible"]
        expected.side_effect = HTTPException(status_code=409, detail="Invalid amount")
        with pytest.raises(HTTPException, match="Invalid amount"):
            await namespace["get_cash_reconciliation"](admin)

    asyncio.run(run())
