import asyncio
import os
import uuid
from urllib.parse import urlparse

import httpx
import pytest
from fastapi import FastAPI
from starlette.requests import Request

from kiosk_global_search import PAGE_SIZE, SEARCH_TYPES, build_pipeline, kiosk_identity, make_router, search_group


class Cursor:
    def __init__(self, rows):
        self.rows = rows

    async def to_list(self, length):
        return self.rows[:length]


class Collection:
    def __init__(self, rows):
        self.rows = rows
        self.pipelines = []

    def aggregate(self, pipeline, **options):
        assert options == {"maxTimeMS": 5000}
        self.pipelines.append(pipeline)
        offset = next(stage["$skip"] for stage in pipeline if "$skip" in stage)
        return Cursor(self.rows[offset:offset + PAGE_SIZE + 1])


@pytest.fixture
def search_app():
    state = {
        "user": {"role": "admin", "active_company_id": "company-a"},
        "kiosk": {"company_id": "company-a", "account_id": "employee:1"},
        "power": False,
    }
    db = {spec["collection"]: Collection([]) for spec in SEARCH_TYPES.values()}

    async def user():
        return state["user"]

    async def kiosk(request):
        return state["kiosk"]

    async def has_feature(company_id, feature):
        assert company_id == "company-a" and feature == "allow_power"
        return state["power"]

    app = FastAPI()
    app.include_router(make_router(db, user, kiosk, has_feature), prefix="/api")
    return app, state, db


def request(app, params):
    async def run():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            return await client.get("/api/kiosk-search", params=params)
    return asyncio.run(run())


def test_search_checks_company_staff_account_and_role(search_app):
    app, state, db = search_app
    state["kiosk"]["company_id"] = "company-b"
    assert request(app, {"q": "jan"}).status_code == 403
    assert not db["employees"].pipelines

    state["kiosk"]["company_id"] = "company-a"
    state["user"].update(staff=True, kiosk_account_id="employee:2")
    assert request(app, {"q": "jan"}).status_code == 403
    assert not db["employees"].pipelines

    state["user"] = {"role": "boekhouder", "active_company_id": "company-a"}
    assert request(app, {"q": "jan", "category": "werknemers"}).status_code == 403
    response = request(app, {"q": "jan"})
    assert response.status_code == 200
    keys = {group["key"] for group in response.json()["groups"]}
    assert "facturen" in keys and "werknemers" not in keys and "loonstroken" not in keys
    assert not db["employees"].pipelines

    state["user"]["role"] = "tenant"
    assert request(app, {"q": "jan"}).status_code == 403


def test_power_search_requires_the_company_feature(search_app):
    app, state, db = search_app
    assert request(app, {"q": "jan", "category": "stroomapparaten"}).status_code == 403
    assert not db["power_devices"].pipelines
    state["power"] = True
    assert request(app, {"q": "jan", "category": "stroomapparaten"}).status_code == 200
    assert db["power_devices"].pipelines


def test_pagination_projects_results_and_rejects_bad_requests(search_app):
    app, _, db = search_app
    db["employees"].rows = [
        {"id": f"emp-{i}", "name": f"Jan {i}", "email": "jan@example.test", "kiosk_pin_hash": "secret"}
        for i in range(PAGE_SIZE + 2)
    ]
    first = request(app, {"q": "jan", "category": "werknemers"}).json()["groups"][0]
    assert len(first["items"]) == PAGE_SIZE and first["has_more"]
    assert "secret" not in str(first)
    second = request(app, {"q": "jan", "category": "werknemers", "offset": PAGE_SIZE}).json()["groups"][0]
    assert len(second["items"]) == 2 and not second["has_more"]
    assert not {item["id"] for item in first["items"]} & {item["id"] for item in second["items"]}
    assert request(app, {"q": " "}).status_code == 422
    assert request(app, {"q": "jan", "offset": 1}).status_code == 422


def test_pipeline_scopes_joins_escapes_regex_and_searches_numbers():
    pipeline = build_pipeline(SEARCH_TYPES["facturen"], "company-a", "jan.*", 20)
    assert pipeline[0]["$match"] == {"company_id": "company-a", "archived": {"$ne": True}}
    lookups = [stage["$lookup"] for stage in pipeline if "$lookup" in stage]
    assert lookups
    assert all(lookup["pipeline"][0]["$match"]["company_id"] == "company-a" for lookup in lookups)
    matches = next(stage["$match"]["$or"] for stage in pipeline if "$or" in stage.get("$match", {}))
    assert matches[0]["invoice_number"]["$regex"] == r"jan\.\*"
    assert any("$expr" in part for part in matches)
    assert {"$skip": 20} in pipeline and {"$limit": PAGE_SIZE + 1} in pipeline
    projection = pipeline[-1]["$project"]
    assert "password_hash" not in projection and "pin_hash" not in projection


def test_kiosk_identity_never_uses_admin_bearer_as_kiosk_token():
    async def verify(request):
        return {"authorization": request.headers.get("authorization"), "cookie": request.cookies.get("kiosk_token")}

    scope = {
        "type": "http", "method": "GET", "path": "/api/kiosk-search", "query_string": b"",
        "headers": [(b"authorization", b"Bearer admin-token"), (b"x-kiosk-token", b"kiosk-value"),
                    (b"cookie", b"kiosk_token=cookie-value")],
    }
    identity = asyncio.run(kiosk_identity(Request(scope), verify))
    assert identity == {"authorization": "Bearer kiosk-value", "cookie": "cookie-value"}
    scope["headers"] = [(b"authorization", b"Bearer admin-token")]
    assert asyncio.run(kiosk_identity(Request(scope), verify)) == {"authorization": None, "cookie": None}


@pytest.mark.skipif(not os.environ.get("KIOSK_SEARCH_TEST_MONGO_URI"), reason="No isolated MongoDB configured")
def test_real_mongodb_searches_related_names_numbers_and_all_pages():
    uri = os.environ["KIOSK_SEARCH_TEST_MONGO_URI"]
    assert urlparse(uri).hostname in {"127.0.0.1", "localhost"}
    motor = pytest.importorskip("motor.motor_asyncio")

    async def run():
        client = motor.AsyncIOMotorClient(uri)
        name = f"kiosk_search_test_{uuid.uuid4().hex}"
        db = client[name]
        try:
            await db.tenants.insert_many([
                {"id": "t1", "company_id": "company-a", "name": "Jan Voorbeeld"},
                {"id": "t2", "company_id": "company-b", "name": "Geheim Andere Firma"},
            ])
            await db.invoices.insert_many([
                {"id": f"inv-{i}", "company_id": "company-a", "tenant_id": "t1",
                 "invoice_number": f"F.{i}", "amount": 1234.5, "status": "open"}
                for i in range(12)
            ] + [
                {"id": "other", "company_id": "company-b", "tenant_id": "t2", "invoice_number": "F.other"},
                {"id": "bad-link", "company_id": "company-a", "tenant_id": "t2", "invoice_number": "F.bad"},
            ])
            first = await search_group(db, "company-a", "facturen", "Voorbeeld", 0)
            second = await search_group(db, "company-a", "facturen", "Voorbeeld", PAGE_SIZE)
            assert len(first["items"]) == 10 and first["has_more"]
            assert len(second["items"]) == 2 and not second["has_more"]
            assert len({row["id"] for row in first["items"] + second["items"]}) == 12
            assert not (await search_group(db, "company-a", "facturen", "Geheim", 0))["items"]
            assert (await search_group(db, "company-a", "facturen", "1234.5", 0))["items"]
            assert not (await search_group(db, "company-a", "facturen", ".*", 0))["items"]
            await db.kasgeld.insert_many([
                {"id": "visible", "company_id": "company-a", "description": "Kosten voorbeeld"},
                {"id": "deleted", "company_id": "company-a", "description": "Kosten verwijderd", "cash_deleted": True},
                {"id": "pending", "company_id": "company-a", "description": "Kosten bezig", "utility_cash_state": "preparing"},
                {"id": "link", "company_id": "company-a", "description": "Kosten koppeling", "utility_cash_state": "link_preparing"},
            ])
            cash = await search_group(db, "company-a", "kasgeld", "Kosten", 0)
            assert {row["id"] for row in cash["items"]} == {"visible", "link"}
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(run())
