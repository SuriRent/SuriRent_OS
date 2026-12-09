import ast
import asyncio
import logging
import re
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi import HTTPException
from fastapi.responses import StreamingResponse


def load_server_functions(*names, namespace):
    tree = ast.parse((Path(__file__).parents[1] / "server.py").read_text(encoding="utf-8-sig"))
    nodes = [node for node in tree.body if isinstance(node, ast.AsyncFunctionDef) and node.name in names]
    for node in nodes:
        node.decorator_list = []
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "server.py", "exec"), namespace)


class Cursor:
    def __init__(self, chunks):
        self.chunks = chunks

    def sort(self, *args):
        return self

    async def to_list(self, length):
        return list(self.chunks)

    def __aiter__(self):
        async def iterate():
            for chunk in self.chunks:
                yield chunk
        return iterate()


class Chunks:
    def __init__(self, chunks):
        self.rows = [{"index": i, "data": chunk} for i, chunk in enumerate(chunks)]

    def find(self, *args):
        return Cursor(self.rows)

    async def delete_many(self, *args):
        self.rows.clear()


class Uploads:
    def __init__(self):
        self.row = {"id": "upload-1"}

    async def find_one(self, query, *args):
        return dict(self.row) if query.get("id") == self.row["id"] else None

    async def update_one(self, query, update):
        self.row.update(update["$set"])

    async def find_one_and_update(self, query, update):
        if self.row.get("state") in query["state"]["$nin"]:
            return None
        previous = dict(self.row)
        self.row.update(update["$set"])
        return previous


class Releases:
    def __init__(self):
        self.rows = []

    async def find_one(self, query, *args, **kwargs):
        return next((dict(r) for r in self.rows if all(r.get(k) == v for k, v in query.items())), None)

    async def insert_one(self, row):
        self.rows.append(dict(row))

    async def update_one(self, query, update):
        for row in self.rows:
            if row["id"] == query["id"]:
                row["downloads"] += update["$inc"]["downloads"]


class GridIn:
    def __init__(self, bucket):
        self.bucket = bucket
        self._id = "grid-1"
        self.data = bytearray()
        self.closed = False
        self.aborted = False

    async def write(self, data):
        if self.bucket.fail_writes:
            raise RuntimeError("private storage details")
        self.data.extend(data)

    async def close(self):
        self.closed = True
        self.bucket.files[self._id] = bytes(self.data)

    async def abort(self):
        self.closed = True
        self.aborted = True


class GridOut:
    def __init__(self, data):
        self.data = data
        self.closed = False

    async def read(self, size):
        chunk, self.data = self.data[:size], self.data[size:]
        return chunk

    def close(self):
        self.closed = True


class Bucket:
    def __init__(self):
        self.files = {}
        self.fail_writes = False
        self.streams = []

    def open_upload_stream(self, *args, **kwargs):
        stream = GridIn(self)
        self.streams.append(stream)
        return stream

    async def open_download_stream(self, file_id):
        if file_id not in self.files:
            raise MissingFile()
        self.reader = GridOut(self.files[file_id])
        return self.reader


class MissingFile(Exception):
    pass


@pytest.fixture
def env():
    db = SimpleNamespace(
        apk_uploads=Uploads(), apk_chunks=Chunks([b"P", b"K\x03\x04", b"APK bytes"]),
        app_releases=Releases(),
    )
    bucket = Bucket()
    legacy = SimpleNamespace(open_object_stream=Mock())
    context = {
        "db": db, "apk_release_bucket": bucket, "_objstore": legacy,
        "_logging": logging, "__name__": "apk_test", "asyncio": asyncio, "re": re,
        "iso": lambda date: "2026-01-01", "now_utc": lambda: None,
        "NoFile": MissingFile, "HTTPException": HTTPException, "StreamingResponse": StreamingResponse,
        "Depends": lambda dependency: None, "require_role": lambda role: None,
    }
    load_server_functions("_apk_finalize", "_latest_apk", "apk_download_public", "apk_upload_complete", namespace=context)
    return db, bucket, legacy, context


def run(coro):
    return asyncio.run(coro)


async def response_bytes(response):
    return b"".join([chunk async for chunk in response.body_iterator])


def test_finalize_and_download_use_database_and_preserve_bytes(env):
    db, bucket, legacy, context = env
    expected = b"PK\x03\x04APK bytes"
    up = {"size": len(expected), "version": "1.2.3", "notes": "", "filename": "app.apk"}
    run(context["_apk_finalize"]("upload-1", up, "admin"))
    assert db.apk_uploads.row["state"] == "done"
    assert db.app_releases.rows[0]["gridfs_id"] == "grid-1"
    assert bucket.files["grid-1"] == expected
    assert not db.apk_chunks.rows
    response = run(context["apk_download_public"]())
    assert run(response_bytes(response)) == expected
    assert response.headers["content-length"] == str(len(expected))
    assert db.app_releases.rows[0]["downloads"] == 1
    assert bucket.reader.closed
    legacy.open_object_stream.assert_not_called()


@pytest.mark.parametrize("chunks,size,error", [
    ([b"PK", b"data"], 8, "Upload onvolledig"),
    ([b"not an apk"], 10, "geen geldig APK"),
])
def test_invalid_upload_is_not_published(env, chunks, size, error):
    db, bucket, _, context = env
    db.apk_chunks = Chunks(chunks)
    run(context["_apk_finalize"]("upload-1", {"size": size}, "admin"))
    assert error in db.apk_uploads.row["error"]
    assert db.apk_uploads.row["state"] == "error"
    assert not db.app_releases.rows and not bucket.files
    assert bucket.streams[0].aborted


def test_storage_failure_is_reported_without_publishing_or_exposing_details(env):
    db, bucket, _, context = env
    bucket.fail_writes = True
    run(context["_apk_finalize"]("upload-1", {"size": 20}, "admin"))
    assert db.apk_uploads.row["state"] == "error"
    assert "private storage details" not in db.apk_uploads.row["error"]
    assert bucket.streams[0].aborted
    assert not db.app_releases.rows
    assert db.apk_chunks.rows


def test_retry_does_not_duplicate_a_previously_saved_release(env):
    db, bucket, _, context = env
    db.app_releases.rows.append({"id": "upload-1", "is_deleted": False})
    run(context["_apk_finalize"]("upload-1", {}, "admin"))
    assert db.apk_uploads.row["state"] == "done"
    assert len(db.app_releases.rows) == 1
    assert not bucket.streams


def test_chunk_cleanup_failure_does_not_reverse_successful_release(env):
    db, bucket, _, context = env

    async def fail_cleanup(*args):
        raise RuntimeError("cleanup failed")

    db.apk_chunks.delete_many = fail_cleanup
    up = {"size": len(b"PK\x03\x04APK bytes"), "version": "1", "notes": "", "filename": "app.apk"}
    run(context["_apk_finalize"]("upload-1", up, "admin"))
    assert db.apk_uploads.row["state"] == "done"
    assert len(db.app_releases.rows) == 1
    assert bucket.files["grid-1"] == b"PK\x03\x04APK bytes"


def test_complete_claims_only_one_background_finalizer(env):
    db, _, _, context = env
    called = []

    async def finalize(upload_id, up, user_id):
        called.append((upload_id, user_id))

    context["_apk_finalize"] = finalize

    async def complete_twice():
        first = await context["apk_upload_complete"]("upload-1", {"id": "admin"})
        second = await context["apk_upload_complete"]("upload-1", {"id": "admin"})
        await asyncio.sleep(0)
        return first, second

    first, second = run(complete_twice())
    assert first["state"] == second["state"] == "processing"
    assert db.apk_uploads.row["state"] == "processing"
    assert called == [("upload-1", "admin")]


def test_legacy_object_storage_download_still_works(env):
    db, _, legacy, context = env
    db.app_releases.rows.append({
        "id": "old", "is_deleted": False, "version": "old", "size": 3,
        "storage_path": "old.apk", "downloads": 0,
    })
    response = SimpleNamespace(iter_content=Mock(return_value=iter([b"APK"])), close=Mock())
    legacy.open_object_stream.return_value = response
    result = run(context["apk_download_public"]())
    assert run(response_bytes(result)) == b"APK"
    legacy.open_object_stream.assert_called_once_with("old.apk")
    response.close.assert_called_once()


def test_missing_database_file_returns_error(env):
    db, _, _, context = env
    db.app_releases.rows.append({
        "id": "missing", "is_deleted": False, "version": "1", "size": 3,
        "gridfs_id": "missing", "downloads": 0,
    })
    with pytest.raises(HTTPException) as error:
        run(context["apk_download_public"]())
    assert error.value.status_code == 502
    assert db.app_releases.rows[0]["downloads"] == 0
