import ast
import asyncio
import hashlib
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
import secrets

import pytest
from fastapi import Depends, HTTPException
from fastapi.params import Depends as DependsParam


class Pairings:
    def __init__(self):
        self.docs = {}

    async def insert_one(self, doc):
        self.docs[doc["_id"]] = doc

    def match(self, query):
        doc = self.docs.get(query["_id"])
        if not doc or doc["expires_at"] <= query["expires_at"]["$gt"]:
            return None
        if "status" in query and doc["status"] != query["status"]:
            return None
        return doc

    async def find_one(self, query):
        return self.match(query)

    async def update_one(self, query, update):
        doc = self.match(query)
        if doc:
            doc.update(update["$set"])
        return SimpleNamespace(modified_count=int(bool(doc)))


@pytest.fixture
def pairing():
    source = Path(__file__).resolve().parents[1] / "server.py"
    names = {"tenant_kiosk_pairing_create", "tenant_kiosk_pairing_status", "tenant_kiosk_pairing_claim"}
    nodes = [
        node for node in ast.parse(source.read_text(encoding="utf-8")).body
        if isinstance(node, ast.AsyncFunctionDef) and node.name in names
    ]
    for node in nodes:
        node.decorator_list = []

    async def company_find(query, projection):
        return {"slug": "bedrijf-a"} if query["id"] == "company-a" else None

    namespace = {
        "Depends": Depends, "get_current_user": lambda: None,
        "company_id_of": lambda user: user.get("active_company_id"),
        "HTTPException": HTTPException, "secrets": secrets, "hashlib": hashlib,
        "datetime": datetime, "timedelta": timedelta, "timezone": timezone,
        "QR_SESSION_TTL_MIN": 5,
        "db": SimpleNamespace(
            tenant_kiosk_pairings=Pairings(),
            companies=SimpleNamespace(find_one=company_find),
        ),
    }
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(source), "exec"), namespace)
    return SimpleNamespace(**namespace)


def run(coro):
    return asyncio.run(coro)


def test_pairing_claim_is_authenticated_single_use_and_returns_only_company(pairing):
    assert isinstance(pairing.tenant_kiosk_pairing_claim.__defaults__[0], DependsParam)
    created = run(pairing.tenant_kiosk_pairing_create())
    token = created["token"]
    assert created["expires_in"] == 300
    assert token not in pairing.db.tenant_kiosk_pairings.docs
    assert run(pairing.tenant_kiosk_pairing_status(token)) == {"status": "pending"}

    user = {"role": "admin", "active_company_id": "company-a"}
    assert run(pairing.tenant_kiosk_pairing_claim(token, user)) == {"ok": True}
    assert run(pairing.tenant_kiosk_pairing_status(token)) == {"status": "claimed", "slug": "bedrijf-a"}
    with pytest.raises(HTTPException) as error:
        run(pairing.tenant_kiosk_pairing_claim(token, user))
    assert error.value.status_code == 400


@pytest.mark.parametrize("user", [
    {"role": "kiosk", "active_company_id": "company-a"},
    {"role": "boekhouder", "active_company_id": "company-a"},
    {"role": "admin", "staff": True, "active_company_id": "company-a"},
])
def test_non_admin_cannot_activate(pairing, user):
    token = run(pairing.tenant_kiosk_pairing_create())["token"]
    with pytest.raises(HTTPException) as error:
        run(pairing.tenant_kiosk_pairing_claim(token, user))
    assert error.value.status_code == 403
    assert run(pairing.tenant_kiosk_pairing_status(token)) == {"status": "pending"}


def test_expired_pairing_cannot_be_claimed_or_read(pairing):
    token = run(pairing.tenant_kiosk_pairing_create())["token"]
    doc = next(iter(pairing.db.tenant_kiosk_pairings.docs.values()))
    doc["expires_at"] = datetime.now(timezone.utc) - timedelta(seconds=1)
    with pytest.raises(HTTPException) as claim_error:
        run(pairing.tenant_kiosk_pairing_claim(token, {"role": "admin", "active_company_id": "company-a"}))
    assert claim_error.value.status_code == 400
    with pytest.raises(HTTPException) as status_error:
        run(pairing.tenant_kiosk_pairing_status(token))
    assert status_error.value.status_code == 404


def test_claim_near_expiry_leaves_time_for_the_kiosk_to_receive_it(pairing):
    token = run(pairing.tenant_kiosk_pairing_create())["token"]
    doc = next(iter(pairing.db.tenant_kiosk_pairings.docs.values()))
    doc["expires_at"] = datetime.now(timezone.utc) + timedelta(seconds=1)
    run(pairing.tenant_kiosk_pairing_claim(token, {"role": "admin", "active_company_id": "company-a"}))
    assert doc["expires_at"] > datetime.now(timezone.utc) + timedelta(minutes=4)
    assert run(pairing.tenant_kiosk_pairing_status(token))["slug"] == "bedrijf-a"


def test_admin_must_have_a_valid_active_company(pairing):
    token = run(pairing.tenant_kiosk_pairing_create())["token"]
    for company_id in (None, "unknown"):
        with pytest.raises(HTTPException) as error:
            run(pairing.tenant_kiosk_pairing_claim(token, {"role": "admin", "active_company_id": company_id}))
        assert error.value.status_code == 400
    assert run(pairing.tenant_kiosk_pairing_status(token)) == {"status": "pending"}
