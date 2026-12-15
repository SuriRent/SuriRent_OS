import asyncio
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

import cash_history


class Cursor:
    def __init__(self, rows):
        self.rows = rows

    async def to_list(self, _limit):
        return self.rows


class Collection:
    def __init__(self, rows):
        self.rows = rows

    def find(self, query, projection):
        def matches(row):
            for key, value in query.items():
                if key == "payouts.cash_enabled":
                    if not any(p.get("cash_enabled") for p in row.get("payouts", [])):
                        return False
                elif isinstance(value, dict):
                    if "$in" in value and row.get(key) not in value["$in"]:
                        return False
                    if "$ne" in value and row.get(key) == value["$ne"]:
                        return False
                    if "$gt" in value and not row.get(key, 0) > value["$gt"]:
                        return False
                elif row.get(key) != value:
                    return False
            return True
        return Cursor([row for row in self.rows if matches(row)])

    async def find_one(self, query, projection=None, **_kwargs):
        cursor = self.find(query, projection or {})
        return next(iter(cursor.rows), None)


def test_reconstruction_includes_all_sources_and_uses_surinaamse_time():
    db = SimpleNamespace(
        kasgeld=Collection([
            {"company_id": "a", "type": "in", "currency": "SRD", "amount": 100, "entry_date": "2026-10-22"},
            {"company_id": "a", "type": "out", "currency": "SRD", "amount": 20, "entry_date": "2026-10-23"},
            {"company_id": "b", "type": "in", "amount": 999, "entry_date": "2026-10-22"},
        ]),
        payments=Collection([
            {"company_id": "a", "status": "approved", "amount": 10, "method": "bank", "paid_at": "2026-10-23T02:00:00+00:00"},
            {"company_id": "a", "status": "approved", "amount": 50, "method": "borgverrekening", "paid_at": "2026-10-22"},
            {"company_id": "a", "status": "pending", "amount": 50, "paid_at": "2026-10-22"},
        ]),
        deposits=Collection([
            {"company_id": "a", "amount": 30, "created_at": "2026-10-22T12:00:00+00:00"},
            {"company_id": "a", "amount": 40, "cash_excluded": True, "created_at": "2026-10-22",
             "cash_status_history": [{"excluded": True, "before_excluded": False, "changed_at": "2026-10-22"}]},
        ]),
        salary_periods=Collection([{"company_id": "a", "currency": "SRD", "payouts": [
            {"amount_cents": 500, "cash_enabled": True, "created_at": "2026-10-22",
             "reversed": True, "reversed_at": "2026-10-23"},
        ]}]),
    )
    before = asyncio.run(cash_history.reconstruct(db, {"company_id": "a"}, "2026-10-22"))
    assert before["balances"]["SRD"] == 135
    after = asyncio.run(cash_history.reconstruct(db, {"company_id": "a"}, "2026-10-23"))
    assert after["balances"]["SRD"] == 120


def test_reconstruction_applies_deposit_cash_status_at_the_requested_date():
    db = SimpleNamespace(
        kasgeld=Collection([]), payments=Collection([]),
        deposits=Collection([{
            "company_id": "a", "amount": 30, "currency": "SRD", "created_at": "2026-10-22",
            "cash_excluded": False,
            "cash_status_history": [
                {"excluded": True, "before_excluded": False, "changed_at": "2026-10-23"},
                {"excluded": False, "before_excluded": True, "changed_at": "2026-10-24"},
            ],
        }]),
        salary_periods=Collection([]),
    )

    before_exclusion = asyncio.run(cash_history.reconstruct(db, {"company_id": "a"}, "2026-10-22"))
    excluded = asyncio.run(cash_history.reconstruct(db, {"company_id": "a"}, "2026-10-23"))
    included_again = asyncio.run(cash_history.reconstruct(db, {"company_id": "a"}, "2026-10-24"))

    assert before_exclusion["balances"]["SRD"] == 30
    assert excluded["balances"]["SRD"] == 0
    assert included_again["balances"]["SRD"] == 30


def test_reconstruction_rejects_deposit_cash_status_without_a_timestamp():
    db = SimpleNamespace(
        kasgeld=Collection([]), payments=Collection([]),
        deposits=Collection([{
            "company_id": "a", "amount": 30, "currency": "SRD", "created_at": "2026-10-22",
            "cash_status_history": [{"excluded": True}],
        }]),
        salary_periods=Collection([]),
    )

    with pytest.raises(HTTPException) as error:
        asyncio.run(cash_history.reconstruct(db, {"company_id": "a"}, "2026-10-22"))

    assert error.value.status_code == 409


def test_reconstruction_rejects_excluded_legacy_deposit_without_status_history():
    db = SimpleNamespace(
        kasgeld=Collection([]), payments=Collection([]),
        deposits=Collection([{
            "company_id": "a", "amount": 30, "cash_excluded": True, "created_at": "2026-10-22",
        }]),
        salary_periods=Collection([]),
    )

    with pytest.raises(HTTPException) as error:
        asyncio.run(cash_history.reconstruct(db, {"company_id": "a"}, "2026-10-22"))

    assert error.value.status_code == 409
    assert "wijzigingshistorie ontbreekt" in error.value.detail


def test_reconstruction_rejects_bad_dates_instead_of_guessing():
    db = SimpleNamespace(
        kasgeld=Collection([{"company_id": "a", "type": "in", "amount": 10}]),
        payments=Collection([]), deposits=Collection([]), salary_periods=Collection([]),
    )
    with pytest.raises(HTTPException) as error:
        asyncio.run(cash_history.reconstruct(db, {"company_id": "a"}, "2026-10-22"))
    assert error.value.status_code == 409
    with pytest.raises(HTTPException) as error:
        asyncio.run(cash_history.reconstruct(db, {"company_id": "a"}, "not-a-date"))
    assert error.value.status_code == 400
    with pytest.raises(HTTPException) as error:
        asyncio.run(cash_history.reconstruct(db, {}, "2026-10-22"))
    assert error.value.status_code == 400


def test_history_prefers_the_transactional_snapshot_for_the_requested_day():
    db = SimpleNamespace(cash_balance_snapshots=Collection([{
        "company_id": "a", "snapshot_date": "2026-10-22",
        "captured_at": "2026-10-23T02:59:00+00:00",
        "balances": {"SRD": 10670, "USD": 0, "EUR": 0},
    }]))

    result = asyncio.run(cash_history.history(db, {"company_id": "a"}, "2026-10-22"))

    assert result == {
        "date": "2026-10-22", "source": "snapshot",
        "captured_at": "2026-10-23T02:59:00+00:00",
        "balances": {"SRD": 10670, "USD": 0, "EUR": 0},
    }


def test_snapshot_capture_uses_snapshot_read_and_majority_write_concerns():
    class Session:
        options = {}

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return False

        async def with_transaction(self, callback, **options):
            self.options = options
            return await callback(self)

    class Client:
        async def start_session(self):
            return session

    class Snapshots:
        rows = []

        async def update_one(self, query, update, **_kwargs):
            if not any(row["company_id"] == query["company_id"]
                       and row["snapshot_date"] == query["snapshot_date"] for row in self.rows):
                self.rows.append(update["$setOnInsert"])

        async def find_one(self, query, *_args, **_kwargs):
            return next((row for row in self.rows if row["company_id"] == query["company_id"]
                         and row["snapshot_date"] == query["snapshot_date"]), None)

    session = Session()
    snapshots = Snapshots()
    db = SimpleNamespace(cash_balance_snapshots=snapshots)
    balance = {"SRD": 100, "USD": 0, "EUR": 0}

    async def read_balance(scope, *, session):
        assert scope == {"company_id": "a"}
        assert session is not None
        return balance

    result = asyncio.run(cash_history.capture_snapshot(db, Client(), "a", read_balance))

    assert result["balances"] == balance
    assert session.options["read_concern"].level == "snapshot"
    assert session.options["write_concern"].document == {"w": "majority"}
