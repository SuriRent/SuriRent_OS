import ast
import asyncio
import json
import logging
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import Depends, HTTPException


ROOT = Path(__file__).resolve().parents[1]


def load_functions(file, names, namespace):
    source = ROOT / file
    nodes = [node for node in ast.parse(source.read_text(encoding="utf-8")).body
             if isinstance(node, ast.AsyncFunctionDef) and node.name in names]
    for node in nodes:
        node.decorator_list = []
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(source), "exec"), namespace)
    return namespace


def run(coro):
    return asyncio.run(coro)


def test_windows_fcm_payload_does_not_use_android_options():
    post = AsyncMock(return_value=SimpleNamespace(is_success=True))
    ns = load_functions("fcm_service.py", {"_send_one"}, {
        "asyncio": asyncio, "httpx": httpx, "json": json,
        "_access_token": AsyncMock(return_value="test"),
        "_limit": asyncio.Semaphore(20), "_PROJECT_ID": "project",
        "_http": lambda: SimpleNamespace(post=post),
    })
    assert run(ns["_send_one"]("token", "Titel", "Tekst", {"url": "/admin"}, platform="windows")) == "ok"
    message = post.await_args.kwargs["json"]["message"]
    assert message["notification"] == {"title": "Titel", "body": "Tekst"}
    assert message["data"] == {"url": "/admin"}
    assert "android" not in message


def test_fcm_reports_send_exceptions_without_logging_sensitive_data(caplog):
    async def send(token, *args, **kwargs):
        if token == "broken":
            raise ValueError("private credentials")
        return "ok"

    ns = load_functions("fcm_service.py", {"send_fcm"}, {
        "asyncio": asyncio, "fcm_configured": lambda: True,
        "_send_one": send, "_logger": logging.getLogger("uvicorn.error"),
    })
    with caplog.at_level(logging.ERROR, logger="uvicorn.error"):
        result = run(ns["send_fcm"](["broken", "working"], "Titel", "Tekst"))
    assert result == {"sent": 1, "unregistered": []}
    assert "ValueError" in caplog.text
    assert "private credentials" not in caplog.text
    assert "broken" not in caplog.text


def test_windows_dispatch_limits_recipients_to_eligible_users():
    found = []

    class Tokens:
        def find(self, query, projection):
            found.append(query)
            return SimpleNamespace(to_list=AsyncMock(return_value=[{"token": "one"}]))

    send = AsyncMock(return_value=1)
    ns = load_functions("server.py", {"_fcm_notify_windows"}, {
        "db": SimpleNamespace(fcm_tokens=Tokens()), "fcm_configured": lambda: True,
        "_fcm_send_and_clean": send,
    })
    assert run(ns["_fcm_notify_windows"]("company", ["alice"], "Titel", "Tekst", {"kind": "payment"})) == 1
    assert found == [{"company_id": "company", "user_id": {"$in": ["alice"]}, "platform": "windows"}]
    assert send.await_args.kwargs["platform"] == "windows"


def test_windows_status_and_test_are_scoped_to_user_and_company():
    query = []
    send = AsyncMock(return_value=1)

    async def find_one(filters, projection):
        query.append(filters)
        return {"_id": "device"} if filters["user_id"] == "alice" else None

    ns = load_functions("server.py", {"fcm_windows_status", "fcm_windows_test"}, {
        "Depends": Depends, "get_current_user": lambda: None, "HTTPException": HTTPException,
        "FcmRegisterIn": object, "db": SimpleNamespace(fcm_tokens=SimpleNamespace(find_one=find_one)),
        "_fcm_windows_admin": lambda user: user["company_id"], "fcm_configured": lambda: True,
        "_fcm_send_and_clean": send,
    })
    body = SimpleNamespace(token="device-token")
    alice = {"id": "alice", "company_id": "company"}
    assert run(ns["fcm_windows_test"](body, alice)) == {"sent": 1}
    assert query[0] == {"token": "device-token", "user_id": "alice", "company_id": "company", "platform": "windows"}
    with pytest.raises(HTTPException) as error:
        run(ns["fcm_windows_test"](body, {"id": "bob", "company_id": "company"}))
    assert error.value.status_code == 404
    assert send.await_count == 1


def test_windows_session_rejects_staff_and_impersonation():
    source = ROOT / "server.py"
    nodes = [node for node in ast.parse(source.read_text(encoding="utf-8")).body
             if isinstance(node, ast.FunctionDef) and node.name == "_fcm_windows_admin"]
    ns = {"HTTPException": HTTPException, "_fcm_admin": lambda user: user["company_id"]}
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(source), "exec"), ns)
    assert ns["_fcm_windows_admin"]({"company_id": "company"}) == "company"
    for user in ({"staff": True}, {"original_user_id": "other"}):
        with pytest.raises(HTTPException) as error:
            ns["_fcm_windows_admin"](user)
        assert error.value.status_code == 403
