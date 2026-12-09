import asyncio
import os
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, HTTPException, Request
from fastapi.testclient import TestClient

os.environ.setdefault("JWT_SECRET", "windows-release-unit-test-only")

import windows_releases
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
    db = SimpleNamespace(windows_uploads=Collection(), windows_chunks=Collection(), windows_releases=Collection())
    bucket = Bucket()
    monkeypatch.setattr(windows_releases, "AsyncIOMotorGridFSBucket", lambda *args, **kwargs: bucket)
    monkeypatch.setattr(windows_releases, "NoFile", MissingFile)

    async def superadmin(request: Request):
        if request.headers.get("x-role") != "superadmin":
            raise HTTPException(403, "Superadmin vereist")
        return {"id": "admin"}

    app = FastAPI()
    app.include_router(windows_releases.make_windows_releases_router(db, superadmin), prefix="/api")
    with TestClient(app) as client:
        yield client, db, bucket


HEADERS = {"x-role": "superadmin"}


def test_upload_routes_require_superadmin_and_validate_input(env):
    client, _, _ = env
    payload = {"filename": "setup.exe", "size": 100, "version": "1.1.7"}
    for method, url in [
        ("get", "/api/superadmin/exe"),
        ("post", "/api/superadmin/exe/upload/init"),
        ("put", "/api/superadmin/exe/upload/missing/chunk/0"),
        ("post", "/api/superadmin/exe/upload/missing/complete"),
        ("get", "/api/superadmin/exe/upload/missing/status"),
        ("delete", "/api/superadmin/exe/missing"),
    ]:
        assert client.request(method, url, json=payload).status_code == 403
    for changes in [{"filename": "setup.apk"}, {"size": 0}, {"size": windows_releases.MAX_SIZE + 1}, {"version": " "}]:
        assert client.post("/api/superadmin/exe/upload/init", json={**payload, **changes}, headers=HEADERS).status_code == 400


def test_chunked_exe_upload_public_download_and_delete(env):
    client, db, bucket = env
    data = b"MZ" + b"installer" * 140000
    result = client.post("/api/superadmin/exe/upload/init", json={
        "filename": "setup.exe", "size": len(data), "version": "1.1.7", "notes": "Windows",
    }, headers=HEADERS)
    assert result.status_code == 200
    upload_id = result.json()["upload_id"]
    base = f"/api/superadmin/exe/upload/{upload_id}"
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
    assert len(db.windows_releases.rows) == 1
    latest = client.get("/api/public/exe/latest").json()
    assert latest["available"]
    assert "gridfs_id" not in latest["release"]
    download = client.get("/api/public/exe/download")
    assert download.content == data
    assert download.headers["content-length"] == str(len(data))
    assert download.headers["content-disposition"] == 'attachment; filename="SuriRent-Setup-1.1.7.exe"'
    assert db.windows_releases.rows[0]["downloads"] == 1
    assert bucket.reader.closed
    assert client.delete(f"/api/superadmin/exe/{upload_id}", headers=HEADERS).status_code == 200
    assert client.get("/api/public/exe/latest").json()["available"] is False
    assert client.get("/api/public/exe/download").status_code == 404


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
