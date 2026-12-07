import ast
import asyncio
from enum import Enum
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
import uuid

import pytest
from fastapi import Depends, HTTPException


class PushResult(Enum):
    SENT = "sent"
    EXPIRED = "expired"
    FAILED = "failed"


class Cursor:
    def __init__(self, items):
        self.items = items

    def sort(self, *_):
        return self

    def __aiter__(self):
        async def values():
            for item in self.items:
                yield item
        return values()


class Collection:
    def __init__(self, items):
        self.items = items

    def find(self, query, *_):
        return Cursor([item for item in self.items if all(item.get(k) == v for k, v in query.items())])

    async def find_one(self, query, *_):
        return next((item for item in self.items if all(item.get(k) == v for k, v in query.items())), None)

    async def delete_one(self, query):
        item = await self.find_one(query)
        if item:
            self.items.remove(item)
        return SimpleNamespace(deleted_count=int(bool(item)))


@pytest.fixture
def routes():
    source = Path(__file__).resolve().parents[1] / "server.py"
    names = {
        "_kiosk_emp_auth", "kiosk_emp_push_devices", "kiosk_emp_push_remove_device",
        "kiosk_emp_push_test", "_notify_kiosk_employees",
    }
    nodes = [node for node in ast.parse(source.read_text(encoding="utf-8")).body
             if isinstance(node, ast.AsyncFunctionDef) and node.name in names]
    for node in nodes:
        node.decorator_list = []
    records = [
        {"id": "a", "company_id": "company-a", "employee_id": "employee-a",
         "endpoint": "shared", "keys": {"auth": "secret-a"}, "user_agent": "phone", "created_at": "2025-01-01"},
        {"id": "b", "company_id": "company-a", "employee_id": "employee-b",
         "endpoint": "shared", "keys": {"auth": "secret-b"}, "user_agent": "phone"},
        {"id": "c", "company_id": "company-b", "employee_id": "employee-a",
         "endpoint": "shared", "keys": {"auth": "secret-c"}, "user_agent": "phone"},
        {"id": "d", "company_id": "company-a", "employee_id": "employee-a",
         "endpoint": "second", "keys": {"auth": "secret-d"}, "user_agent": "laptop"},
    ]
    employees = Collection([
        {"id": "employee-a", "company_id": "company-a", "active": True, "app_role": "kiosk", "kiosk_pin_hash": "1234"},
        {"id": "employee-b", "company_id": "company-a", "active": True, "app_role": "kiosk", "kiosk_pin_hash": "5678"},
        {"id": "employee-a", "company_id": "company-b", "active": True, "app_role": "kiosk", "kiosk_pin_hash": "abcd"},
    ])
    subs = Collection(records)
    send = Mock(return_value=PushResult.SENT)
    namespace = {
        "Depends": Depends, "get_kiosk_session": lambda: None, "HTTPException": HTTPException,
        "EmpPushDevicesIn": SimpleNamespace, "EmpPushRemoveDeviceIn": SimpleNamespace,
        "EmpPushStatusIn": SimpleNamespace, "db": SimpleNamespace(emp_push_subs=subs, employees=employees),
        "verify_password": lambda pin, hashed: pin == hashed,
        "_device_label_from_ua": lambda ua: ua, "asyncio": asyncio, "send_push": send, "PushResult": PushResult,
    }
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(source), "exec"), namespace)
    return namespace, subs, send


def request(endpoint="shared", device_id="a", pin="1234"):
    return SimpleNamespace(employee_id="employee-a", pin=pin, endpoint=endpoint, device_id=device_id)


def test_list_exposes_only_own_devices_without_push_secrets(routes):
    ns, _, _ = routes
    result = asyncio.run(ns["kiosk_emp_push_devices"](request(), {"company_id": "company-a"}))
    assert result == [
        {"id": "a", "label": "phone", "created_at": "2025-01-01", "current": True},
        {"id": "d", "label": "laptop", "created_at": None, "current": False},
    ]
    with pytest.raises(HTTPException) as exc:
        asyncio.run(ns["kiosk_emp_push_devices"](request(pin="wrong"), {"company_id": "company-a"}))
    assert exc.value.status_code == 401


@pytest.mark.parametrize("device_id", ["b", "c"])
def test_cannot_remove_another_employee_or_company_device(routes, device_id):
    ns, subs, _ = routes
    with pytest.raises(HTTPException) as exc:
        asyncio.run(ns["kiosk_emp_push_remove_device"](request(device_id=device_id), {"company_id": "company-a"}))
    assert exc.value.status_code == 404
    assert len(subs.items) == 4


def test_remove_own_device_keeps_shared_and_other_company_registrations(routes):
    ns, subs, _ = routes
    asyncio.run(ns["kiosk_emp_push_remove_device"](request(), {"company_id": "company-a"}))
    assert {item["id"] for item in subs.items} == {"b", "c", "d"}


@pytest.mark.parametrize("result,code,remaining", [
    (PushResult.SENT, None, {"a", "b", "c", "d"}),
    (PushResult.EXPIRED, 410, {"b", "c", "d"}),
    (PushResult.FAILED, 502, {"a", "b", "c", "d"}),
])
def test_test_push_targets_only_current_registration(routes, result, code, remaining):
    ns, subs, send = routes
    send.return_value = result
    if code:
        with pytest.raises(HTTPException) as exc:
            asyncio.run(ns["kiosk_emp_push_test"](request(), {"company_id": "company-a"}))
        assert exc.value.status_code == code
    else:
        assert asyncio.run(ns["kiosk_emp_push_test"](request(), {"company_id": "company-a"})) == {"sent": 1}
    send.assert_called_once()
    assert send.call_args.args[0] == {"endpoint": "shared", "keys": {"auth": "secret-a"}}
    assert {item["id"] for item in subs.items} == remaining


def test_test_push_refuses_unregistered_endpoint(routes):
    ns, _, send = routes
    with pytest.raises(HTTPException) as exc:
        asyncio.run(ns["kiosk_emp_push_test"](request(endpoint="unknown"), {"company_id": "company-a"}))
    assert exc.value.status_code == 404
    send.assert_not_called()


def test_expired_normal_push_does_not_remove_other_company_registration(routes):
    ns, subs, send = routes
    send.side_effect = lambda subscription, *_: (
        PushResult.EXPIRED if subscription["keys"]["auth"] == "secret-a" else PushResult.SENT
    )
    asyncio.run(ns["_notify_kiosk_employees"]("company-a", "Title", "Body"))
    assert {item["id"] for item in subs.items} == {"b", "c", "d"}


@pytest.mark.parametrize("on", [True, False])
def test_switch_sends_employee_power_notification(on):
    source = Path(__file__).resolve().parents[1] / "routes" / "power.py"
    nodes = [node for node in ast.parse(source.read_text(encoding="utf-8")).body
             if isinstance(node, ast.AsyncFunctionDef) and node.name in {"_log", "_switch"}]
    notify = AsyncMock()
    deps = SimpleNamespace(
        db=SimpleNamespace(
            power_devices=SimpleNamespace(update_one=AsyncMock()),
            power_log=SimpleNamespace(insert_one=AsyncMock()),
            apartments=SimpleNamespace(find_one=AsyncMock(return_value={"number": "12"})),
        ),
        now_utc=lambda: "now",
        iso=lambda value: value,
        notify_kiosk_employees=notify,
    )
    ns = {"_deps": deps, "uuid": uuid}
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(source), "exec"), ns)
    asyncio.run(ns["_switch"](
        "company-a", {"id": "device-a", "apartment_id": "apt-a", "tuya_device_id": "demo-1"},
        on, "admin",
    ))
    notify.assert_awaited_once_with(
        "company-a", "Stroom aangezet" if on else "Stroom uitgezet",
        "Appartement 12", {"kind": "power"}, "power",
    )
