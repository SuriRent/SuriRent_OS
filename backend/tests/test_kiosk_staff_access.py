import ast
import asyncio
import re
import sys
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import Depends, HTTPException
from fastapi import Request
import jwt

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from kiosk_staff_access import check_staff_employee_change, check_staff_path


@pytest.mark.parametrize("path,method", [
    ("/api/employees", "GET"), ("/api/employees/one", "PUT"),
    ("/api/payments", "POST"), ("/api/tenants/one/write-off-debt", "POST"),
    ("/api/kasgeld/reconciliation", "GET"), ("/api/kasgeld/reconciliation", "POST"),
    ("/api/utility-orders", "POST"), ("/api/utility-orders/bills/one/paid", "PUT"),
    ("/api/admin/tenants/one/nfc-card", "PUT"), ("/api/settings", "GET"),
])
def test_staff_can_access_operational_routes(path, method):
    check_staff_path(path, method)


@pytest.mark.parametrize("path,method", [
    ("/api/settings", "PUT"), ("/api/settings/email", "GET"),
    ("/api/companies/me/branding", "PUT"),
    ("/api/power/devices", "POST"), ("/api/power/devices/device-a", "DELETE"),
    ("/api/apartments/apt-a/shelly", "PUT"),
    ("/api/salary-payouts/settings", "PUT"), ("/api/power/config", "GET"),
    ("/api/auth/personal-pin/setup", "POST"), ("/api/auth/qr/claim", "POST"),
    ("/api/push/devices", "GET"), ("/api/push/preferences", "PUT"),
    ("/api/employees-extra", "POST"),
    ("/api/utility-orders-extra", "POST"),
])
def test_staff_cannot_access_settings_or_owner_account_routes(path, method):
    with pytest.raises(HTTPException) as exc:
        check_staff_path(path, method)
    assert exc.value.status_code == 403


def test_staff_cannot_promote_or_change_admin_login():
    staff = {"staff": True}
    kiosk = {"app_role": "kiosk"}
    admin = {"app_role": "admin", "email": "admin@example.test", "active": True}
    with pytest.raises(HTTPException):
        check_staff_employee_change(staff, None, SimpleNamespace(app_role="admin"))
    with pytest.raises(HTTPException):
        check_staff_employee_change(staff, kiosk, SimpleNamespace(app_role="admin"))
    with pytest.raises(HTTPException):
        check_staff_employee_change(staff, admin)
    with pytest.raises(HTTPException):
        check_staff_employee_change(staff, admin, SimpleNamespace(
            app_role="admin", email="other@example.test", active=True, pin=None, password=None,
        ))
    check_staff_employee_change(staff, admin, SimpleNamespace(
        app_role="admin", email="admin@example.test", active=True, pin=None, password=None,
    ))


def test_employee_push_status_and_unsubscribe_are_employee_scoped():
    source = Path(__file__).resolve().parents[1] / "server.py"
    names = {"kiosk_emp_push_status", "kiosk_emp_push_unsubscribe", "kiosk_emp_push_subscribe"}
    nodes = [node for node in ast.parse(source.read_text(encoding="utf-8")).body
             if isinstance(node, ast.AsyncFunctionDef) and node.name in names]
    for node in nodes:
        node.decorator_list = []
    subs = SimpleNamespace(find_one=AsyncMock(return_value=None), delete_one=AsyncMock(), update_one=AsyncMock())
    namespace = {
        "Depends": Depends, "get_kiosk_session": lambda: None,
        "EmpPushStatusIn": SimpleNamespace, "EmpPushSubIn": SimpleNamespace,
        "_kiosk_emp_auth": AsyncMock(return_value={"id": "employee-a"}),
        "db": SimpleNamespace(emp_push_subs=subs), "iso": lambda x: x, "now_utc": lambda: "now",
        "new_id": lambda: "new-id",
    }
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(source), "exec"), namespace)
    kiosk = {"company_id": "company-a"}
    body = SimpleNamespace(employee_id="employee-a", pin="1234", endpoint="endpoint",
                           keys={"p256dh": "key", "auth": "key"}, user_agent="")
    query = {"endpoint": "endpoint", "company_id": "company-a", "employee_id": "employee-a"}
    assert asyncio.run(namespace["kiosk_emp_push_status"](body, kiosk)) == {"subscribed": False}
    asyncio.run(namespace["kiosk_emp_push_subscribe"](body, kiosk))
    asyncio.run(namespace["kiosk_emp_push_unsubscribe"](body, kiosk))
    assert subs.find_one.await_args.args[0] == query
    assert subs.update_one.await_args.args[0] == query
    assert subs.delete_one.await_args.args[0] == query
    assert namespace["_kiosk_emp_auth"].await_count == 3


@pytest.mark.parametrize("with_cookie", [False, True])
def test_staff_token_takes_precedence_over_old_google_session(with_cookie):
    source = Path(__file__).resolve().parents[1] / "server.py"
    node = next(n for n in ast.parse(source.read_text(encoding="utf-8")).body
                if isinstance(n, ast.AsyncFunctionDef) and n.name == "get_current_user")
    node.decorator_list = []
    owner = {"id": "owner-a", "name": "Owner", "company_id": "company-a", "role": "admin"}
    sessions = SimpleNamespace(find_one=AsyncMock(return_value={"user_id": "owner-a"}))
    namespace = {
        "Request": Request, "HTTPException": HTTPException, "jwt": jwt, "re": re, "datetime": datetime,
        "decode_token": lambda token, **kwargs: {
            "sub": "owner-a", "type": "access", "staff": True, "kiosk_account_id": "employee:employee-a",
        },
        "db": SimpleNamespace(
            user_sessions=sessions,
            users=SimpleNamespace(find_one=AsyncMock(return_value=owner.copy()), update_one=AsyncMock()),
            employees=SimpleNamespace(find_one=AsyncMock(return_value={"id": "employee-a"})),
            companies=SimpleNamespace(update_one=AsyncMock()),
        ),
        "now_utc": lambda: datetime.now(), "iso": lambda dt: dt.isoformat(),
        "_enforce_user_billing_access": AsyncMock(side_effect=lambda user, request: user),
    }
    exec(compile(ast.Module(body=[node], type_ignores=[]), str(source), "exec"), namespace)
    cookie = b"session_token=old-google"
    if with_cookie:
        cookie += b"; access_token=staff-token"
    headers = [(b"cookie", cookie)]
    if not with_cookie:
        headers.append((b"authorization", b"Bearer staff-token"))
    request = Request({"type": "http", "method": "PUT", "path": "/api/settings/email",
                       "query_string": b"", "headers": headers})
    with pytest.raises(HTTPException) as exc:
        asyncio.run(namespace["get_current_user"](request))
    assert exc.value.status_code == 403
    sessions.find_one.assert_not_awaited()
