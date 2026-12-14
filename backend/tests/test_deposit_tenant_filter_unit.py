import ast
import asyncio
from pathlib import Path
from types import SimpleNamespace
from typing import Optional
from unittest.mock import AsyncMock, Mock

from fastapi import Depends


def test_deposit_list_scopes_tenant_query_and_cache_without_changing_default():
    source = Path(__file__).resolve().parents[1] / "server.py"
    node = next(node for node in ast.parse(source.read_text(encoding="utf-8")).body
                if isinstance(node, ast.AsyncFunctionDef) and node.name == "list_deposits")
    node.decorator_list = []
    cursor = SimpleNamespace(to_list=AsyncMock(return_value=[]))
    cursor.sort = Mock(return_value=cursor)
    find = Mock(return_value=cursor)
    cache_calls = []

    async def cached(name, user, compute, extra=""):
        cache_calls.append((name, user, extra))
        return await compute()

    namespace = {
        "db": SimpleNamespace(deposits=SimpleNamespace(find=find)),
        "scope": lambda user: {"company_id": user["company_id"]},
        "_by_id": AsyncMock(return_value={}), "_list_cached": cached,
        "asyncio": asyncio, "Depends": Depends, "get_current_user": lambda: None, "Optional": Optional,
    }
    exec(compile(ast.Module(body=[node], type_ignores=[]), str(source), "exec"), namespace)
    user = {"company_id": "company-1"}
    asyncio.run(namespace["list_deposits"](user=user, tenant_id="tenant-1"))
    find.assert_called_with({"company_id": "company-1", "tenant_id": "tenant-1"}, {"_id": 0})
    cursor.to_list.assert_awaited_with(None)
    assert cache_calls[-1] == ("deposits", user, "tenant-1")

    asyncio.run(namespace["list_deposits"](user=user))
    find.assert_called_with({"company_id": "company-1"}, {"_id": 0})
    cursor.to_list.assert_awaited_with(500)
    assert cache_calls[-1] == ("deposits", user, "")
