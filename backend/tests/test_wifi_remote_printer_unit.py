"""Isolated tests for remote Wi-Fi printer registration and company scope."""
import asyncio
import os
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException, Response

os.environ.setdefault("MONGO_URL", "mongodb://127.0.0.1:27017")
os.environ.setdefault("DB_NAME", "wifi_printer_unit_test")
os.environ.setdefault("JWT_SECRET", "wifi-printer-test-only")
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import server


class Cursor:
    def __init__(self, docs):
        self.docs = docs

    def sort(self, *_):
        return self

    async def to_list(self, _):
        return self.docs


class Printers:
    def __init__(self, docs=None):
        self.docs = docs or []

    @staticmethod
    def matches(doc, query):
        for key, value in query.items():
            if isinstance(value, dict):
                if "$ne" in value and doc.get(key) == value["$ne"]:
                    return False
                if "$gt" in value and not doc.get(key, 0) > value["$gt"]:
                    return False
            elif doc.get(key) != value:
                return False
        return True

    def find(self, query, *_):
        return Cursor([doc for doc in self.docs if self.matches(doc, query)])

    async def find_one(self, query, *_):
        return next((doc for doc in self.docs if self.matches(doc, query)), None)

    async def insert_one(self, doc):
        self.docs.append(doc)


def test_registration_requires_admin_and_stores_only_hashed_token(monkeypatch):
    collection = Printers()
    monkeypatch.setattr(server, "db", SimpleNamespace(kiosk_printers=collection))
    route = next(route for route in server.api.routes if route.path.endswith("/settings/kiosk-printers/wifi/register"))
    role_dependency = route.dependant.dependencies[0].call
    with pytest.raises(HTTPException) as error:
        asyncio.run(role_dependency(user={"role": "kiosk"}))
    assert error.value.status_code == 403
    response = Response()
    result = asyncio.run(server.kiosk_wifi_printer_register(
        server.PrinterRegisterIn(name="Wifi: kassa"), response,
        user={"role": "admin", "active_company_id": "company-a"},
    ))
    doc = collection.docs[0]
    assert doc["company_id"] == "company-a" and doc["kind"] == "wifi"
    assert doc["token_hash"] == server._hash_device_token(result["device_token"])
    assert result["device_token"] not in str(doc)
    assert response.headers["Cache-Control"] == "no-store"


def test_wifi_visibility_is_opt_in_and_prints_stay_within_company(monkeypatch):
    now = time.time()
    collection = Printers([
        {"id": "kt", "name": "KT", "company_id": "company-a", "last_seen": now},
        {"id": "wifi", "name": "Wifi", "kind": "wifi", "company_id": "company-a", "last_seen": now},
        {"id": "other", "name": "Other", "kind": "wifi", "company_id": "company-b", "last_seen": now},
        {"id": "revoked", "name": "Old", "kind": "wifi", "company_id": "company-a", "last_seen": now, "revoked": True},
    ])
    monkeypatch.setattr(server, "db", SimpleNamespace(kiosk_printers=collection))
    events = []

    async def publish(channel, event, **_):
        events.append((channel, event))

    monkeypatch.setattr(server, "_kb_publish", publish)
    assert [p["id"] for p in asyncio.run(server._online_printers("company-a"))] == ["kt"]
    assert {p["id"] for p in asyncio.run(server._online_printers("company-a", include_wifi=True))} == {"kt", "wifi"}
    asyncio.run(server._publish_remote_print("company-a", "wifi", {"data": {"lines": [{"text": "Bon"}]}}))
    assert events[0][1]["company_id"] == "company-a" and events[0][1]["target"] == "wifi"
    for printer in ("other", "revoked"):
        with pytest.raises(HTTPException) as error:
            asyncio.run(server._publish_remote_print("company-a", printer, {}))
        assert error.value.status_code == 409
