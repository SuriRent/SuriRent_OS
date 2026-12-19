import ast
import asyncio
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Optional
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException


@pytest.fixture
def receipt():
    source = Path(__file__).resolve().parents[1] / "server.py"
    node = next(n for n in ast.parse(source.read_text(encoding="utf-8")).body
                if isinstance(n, ast.AsyncFunctionDef) and n.name == "_kasgeld_receipt_data")
    entry = {
        "id": "entry", "company_id": "a", "type": "out", "amount": 10,
        "currency": "EUR", "balance_after": 15, "created_at": "2026-01-01T00:00:00+00:00",
    }
    db = SimpleNamespace(
        kasgeld=SimpleNamespace(find_one=AsyncMock(return_value=entry)),
        companies=SimpleNamespace(find_one=AsyncMock(return_value={"name": "Bedrijf"})),
        company_settings=SimpleNamespace(find_one=AsyncMock(return_value={})),
    )
    summary = AsyncMock(return_value={
        "registered_total": {"SRD": 999, "USD": 0, "EUR": 25}, "cash_error": None,
    })
    namespace = {
        "db": db, "Optional": Optional, "HTTPException": HTTPException,
        "datetime": datetime, "timedelta": timedelta, "timezone": timezone,
        "kiosk_scope": lambda session: {"company_id": session["company_id"]},
        "utility_cash": SimpleNamespace(VISIBLE_CASH={"visible": True}),
        "_receipt_fonts": lambda _: ("groot", (1, 1, 1), 1),
        "_kiosk_device_config": AsyncMock(return_value={"printer": "kt-v520", "paper_width": 58}),
        "cash_reconciliation": SimpleNamespace(method_summary=summary),
        "_custom_bon_lines": lambda *args: [], "_bottom_pad": lambda *args: [],
        "_pick_layout": lambda *args: None,
    }
    exec(compile(ast.Module(body=[node], type_ignores=[]), str(source), "exec"), namespace)
    return namespace, db, summary


def test_reprint_uses_current_company_currency_balance_instead_of_saved_snapshot(receipt):
    namespace, db, balances = receipt
    render = namespace["_kasgeld_receipt_data"]
    first = asyncio.run(render("entry", {"company_id": "a"}))
    balances.return_value["registered_total"]["EUR"] = 42.5
    second = asyncio.run(render("entry", {"company_id": "a"}, force_ktp=True))
    first_text = "\n".join(line["text"] for line in first["lines"])
    second_text = "\n".join(line["text"] for line in second["lines"])
    assert "Actueel kassaldo:" in first_text
    assert "EUR 25,00" in first_text
    assert "EUR 42,50" in second_text
    assert "EUR 15,00" not in second_text
    assert all(len(line["text"]) <= second["cols"] for line in second["lines"]
               if "kassaldo" in line["text"].lower() or "EUR 42,50" in line["text"])
    balances.assert_awaited_with(db, "a")
    assert db.kasgeld.find_one.await_args.args[0]["company_id"] == "a"


def test_legacy_entry_without_snapshot_and_custom_layout_use_current_balance(receipt):
    namespace, db, _ = receipt
    db.kasgeld.find_one.return_value.pop("balance_after")
    namespace["_pick_layout"] = lambda *args: {"blocks": []}
    namespace["_render_layout"] = lambda blocks, values, *args: [{"text": values["kassaldo"]}]
    data = asyncio.run(namespace["_kasgeld_receipt_data"]("entry", {"company_id": "a"}))
    assert data["lines"] == [{"text": "EUR 25,00"}]


def test_hidden_balance_does_not_fetch_or_print_it(receipt):
    namespace, _, balances = receipt
    data = asyncio.run(namespace["_kasgeld_receipt_data"](
        "entry", {"company_id": "a"}, opts={"show_balance": False},
    ))
    assert not any("kassaldo" in line["text"].lower() for line in data["lines"])
    balances.assert_not_awaited()


def test_unavailable_or_unknown_balance_does_not_print_zero(receipt):
    namespace, _, summary = receipt
    summary.return_value = {"registered_total": None, "cash_error": "Controleer eerdere kluistellingen."}
    with pytest.raises(HTTPException) as unavailable:
        asyncio.run(namespace["_kasgeld_receipt_data"]("entry", {"company_id": "a"}))
    assert unavailable.value.status_code == 409
    assert unavailable.value.detail == "Controleer eerdere kluistellingen."
    summary.return_value = {"registered_total": {"SRD": 10}, "cash_error": None}
    with pytest.raises(HTTPException) as unknown:
        asyncio.run(namespace["_kasgeld_receipt_data"]("entry", {"company_id": "a"}))
    assert unknown.value.status_code == 409


def test_receipt_requires_company_and_existing_entry(receipt):
    namespace, db, balances = receipt
    with pytest.raises(HTTPException) as missing_company:
        asyncio.run(namespace["_kasgeld_receipt_data"]("entry", {}))
    assert missing_company.value.status_code == 400
    db.kasgeld.find_one.return_value = None
    with pytest.raises(HTTPException) as missing_entry:
        asyncio.run(namespace["_kasgeld_receipt_data"]("entry", {"company_id": "b"}))
    assert missing_entry.value.status_code == 404
    balances.assert_not_awaited()
