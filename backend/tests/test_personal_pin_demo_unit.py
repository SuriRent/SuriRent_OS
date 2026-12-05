import ast
import asyncio
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import HTTPException


@pytest.fixture
def auth():
    # Load only the PIN handlers, without server startup or a database connection.
    source = Path(__file__).resolve().parents[1] / "server.py"
    names = {"_is_demo_account", "personal_pin_status", "personal_pin_setup"}
    nodes = [
        node for node in ast.parse(source.read_text(encoding="utf-8")).body
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in names
    ]
    for node in nodes:
        node.decorator_list = []
    namespace = {
        "DEMO_EMAIL": "configured-demo@example.test",
        "Depends": lambda dependency: None,
        "get_current_user": lambda: None,
        "_PinSetupIn": SimpleNamespace,
        "HTTPException": HTTPException,
        "datetime": datetime,
        "timezone": timezone,
        "hash_password": Mock(return_value="hashed-test-pin"),
        "_check_employee_pin_unique": AsyncMock(),
        "db": SimpleNamespace(users=SimpleNamespace(
            find_one=AsyncMock(return_value={}),
            update_one=AsyncMock(),
        )),
    }
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(source), "exec"), namespace)
    return SimpleNamespace(**namespace)


@pytest.mark.parametrize("has_pin", [False, True])
@pytest.mark.parametrize("identity", [
    {"email": "flagged-demo@example.test", "is_demo": True},
    {"email": " CONFIGURED-DEMO@example.test "},
])
def test_demo_status_disables_setup_without_faking_pin_presence(auth, identity, has_pin):
    auth.db.users.find_one.return_value = {"personal_pin_hash": "existing-hash"} if has_pin else {}

    status = asyncio.run(auth.personal_pin_status({"id": "demo-user", **identity}))

    assert status == {"has_pin": has_pin, "setup_allowed": False}


@pytest.mark.parametrize("has_pin", [False, True])
def test_regular_account_still_allows_personal_pin_setup(auth, has_pin):
    auth.db.users.find_one.return_value = {"personal_pin_hash": "existing-hash"} if has_pin else {}

    status = asyncio.run(auth.personal_pin_status({"id": "owner", "email": "owner@example.test"}))

    assert status == {"has_pin": has_pin, "setup_allowed": True}


@pytest.mark.parametrize("identity", [
    {"email": "flagged-demo@example.test", "is_demo": True},
    {"email": "configured-demo@example.test"},
])
def test_demo_visitor_cannot_save_a_pin_on_the_shared_account(auth, identity):
    with pytest.raises(HTTPException) as error:
        asyncio.run(auth.personal_pin_setup(SimpleNamespace(pin="4826"), {"id": "demo-user", **identity}))

    assert error.value.status_code == 403
    auth.hash_password.assert_not_called()
    auth._check_employee_pin_unique.assert_not_awaited()
    auth.db.users.update_one.assert_not_awaited()


def test_regular_account_can_still_save_a_personal_pin(auth):
    user = {"id": "owner", "email": "owner@example.test", "company_id": "company-1"}

    result = asyncio.run(auth.personal_pin_setup(SimpleNamespace(pin="4826"), user))

    assert result["ok"] is True
    auth._check_employee_pin_unique.assert_awaited_once_with(
        "company-1", "4826", exclude_eid=None, exclude_uid="owner",
    )
    query, update = auth.db.users.update_one.await_args.args
    assert query == {"id": "owner"}
    assert update["$set"]["personal_pin_hash"] == "hashed-test-pin"
