import asyncio
import os
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, HTTPException, Request
from fastapi.testclient import TestClient

os.environ.setdefault("JWT_SECRET", "windows-release-unit-test-only")

import installer_releases as windows_releases
from test_apk_storage_unit import Bucket, Cursor, MissingFile


def matches(row, query):
    for key, value in query.items():
        actual = row.get(key)
        if isinstance(value, dict):
            if "$nin" in value and actual in value["$nin"]:
                return False
            if "$lt" in value and (actual is None or actual >= value["$lt"]):
                return False
            if "$ne" in value and actual == value["$ne"]:
                return False
            if "$in" in value and actual not in value["$in"]:
                return False
        elif actual != value:
            return False
    return True


class Collection:
    def __init__(self):
        self.rows = []

    def find(self, query, *args):
        return Cursor([dict(row) for row in self.rows if matches(row, query)])

    async def find_one(self, query, *args, **kwargs):
        rows = [row for row in self.rows if matches(row, query)]
        return dict(rows[-1]) if rows else None

    async def insert_one(self, row):
        self.rows.append(dict(row))

    async def update_one(self, query, update, upsert=False):
        row = next((row for row in self.rows if matches(row, query)), None)
        found = row is not None
        if row is None and upsert:
            row = dict(query)
            self.rows.append(row)
        if row is not None:
            row.update(update.get("$set", {}))
            for key, value in update.get("$inc", {}).items():
                row[key] = row.get(key, 0) + value
        return SimpleNamespace(matched_count=int(found))

    async def find_one_and_update(self, query, update):
        previous = await self.find_one(query)
        if previous:
            await self.update_one(query, update)
        return previous

    async def delete_many(self, query):
        self.rows = [row for row in self.rows if not matches(row, query)]


@pytest.fixture
def env(monkeypatch):
    db = SimpleNamespace(
        windows_uploads=Collection(), windows_chunks=Collection(), windows_releases=Collection(),
        tenant_apk_uploads=Collection(), tenant_apk_chunks=Collection(), tenant_apk_releases=Collection(),
        customer_apk_uploads=Collection(), customer_apk_chunks=Collection(), customer_apk_releases=Collection(),
        app_releases=Collection(),
    )
    bucket = Bucket()
    monkeypatch.setattr(windows_releases, "AsyncIOMotorGridFSBucket", lambda *args, **kwargs: bucket)
    monkeypatch.setattr(windows_releases, "NoFile", MissingFile)

    async def superadmin(request: Request):
        if request.headers.get("x-role") != "superadmin":
            raise HTTPException(403, "Superadmin vereist")
        return {"id": "admin"}

    app = FastAPI()
    app.include_router(windows_releases.make_installer_releases_router(db, superadmin), prefix="/api")
    app.include_router(windows_releases.make_installer_releases_router(db, superadmin, tenant=True), prefix="/api")
    app.include_router(windows_releases.make_installer_releases_router(db, superadmin, tenant=True, android=True), prefix="/api")
    app.include_router(windows_releases.make_installer_releases_router(db, superadmin, customer_display=True), prefix="/api")
    app.include_router(windows_releases.make_installer_releases_router(db, superadmin, customer_display=True, android=True), prefix="/api")
    with TestClient(app) as client:
        yield client, db, bucket


HEADERS = {"x-role": "superadmin"}
INSTALLER_ROUTES = ("exe", "huurder-exe", "huurder-apk", "klantenscherm-exe", "klantenscherm-apk")


@pytest.mark.parametrize("route", INSTALLER_ROUTES)
def test_upload_routes_require_superadmin_and_validate_input(env, route):
    client, _, _ = env
    payload = {"filename": "setup.apk" if route.endswith("-apk") else "setup.exe", "size": 100, "version": "1.1.7"}
    for method, url in [
        ("get", f"/api/superadmin/{route}"),
        ("post", f"/api/superadmin/{route}/upload/init"),
        ("put", f"/api/superadmin/{route}/upload/missing/chunk/0"),
        ("post", f"/api/superadmin/{route}/upload/missing/complete"),
        ("get", f"/api/superadmin/{route}/upload/missing/status"),
        ("delete", f"/api/superadmin/{route}/missing"),
    ]:
        assert client.request(method, url, json=payload).status_code == 403
    wrong_filename = "setup.exe" if route.endswith("-apk") else "setup.apk"
    for changes in [{"filename": wrong_filename}, {"size": 0}, {"size": windows_releases.MAX_SIZE + 1}, {"version": " "}]:
        assert client.post(f"/api/superadmin/{route}/upload/init", json={**payload, **changes}, headers=HEADERS).status_code == 400


@pytest.mark.parametrize("route,app_type,filename", [
    ("exe", "beheer", "SuriRent-Setup-1.1.7.exe"),
    ("huurder-exe", "huurder", "SuriRent-Huurder-Setup-1.1.7.exe"),
    ("huurder-apk", "huurder", "SuriRent-Huurder-Kiosk-1.1.7.apk"),
    ("klantenscherm-exe", "klantenscherm", "SuriRent-Klantenscherm-Setup-1.1.7.exe"),
    ("klantenscherm-apk", "klantenscherm", "SuriRent-Klantenscherm-Kiosk-1.1.7.apk"),
])
def test_chunked_installer_upload_public_download_and_delete(env, route, app_type, filename):
    client, db, bucket = env
    android = route.endswith("-apk")
    _, _, releases = windows_releases.release_collections(db, android, customer_display=route.startswith("klantenscherm"))
    data = (b"PK" if android else b"MZ") + b"installer" * 140000
    result = client.post(f"/api/superadmin/{route}/upload/init", json={
        "filename": "setup.apk" if android else "setup.exe", "size": len(data), "version": "1.1.7", "notes": "Installer",
        "app_type": "huurder",
    }, headers=HEADERS)
    assert result.status_code == 200
    upload_id = result.json()["upload_id"]
    base = f"/api/superadmin/{route}/upload/{upload_id}"
    assert client.post(f"{base}/complete", headers=HEADERS).status_code == 400
    assert client.put(f"{base}/chunk/-1", content=b"MZ", headers=HEADERS).status_code == 400
    assert client.put(f"{base}/chunk/0", content=b"MZ", headers=HEADERS).status_code == 400
    for index, start in enumerate(range(0, len(data), windows_releases.CHUNK_SIZE)):
        assert client.put(f"{base}/chunk/{index}", content=data[start:start + windows_releases.CHUNK_SIZE], headers=HEADERS).status_code == 200
    assert client.post(f"{base}/complete", headers=HEADERS).status_code == 200
    for _ in range(100):
        if client.get(f"{base}/status", headers=HEADERS).json()["state"] == "done":
            break
    assert client.get(f"{base}/status", headers=HEADERS).json()["state"] == "done"
    assert client.post(f"{base}/complete", headers=HEADERS).json()["state"] == "done"
    assert len(releases.rows) == 1
    assert releases.rows[0]["app_type"] == app_type
    for other in set(INSTALLER_ROUTES) - {route}:
        assert client.get(f"/api/public/{other}/latest").json()["available"] is False
        assert client.get(f"/api/public/{other}/download").status_code == 404
        assert client.get(f"/api/superadmin/{other}", headers=HEADERS).json() == []
        assert client.delete(f"/api/superadmin/{other}/{upload_id}", headers=HEADERS).status_code == 404
    latest = client.get(f"/api/public/{route}/latest").json()
    assert latest["available"]
    assert "gridfs_id" not in latest["release"]
    download = client.get(f"/api/public/{route}/download")
    assert download.content == data
    assert download.headers["content-length"] == str(len(data))
    assert download.headers["content-disposition"] == f'attachment; filename="{filename}"'
    assert download.headers["content-type"] == ("application/vnd.android.package-archive" if android else "application/octet-stream")
    assert releases.rows[0]["downloads"] == 1
    assert bucket.reader.closed
    assert client.delete(f"/api/superadmin/{route}/{upload_id}", headers=HEADERS).status_code == 200
    assert client.get(f"/api/public/{route}/latest").json()["available"] is False
    assert client.get(f"/api/public/{route}/download").status_code == 404


@pytest.mark.parametrize("route,other", [
    (route, other) for route in INSTALLER_ROUTES for other in INSTALLER_ROUTES if route != other
])
def test_upload_cannot_be_accessed_or_completed_through_other_app_routes(env, route, other):
    client, db, _ = env
    result = client.post(f"/api/superadmin/{route}/upload/init", json={
        "filename": "setup.apk" if route.endswith("-apk") else "setup.exe", "size": 2, "version": "1.0.0",
    }, headers=HEADERS)
    upload_id = result.json()["upload_id"]
    base = f"/api/superadmin/{other}/upload/{upload_id}"
    assert client.get(f"{base}/status", headers=HEADERS).status_code == 404
    assert client.put(f"{base}/chunk/0", content=b"MZ", headers=HEADERS).status_code == 404
    assert client.post(f"{base}/complete", headers=HEADERS).status_code == 404
    uploads, chunks, releases = windows_releases.release_collections(
        db, route.endswith("-apk"), customer_display=route.startswith("klantenscherm"),
    )
    assert uploads.rows[0]["state"] == "uploading"
    assert not chunks.rows
    assert not releases.rows
    assert not db.windows_chunks.rows
    assert not db.windows_releases.rows


@pytest.mark.parametrize("beheer_type", [None, "beheer"])
def test_releases_downloads_and_deletions_are_independent_with_legacy_support(env, beheer_type):
    client, db, bucket = env
    beheer = {
        "id": "beheer", "version": "1.1.8", "is_deleted": False, "gridfs_id": "beheer-file",
        "size": 9, "downloads": 0, "created_at": "2026-01-01T00:00:00",
    }
    if beheer_type is not None:
        beheer["app_type"] = beheer_type
    db.windows_releases.rows.extend([beheer, {
        "id": "huurder", "app_type": "huurder", "version": "1.0.0", "is_deleted": False,
        "gridfs_id": "huurder-file", "size": 10, "downloads": 0, "created_at": "2026-02-01T00:00:00",
    }, {
        "id": "klantenscherm", "app_type": "klantenscherm", "version": "1.0.0", "is_deleted": False,
        "gridfs_id": "customer-file", "size": 16, "downloads": 0, "created_at": "2026-03-01T00:00:00",
    }])
    bucket.files.update({"beheer-file": b"MZ beheer", "huurder-file": b"MZ huurder", "customer-file": b"MZ klantenscherm"})
    for route, release_id, data in [
        ("exe", "beheer", b"MZ beheer"), ("huurder-exe", "huurder", b"MZ huurder"),
        ("klantenscherm-exe", "klantenscherm", b"MZ klantenscherm"),
    ]:
        assert client.get(f"/api/public/{route}/latest").json()["release"]["id"] == release_id
        assert [row["id"] for row in client.get(f"/api/superadmin/{route}", headers=HEADERS).json()] == [release_id]
        assert client.get(f"/api/public/{route}/download").content == data
    assert [row["downloads"] for row in db.windows_releases.rows] == [1, 1, 1]
    assert client.delete("/api/superadmin/huurder-exe/huurder", headers=HEADERS).status_code == 200
    assert client.get("/api/public/huurder-exe/latest").json()["available"] is False
    assert client.get("/api/public/exe/latest").json()["release"]["id"] == "beheer"
    assert client.get("/api/public/exe/download").content == b"MZ beheer"
    assert client.get("/api/public/klantenscherm-exe/latest").json()["release"]["id"] == "klantenscherm"
    assert client.delete("/api/superadmin/klantenscherm-exe/klantenscherm", headers=HEADERS).status_code == 200
    assert client.get("/api/public/klantenscherm-exe/latest").json()["available"] is False
    assert client.get("/api/public/exe/latest").json()["release"]["id"] == "beheer"
    assert client.delete("/api/superadmin/exe/beheer", headers=HEADERS).status_code == 200


def test_starting_tenant_upload_does_not_clean_up_legacy_beheer_uploads(env):
    client, db, _ = env
    db.windows_uploads.rows.extend([
        {"id": "beheer", "created_at": "2000-01-01", "state": "uploading"},
        {"id": "huurder", "app_type": "huurder", "created_at": "2000-01-01", "state": "uploading"},
    ])
    db.windows_chunks.rows.extend([
        {"upload_id": "beheer", "index": 0, "data": b"MZ"},
        {"upload_id": "huurder", "index": 0, "data": b"MZ"},
    ])
    assert client.post("/api/superadmin/huurder-exe/upload/init", json={
        "filename": "tenant.exe", "size": 2, "version": "1.0.0",
    }, headers=HEADERS).status_code == 200
    assert any(row["id"] == "beheer" for row in db.windows_uploads.rows)
    assert not any(row["id"] == "huurder" for row in db.windows_uploads.rows)
    assert [row["upload_id"] for row in db.windows_chunks.rows] == ["beheer"]


def test_starting_customer_upload_only_cleans_up_customer_uploads(env):
    client, db, _ = env
    for release_id, app_type in [("beheer", None), ("huurder", "huurder"), ("customer", "klantenscherm")]:
        db.windows_uploads.rows.append({
            "id": release_id, "app_type": app_type, "created_at": "2000-01-01", "state": "uploading",
        })
        db.windows_chunks.rows.append({"upload_id": release_id, "index": 0, "data": b"MZ"})
    assert client.post("/api/superadmin/klantenscherm-exe/upload/init", json={
        "filename": "SuriRent-Klantenscherm-Setup-1.0.0-x64.exe", "size": 2, "version": "1.0.0",
    }, headers=HEADERS).status_code == 200
    assert not any(row["id"] == "customer" for row in db.windows_uploads.rows)
    assert {"beheer", "huurder"} <= {row["id"] for row in db.windows_uploads.rows}
    assert [row["upload_id"] for row in db.windows_chunks.rows] == ["beheer", "huurder"]


@pytest.mark.parametrize("customer_display", [False, True])
def test_kiosk_apk_download_and_delete_leave_existing_apk_and_exe_releases_unchanged(env, customer_display):
    client, db, bucket = env
    route = "klantenscherm-apk" if customer_display else "huurder-apk"
    other_route = "huurder-apk" if customer_display else "klantenscherm-apk"
    _, _, release_store = windows_releases.release_collections(db, True, customer_display=customer_display)
    _, _, other_store = windows_releases.release_collections(db, True, customer_display=not customer_display)
    legacy = {"id": "legacy-apk", "version": "2.0", "is_deleted": False, "downloads": 0}
    db.app_releases.rows.append(dict(legacy))
    db.windows_releases.rows.extend([
        {"id": "beheer", "version": "1.1.8", "is_deleted": False, "downloads": 0, "gridfs_id": "beheer-file", "size": 2},
        {"id": "tenant-exe", "version": "1.0.0", "app_type": "huurder", "is_deleted": False, "downloads": 0, "gridfs_id": "exe-file", "size": 2},
    ])
    release_store.rows.append({
        "id": "tenant-apk", "version": "1.0.0", "app_type": "klantenscherm" if customer_display else "huurder", "is_deleted": False,
        "gridfs_id": "apk-file", "size": 6, "downloads": 0,
    })
    other_store.rows.append({
        "id": "other-apk", "version": "1.0.0", "app_type": "huurder" if customer_display else "klantenscherm",
        "is_deleted": False, "downloads": 0,
    })
    bucket.files.update({"apk-file": b"PK app", "beheer-file": b"MZ", "exe-file": b"MZ"})
    result = client.get(f"/api/public/{route}/download")
    assert result.content == b"PK app"
    name = "Klantenscherm" if customer_display else "Huurder"
    assert result.headers["content-disposition"] == f'attachment; filename="SuriRent-{name}-Kiosk-1.0.0.apk"'
    assert client.get("/api/public/exe/latest").json()["release"]["id"] == "beheer"
    assert client.get("/api/public/huurder-exe/latest").json()["release"]["id"] == "tenant-exe"
    assert client.delete(f"/api/superadmin/{route}/tenant-apk", headers=HEADERS).status_code == 200
    assert client.get(f"/api/public/{route}/latest").json()["available"] is False
    assert client.get(f"/api/public/{other_route}/latest").json()["release"]["id"] == "other-apk"
    assert other_store.rows[0]["downloads"] == 0
    assert client.get("/api/public/exe/download").content == b"MZ"
    assert client.get("/api/public/huurder-exe/download").content == b"MZ"
    assert db.app_releases.rows == [legacy]


@pytest.mark.parametrize("customer_display", [False, True])
@pytest.mark.parametrize("data", [b"MZ invalid", b"not an apk"])
def test_invalid_kiosk_apk_is_not_published(env, data, customer_display):
    _, db, bucket = env
    uploads, chunks, releases = windows_releases.release_collections(db, True, customer_display=customer_display)
    uploads.rows.append({"id": "test", "app_type": "klantenscherm" if customer_display else "huurder"})
    chunks.rows.append({"upload_id": "test", "index": 0, "data": data})
    asyncio.run(windows_releases.finalize_upload(db, bucket, "test", {"size": len(data)}, android=True, customer_display=customer_display))
    assert uploads.rows[0]["state"] == "error"
    assert "geen geldig APK" in uploads.rows[0]["error"]
    assert not releases.rows
    assert bucket.streams[0].aborted


@pytest.mark.parametrize("data,size,message", [
    (b"MZ partial", 11, "Upload onvolledig"),
    (b"PK invalid", len(b"PK invalid"), "geen geldig Windows"),
])
def test_invalid_upload_is_not_published(env, data, size, message):
    _, db, bucket = env
    db.windows_uploads.rows.append({"id": "test"})
    db.windows_chunks.rows.append({"upload_id": "test", "index": 0, "data": data})
    asyncio.run(windows_releases.finalize_upload(db, bucket, "test", {"size": size}))
    assert db.windows_uploads.rows[0]["state"] == "error"
    assert message in db.windows_uploads.rows[0]["error"]
    assert not db.windows_releases.rows
    assert bucket.streams[0].aborted


def test_storage_errors_are_reported_without_exposing_details(env):
    _, db, bucket = env
    bucket.fail_writes = True
    db.windows_uploads.rows.append({"id": "test"})
    db.windows_chunks.rows.append({"upload_id": "test", "index": 0, "data": b"MZ"})
    asyncio.run(windows_releases.finalize_upload(db, bucket, "test", {"size": 2}))
    assert db.windows_uploads.rows[0]["state"] == "error"
    assert "private storage details" not in db.windows_uploads.rows[0]["error"]
    assert not db.windows_releases.rows
