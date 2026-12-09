import asyncio
import logging
import re
import uuid
from datetime import timedelta

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from gridfs.errors import NoFile
from motor.motor_asyncio import AsyncIOMotorGridFSBucket
from pydantic import BaseModel

from auth_utils import iso, now_utc

MAX_SIZE = 300 * 1024 * 1024
CHUNK_SIZE = 1024 * 1024
logger = logging.getLogger(__name__)


class UploadValidationError(ValueError):
    pass


class WindowsUploadInit(BaseModel):
    filename: str
    size: int
    version: str
    notes: str = ""


def public_release(release):
    return {key: release.get(key) for key in (
        "id", "version", "notes", "filename", "size", "created_at", "downloads",
    )}


async def finalize_upload(db, bucket, upload_id, upload):
    stream = None
    try:
        if not await db.windows_releases.find_one({"id": upload_id}):
            stream = bucket.open_upload_stream(
                f"{upload_id}.exe", metadata={"content_type": "application/octet-stream"},
            )
            size = 0
            header = bytearray()
            expected_index = 0
            async for part in db.windows_chunks.find({"upload_id": upload_id}).sort("index", 1):
                if part["index"] != expected_index:
                    raise UploadValidationError("Upload onvolledig — probeer opnieuw")
                expected_index += 1
                data = bytes(part["data"])
                size += len(data)
                if size > upload["size"]:
                    raise UploadValidationError("Upload onvolledig — probeer opnieuw")
                if len(header) < 2:
                    header.extend(data[:2 - len(header)])
                await stream.write(data)
            if size != upload["size"]:
                raise UploadValidationError("Upload onvolledig — probeer opnieuw")
            if header != b"MZ":
                raise UploadValidationError("Dit is geen geldig Windows EXE-bestand")
            await stream.close()
            await db.windows_releases.insert_one({
                "id": upload_id, "version": upload["version"], "notes": upload["notes"],
                "filename": upload["filename"], "size": size, "gridfs_id": stream._id,
                "is_deleted": False, "downloads": 0, "created_by": upload["created_by"],
                "created_at": iso(now_utc()),
            })
        await db.windows_uploads.update_one(
            {"id": upload_id}, {"$set": {"state": "done", "release_id": upload_id}},
        )
    except Exception as error:
        if stream is not None and not stream.closed:
            try:
                await stream.abort()
            except Exception:
                logger.exception("Windows upload cleanup failed: %s", upload_id)
        logger.exception("Windows upload finalization failed: %s", upload_id)
        message = str(error) if isinstance(error, UploadValidationError) else (
            "Opslaan kon niet worden bevestigd. Controleer de versielijst voordat je opnieuw uploadt."
        )
        await db.windows_uploads.update_one(
            {"id": upload_id}, {"$set": {"state": "error", "error": message}},
        )
        return
    try:
        await db.windows_chunks.delete_many({"upload_id": upload_id})
    except Exception:
        logger.exception("Windows chunk cleanup failed: %s", upload_id)


def make_windows_releases_router(db, require_superadmin):
    router = APIRouter()
    bucket = AsyncIOMotorGridFSBucket(db, bucket_name="windows_release_blobs")

    @router.post("/superadmin/exe/upload/init")
    async def upload_init(body: WindowsUploadInit, user=Depends(require_superadmin)):
        if not body.filename.lower().endswith(".exe"):
            raise HTTPException(400, "Alleen .exe bestanden zijn toegestaan")
        if body.size <= 0 or body.size > MAX_SIZE:
            raise HTTPException(400, "Ongeldige bestandsgrootte (max 300 MB)")
        if not body.version.strip():
            raise HTTPException(400, "Versienummer is verplicht")
        stale = [item["id"] async for item in db.windows_uploads.find(
            {"created_at": {"$lt": iso(now_utc() - timedelta(days=1))},
             "state": {"$ne": "processing"}}, {"id": 1},
        )]
        if stale:
            await db.windows_chunks.delete_many({"upload_id": {"$in": stale}})
            await db.windows_uploads.delete_many({"id": {"$in": stale}})
        upload_id = str(uuid.uuid4())
        await db.windows_uploads.insert_one({
            "id": upload_id, "filename": body.filename, "size": body.size,
            "version": body.version.strip(), "notes": body.notes.strip(),
            "created_by": user["id"], "created_at": iso(now_utc()), "state": "uploading",
        })
        return {"upload_id": upload_id, "chunk_size": CHUNK_SIZE}

    @router.put("/superadmin/exe/upload/{upload_id}/chunk/{index}")
    async def upload_chunk(upload_id: str, index: int, request: Request, user=Depends(require_superadmin)):
        upload = await db.windows_uploads.find_one({"id": upload_id})
        if not upload:
            raise HTTPException(404, "Upload niet gevonden")
        if upload["state"] != "uploading":
            raise HTTPException(409, "Upload wordt al verwerkt")
        if index < 0 or index >= (upload["size"] + CHUNK_SIZE - 1) // CHUNK_SIZE:
            raise HTTPException(400, "Ongeldig stuknummer")
        data = bytearray()
        async for block in request.stream():
            data.extend(block)
            if len(data) > CHUNK_SIZE:
                raise HTTPException(400, "Ongeldig stuk")
        if len(data) != min(CHUNK_SIZE, upload["size"] - index * CHUNK_SIZE):
            raise HTTPException(400, "Ongeldige stukgrootte")
        await db.windows_chunks.update_one(
            {"upload_id": upload_id, "index": index},
            {"$set": {"data": bytes(data)}}, upsert=True,
        )
        return {"ok": True, "index": index}

    @router.post("/superadmin/exe/upload/{upload_id}/complete")
    async def upload_complete(upload_id: str, user=Depends(require_superadmin)):
        upload = await db.windows_uploads.find_one({"id": upload_id})
        if not upload:
            raise HTTPException(404, "Upload niet gevonden")
        if upload["state"] in ("processing", "done"):
            return {"state": upload["state"]}
        parts = await db.windows_chunks.find({"upload_id": upload_id}, {"index": 1}).sort("index", 1).to_list(None)
        count = (upload["size"] + CHUNK_SIZE - 1) // CHUNK_SIZE
        if [part["index"] for part in parts] != list(range(count)):
            raise HTTPException(400, "Upload onvolledig — probeer opnieuw")
        claimed = await db.windows_uploads.find_one_and_update(
            {"id": upload_id, "state": {"$nin": ["processing", "done"]}},
            {"$set": {"state": "processing", "error": None}},
        )
        if claimed:
            asyncio.create_task(finalize_upload(db, bucket, upload_id, upload))
        return {"state": "processing"}

    @router.get("/superadmin/exe/upload/{upload_id}/status")
    async def upload_status(upload_id: str, user=Depends(require_superadmin)):
        upload = await db.windows_uploads.find_one({"id": upload_id})
        if not upload:
            raise HTTPException(404, "Upload niet gevonden")
        return {key: upload.get(key) for key in ("state", "error", "release_id")}

    @router.get("/superadmin/exe")
    async def releases(user=Depends(require_superadmin)):
        rows = await db.windows_releases.find({"is_deleted": False}).sort("created_at", -1).to_list(100)
        return [public_release(row) for row in rows]

    @router.delete("/superadmin/exe/{release_id}")
    async def delete_release(release_id: str, user=Depends(require_superadmin)):
        result = await db.windows_releases.update_one(
            {"id": release_id, "is_deleted": False},
            {"$set": {"is_deleted": True, "deleted_at": iso(now_utc())}},
        )
        if not result.matched_count:
            raise HTTPException(404, "Versie niet gevonden")
        return {"ok": True}

    async def latest():
        return await db.windows_releases.find_one({"is_deleted": False}, sort=[("created_at", -1)])

    @router.get("/public/exe/latest")
    async def latest_public():
        release = await latest()
        return {"available": bool(release), "release": public_release(release) if release else None}

    @router.get("/public/exe/download")
    async def download():
        release = await latest()
        if not release:
            raise HTTPException(404, "Nog geen Windows-app beschikbaar")
        try:
            reader = await bucket.open_download_stream(release["gridfs_id"])
        except NoFile as error:
            raise HTTPException(502, "Het Windows-bestand is niet beschikbaar.") from error

        async def chunks():
            try:
                while True:
                    data = await reader.read(256 * 1024)
                    if not data:
                        break
                    yield data
            finally:
                reader.close()

        await db.windows_releases.update_one({"id": release["id"]}, {"$inc": {"downloads": 1}})
        version = re.sub(r"[^0-9A-Za-z._-]", "", release["version"]) or "latest"
        return StreamingResponse(chunks(), media_type="application/octet-stream", headers={
            "Content-Disposition": f'attachment; filename="SuriRent-Setup-{version}.exe"',
            "Content-Length": str(release["size"]), "Cache-Control": "no-store",
        })

    return router
