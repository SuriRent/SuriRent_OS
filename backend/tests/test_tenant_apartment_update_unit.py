import ast
import asyncio
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException


def load_update(tenants):
    source = Path(__file__).resolve().parents[1] / "server.py"
    node = next(n for n in ast.parse(source.read_text(encoding="utf-8")).body
                if isinstance(n, ast.AsyncFunctionDef) and n.name == "update_tenant")
    node.decorator_list = []
    namespace = {
        "TenantIn": object, "Depends": lambda value: None, "get_current_user": None,
        "db": SimpleNamespace(tenants=tenants), "scope": lambda user: {"company_id": user["company_id"]},
        "HTTPException": HTTPException, "_enrich_tenant": AsyncMock(side_effect=lambda row: row),
    }
    exec(compile(ast.Module(body=[node], type_ignores=[]), str(source), "exec"), namespace)
    return namespace["update_tenant"]


def test_tenant_update_rejects_apartment_change_without_writing():
    tenants = SimpleNamespace(find_one=AsyncMock(return_value={"apartment_id": "a1"}),
                              find_one_and_update=AsyncMock())
    body = SimpleNamespace(model_dump=lambda: {"name": "Test", "apartment_id": "a2"})
    with pytest.raises(HTTPException) as error:
        asyncio.run(load_update(tenants)("t1", body, {"company_id": "c1"}))
    assert error.value.status_code == 409
    tenants.find_one_and_update.assert_not_awaited()


def test_tenant_update_allows_unchanged_apartment_and_guards_concurrent_changes():
    tenants = SimpleNamespace(find_one=AsyncMock(return_value={"apartment_id": "a1"}),
                              find_one_and_update=AsyncMock(return_value={"id": "t1"}))
    body = SimpleNamespace(model_dump=lambda: {"name": "Test", "apartment_id": "a1"})
    result = asyncio.run(load_update(tenants)("t1", body, {"company_id": "c1"}))
    assert result["id"] == "t1"
    assert tenants.find_one_and_update.await_args.args[0]["apartment_id"] == "a1"
    tenants.find_one_and_update.return_value = None
    with pytest.raises(HTTPException) as error:
        asyncio.run(load_update(tenants)("t1", body, {"company_id": "c1"}))
    assert error.value.status_code == 409
