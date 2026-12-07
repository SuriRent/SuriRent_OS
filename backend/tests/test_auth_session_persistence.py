import ast
import asyncio
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Optional
from unittest.mock import AsyncMock, Mock

import jwt
import pytest
from fastapi import Depends, HTTPException, Request, Response

os.environ.setdefault("JWT_SECRET", "test-session-persistence-secret")
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from auth_utils import ACCESS_MIN, KIOSK_TOKEN_MIN, create_token, decode_token
from auth_utils import JWT_SECRET, extract_token


def test_admin_and_kiosk_sessions_have_no_token_expiry():
    assert ACCESS_MIN is None
    assert KIOSK_TOKEN_MIN is None
    for token_type, ttl in (("access", ACCESS_MIN), ("kiosk", KIOSK_TOKEN_MIN)):
        claims = decode_token(create_token({"sub": "user-1", "type": token_type}, ttl))
        assert "exp" not in claims


def test_previously_issued_expired_access_token_can_still_be_decoded():
    token = jwt.encode(
        {
            "sub": "user-1",
            "type": "access",
            "exp": datetime.now(timezone.utc) - timedelta(minutes=1),
        },
        os.environ["JWT_SECRET"],
        algorithm="HS256",
    )
    assert decode_token(token, verify_exp=False)["sub"] == "user-1"


def test_explicitly_timed_tokens_still_expire():
    token = create_token({"sub": "support-user", "type": "access", "original_user_id": "admin-1"}, -1)
    with pytest.raises(jwt.ExpiredSignatureError):
        decode_token(token)


@pytest.fixture
def kiosk_auth():
    source = Path(__file__).resolve().parents[1] / "server.py"
    names = {"personal_pin_login", "kiosk_pin", "admin_open_kiosk", "_staff_admin_token", "get_kiosk_session"}
    nodes = [node for node in ast.parse(source.read_text(encoding="utf-8")).body
             if isinstance(node, ast.AsyncFunctionDef) and node.name in names]
    for node in nodes:
        node.decorator_list = []
    employee = {"id": "employee-a", "name": "Medewerker", "company_id": "company-a", "kiosk_pin_hash": "1234"}
    owner = {"id": "owner-a", "email": "owner@example.test", "company_id": "company-a", "role": "admin"}
    kiosk_user = {"id": "kiosk-user-a", "email": "employee@example.test", "role": "kiosk",
                  "company_id": "company-a", "employee_id": employee["id"], "personal_pin_hash": "1234"}

    async def find_user(query, *args, **kwargs):
        return kiosk_user if "email" in query else owner

    namespace = {
        "Depends": Depends, "require_role": lambda *roles: lambda: None,
        "Request": Request, "Response": Response, "Optional": Optional, "HTTPException": HTTPException,
        "_PinLoginIn": SimpleNamespace, "PinIn": SimpleNamespace,
        "jwt": jwt, "JWT_SECRET": JWT_SECRET, "JWT_ALG": "HS256",
        "create_token": create_token, "extract_token": extract_token,
        "ACCESS_MIN": ACCESS_MIN, "KIOSK_TOKEN_MIN": KIOSK_TOKEN_MIN,
        "verify_password": lambda pin, hashed: pin == hashed,
        "_pin_throttle_check": Mock(), "_pin_throttle_clear": Mock(), "_pin_throttle_fail": Mock(),
        "_client_ip": lambda request: "test-client", "_require_plan_feature": AsyncMock(),
        "_invalidate_prior_sessions": AsyncMock(),
        "_set_access_cookie": Mock(), "company_id_of": lambda user: user.get("company_id"),
        "_company_billing_access": AsyncMock(return_value={"access_restricted": False}),
        "db": SimpleNamespace(
            users=SimpleNamespace(find_one=AsyncMock(side_effect=find_user)),
            employees=SimpleNamespace(
                find_one=AsyncMock(return_value=employee),
                find=Mock(return_value=SimpleNamespace(to_list=AsyncMock(return_value=[employee]))),
            ),
            companies=SimpleNamespace(find_one=AsyncMock(return_value={
                "id": "company-a", "slug": "bedrijf", "name": "Bedrijf",
            })),
        ),
    }
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(source), "exec"), namespace)
    return SimpleNamespace(**namespace)


def test_employee_email_pin_and_employee_kiosk_pin_keep_the_same_account_identity(kiosk_auth):
    request = Request({"type": "http", "headers": []})
    email_login = asyncio.run(kiosk_auth.personal_pin_login(
        SimpleNamespace(email="employee@example.test", pin="1234"), request, Response(),
    ))
    pin_login = asyncio.run(kiosk_auth.kiosk_pin(
        SimpleNamespace(pin="1234", company_id="company-a", company_slug=None), request, Response(),
    ))
    for result in (email_login, pin_login):
        assert decode_token(result["token"])["account_id"] == "employee:employee-a"
        assert decode_token(result["admin_token"])["kiosk_account_id"] == "employee:employee-a"
        authenticated = Request({"type": "http", "headers": [
            (b"authorization", f'Bearer {result["token"]}'.encode()),
        ]})
        assert asyncio.run(kiosk_auth.get_kiosk_session(authenticated))["account_id"] == "employee:employee-a"
    assert kiosk_auth._invalidate_prior_sessions.await_count == 2


def test_employee_kiosk_session_is_revoked_when_employee_is_inactive(kiosk_auth):
    token = create_token({"sub": "kiosk", "type": "kiosk", "company_id": "company-a",
                          "account_id": "employee:employee-a"}, KIOSK_TOKEN_MIN)
    kiosk_auth.db.employees.find_one.return_value = None
    request = Request({"type": "http", "headers": [(b"authorization", f"Bearer {token}".encode())]})
    with pytest.raises(HTTPException) as exc:
        asyncio.run(kiosk_auth.get_kiosk_session(request))
    assert exc.value.status_code == 403


@pytest.mark.parametrize("staff,expected", [(False, "user:owner-a"), (True, "employee:employee-a")])
def test_opening_kiosk_from_admin_keeps_staff_separate_from_company_owner(kiosk_auth, staff, expected):
    user = {"id": "owner-a", "company_id": "company-a", "role": "admin", "staff": staff,
            "kiosk_account_id": "employee:employee-a"}
    result = asyncio.run(kiosk_auth.admin_open_kiosk(
        Request({"type": "http", "headers": []}), Response(), user,
    ))
    assert decode_token(result["token"])["account_id"] == expected
