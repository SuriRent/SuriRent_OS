import ast
import asyncio
from pathlib import Path
from types import SimpleNamespace
from typing import Optional
from unittest.mock import AsyncMock, Mock

from fastapi import Depends, Query


def load_function(filename, name, namespace):
    source = Path(__file__).resolve().parents[1] / filename
    tree = ast.parse(source.read_text(encoding="utf-8"))
    node = next(item for item in ast.walk(tree) if isinstance(item, ast.AsyncFunctionDef) and item.name == name)
    node.decorator_list = []
    namespace.update({"Optional": Optional, "Depends": Depends, "Query": Query, "get_current_user": lambda: None})
    exec(compile(ast.Module(body=[node], type_ignores=[]), str(source), "exec"), namespace)
    return namespace[name]


def test_tenant_payment_list_paginates_with_stable_order_and_scope():
    cursor = SimpleNamespace(to_list=AsyncMock(return_value=[]))
    cursor.sort = Mock(return_value=cursor)
    cursor.skip = Mock(return_value=cursor)
    find = Mock(return_value=cursor)
    list_payments = load_function("server.py", "list_payments", {
        "db": SimpleNamespace(payments=SimpleNamespace(find=find)),
        "scope": lambda user: {"company_id": user["company_id"]},
        "_enrich_payments_bulk": AsyncMock(return_value=[]),
    })
    asyncio.run(list_payments(user={"company_id": "company-1"}, tenant_id="tenant-1",
                              status="all", limit=100, offset=100))
    find.assert_called_once_with({"company_id": "company-1", "tenant_id": "tenant-1"}, {"_id": 0})
    cursor.sort.assert_called_once_with([("paid_at", -1), ("id", -1)])
    cursor.skip.assert_called_once_with(100)
    cursor.to_list.assert_awaited_once_with(100)


def test_tenant_plan_list_is_unlimited_without_changing_global_limit():
    cursor = SimpleNamespace(to_list=AsyncMock(return_value=[]))
    cursor.sort = Mock(return_value=cursor)
    find = Mock(return_value=cursor)
    list_plans = load_function("payment_plans.py", "list_plans", {
        "db": SimpleNamespace(payment_plans=SimpleNamespace(find=find)),
        "scope": lambda user: {"company_id": user["company_id"]},
        "_prefetch_plans": AsyncMock(return_value={}),
        "_enrich_plan": AsyncMock(),
    })
    user = {"company_id": "company-1"}
    asyncio.run(list_plans(status=None, tenant_id="tenant-1", user=user))
    find.assert_called_with({"company_id": "company-1", "tenant_id": "tenant-1"}, {"_id": 0})
    cursor.to_list.assert_awaited_with(None)
    asyncio.run(list_plans(status=None, tenant_id=None, user=user))
    cursor.to_list.assert_awaited_with(2000)
