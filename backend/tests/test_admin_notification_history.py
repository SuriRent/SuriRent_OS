import ast
import asyncio
import logging
import re
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import Depends, HTTPException


def matches(doc, query):
    for key, value in query.items():
        if key == "$or":
            if not any(matches(doc, part) for part in value):
                return False
        elif isinstance(value, dict):
            if "$in" in value and doc.get(key) not in value["$in"]:
                return False
            if "$lt" in value and not doc.get(key, "") < value["$lt"]:
                return False
            if "$regex" in value and not re.search(value["$regex"], doc.get(key, ""), re.I):
                return False
        elif doc.get(key) != value:
            return False
    return True


class Cursor:
    def __init__(self, items, projection=None):
        self.items = items
        self.projection = projection

    def sort(self, fields):
        for field, direction in reversed(fields):
            self.items.sort(key=lambda item: item[field], reverse=direction < 0)
        return self

    def limit(self, size):
        self.items = self.items[:size]
        return self

    def __aiter__(self):
        async def values():
            for item in self.items:
                if self.projection and any(v == 1 for v in self.projection.values()):
                    yield {k: item[k] for k, v in self.projection.items() if v == 1 and k in item}
                else:
                    yield item
        return values()


class Collection:
    def __init__(self, records=()):
        self.records = list(records)

    def find(self, query, projection=None):
        return Cursor([item for item in self.records if matches(item, query)], projection)

    async def find_one(self, query, projection=None):
        return next((item for item in self.records if matches(item, query)), None)

    async def insert_many(self, records):
        self.records.extend(records)


@pytest.fixture
def routes():
    source = Path(__file__).resolve().parents[1] / "server.py"
    names = {"_record_admin_notification", "push_history", "_notify_company_admins"}
    nodes = [node for node in ast.parse(source.read_text(encoding="utf-8")).body
             if isinstance(node, ast.AsyncFunctionDef) and node.name in names]
    for node in nodes:
        node.decorator_list = []
    notifications = Collection()
    users = Collection([
        {"id": "a", "company_id": "one", "role": "admin"},
        {"id": "b", "company_id": "one", "role": "owner", "push_prefs": {"payments": False}},
        {"id": "c", "company_id": "two", "role": "admin", "email": "contact@example.com"},
        {"id": "d", "company_id": "one", "role": "admin", "disabled": True},
        {"id": "e", "company_id": "one", "role": "kiosk"},
    ])
    db = SimpleNamespace(
        notifications=notifications, users=users,
        companies=Collection([{"id": "one", "contact_email": "contact@example.com"}]),
        push_subs=Collection([
            {"user_id": "a", "endpoint": "1", "keys": {}},
            {"user_id": "a", "endpoint": "2", "keys": {}},
        ]),
    )
    counter = iter(str(i).zfill(4) for i in range(1000))
    ns = {
        "Optional": __import__("typing").Optional, "Depends": Depends, "get_current_user": lambda: None,
        "HTTPException": HTTPException, "db": db, "_logging": logging, "asyncio": asyncio, "re": re,
        "now_utc": lambda: None, "iso": lambda _: "2026-01-01T00:00:00+00:00",
        "new_id": lambda: next(counter), "company_id_of": lambda user: user.get("active_company_id"),
        "_push_category": lambda data: {"payment": "payments", "overdue": "overdue"}.get((data or {}).get("kind")),
        "_deep_link": AsyncMock(return_value="/admin"), "_sse_broadcast": AsyncMock(),
        "_fcm_notify_company": AsyncMock(return_value=0),
        "_fcm_notify_windows": AsyncMock(return_value=0),
        "_with_action_token": lambda data, *args: data,
        "send_push": Mock(return_value="sent"), "PushResult": SimpleNamespace(SENT="sent", EXPIRED="expired"),
    }
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(source), "exec"), ns)
    return ns, db


def run(coro):
    return asyncio.run(coro)


def user(uid, company="one", role="admin", **extra):
    return {"id": uid, "active_company_id": company, "role": role, **extra}


def test_notification_is_saved_once_per_eligible_user_not_per_device(routes):
    ns, db = routes
    result = run(ns["_notify_company_admins"]("one", "Ontvangen", "Een betaling", {
        "kind": "payment", "action_token": "secret", "url": "/private",
    }))
    assert result == 2
    assert len(db.notifications.records) == 1
    record = db.notifications.records[0]
    assert record["user_id"] == "a"
    assert record["category"] == "payments"
    assert set(record) == {"id", "company_id", "user_id", "type", "category", "title", "body", "created_at"}
    assert run(ns["push_history"](None, user("a")))["items"][0]["body"] == "Een betaling"
    assert run(ns["push_history"](None, user("b")))["items"] == []
    assert run(ns["push_history"](None, user("a", "two")))["items"] == []
    assert ns["_fcm_notify_windows"].await_args.args[:2] == ("one", ["a"])


def test_storage_failure_is_logged_without_blocking_push(routes, caplog):
    ns, db = routes
    db.notifications.insert_many = AsyncMock(side_effect=RuntimeError("database down"))
    with caplog.at_level(logging.ERROR):
        assert run(ns["_notify_company_admins"]("one", "Titel", "Bericht", {"kind": "payment"})) == 2
    assert "Failed to store admin notification history" in caplog.text
    ns["_sse_broadcast"].assert_awaited_once()


def test_history_pagination_and_cursor_cannot_cross_accounts(routes):
    ns, db = routes
    run(ns["_record_admin_notification"]("one", ["a", "a"], "Titel", "Bericht"))
    for _ in range(50):
        run(ns["_record_admin_notification"]("one", ["a"], "Titel", "Bericht"))
    run(ns["_record_admin_notification"]("one", ["b"], "Geheim", "Ander account"))
    first = run(ns["push_history"](None, user("a")))
    second = run(ns["push_history"](first["next_before"], user("a")))
    assert len(first["items"]) == 50 and len(second["items"]) == 1
    assert not ({x["id"] for x in first["items"]} & {x["id"] for x in second["items"]})
    assert second["next_before"] is None
    with pytest.raises(HTTPException) as exc:
        run(ns["push_history"](first["next_before"], user("b")))
    assert exc.value.status_code == 404
    with pytest.raises(HTTPException) as exc:
        run(ns["push_history"](None, user("a", staff=True)))
    assert exc.value.status_code == 403
