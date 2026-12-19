"""Production connector registration and local-release primitives.

The caller must enforce the production feature gate for new registrations and
authenticate and authorize the company administrator for management actions.
Enrollment credentials and device credentials must only travel over HTTPS.
"""

import hashlib
import re
import secrets
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException
from pymongo import ReturnDocument
from pymongo.write_concern import WriteConcern


TOKEN_PATTERN = re.compile(r"[A-Za-z0-9_-]{43}\Z")
DURABLE_WRITE_CONCERN = WriteConcern(w="majority", j=True, wtimeout=5000)


def valid_identifier(value):
    return isinstance(value, str) and 0 < len(value) <= 128 and value == value.strip() and "\x00" not in value


def _collection(db):
    return db.pos_live_connectors.with_options(write_concern=DURABLE_WRITE_CONCERN)


def _token_hash(token):
    return hashlib.sha256(token.encode("ascii")).hexdigest()


async def create(db, *, company_id, name, created_by):
    if not valid_identifier(company_id) or not valid_identifier(created_by) \
            or not isinstance(name, str) or not name.strip() or len(name.strip()) > 64 \
            or any(ord(char) < 32 or ord(char) == 127 for char in name):
        raise HTTPException(400, "De productieconnectorgegevens zijn ongeldig.")
    now = datetime.now(timezone.utc)
    expires = now + timedelta(minutes=10)
    token = secrets.token_urlsafe(32)
    connector_id = str(uuid.uuid4())
    name = name.strip()
    await _collection(db).insert_one({
        "_id": connector_id, "company_id": company_id, "mode": "live", "name": name,
        "status": "pending", "enrollment_hash": _token_hash(token), "enrollment_expires": expires,
        "created_at": now.isoformat(), "created_by": created_by,
    })
    return {"id": connector_id, "name": name, "enrollment_token": token, "expires_at": expires.isoformat()}


async def enroll(db, *, company_id, connector_id, enrollment_token):
    if not valid_identifier(company_id) or not valid_identifier(connector_id) \
            or not isinstance(enrollment_token, str) or not TOKEN_PATTERN.fullmatch(enrollment_token):
        raise HTTPException(401, "Ongeldige connectorregistratie.")
    now = datetime.now(timezone.utc)
    device_token = secrets.token_urlsafe(32)
    doc = await _collection(db).find_one_and_update(
        {"_id": connector_id, "company_id": company_id, "mode": "live", "status": "pending",
         "enrollment_hash": _token_hash(enrollment_token), "enrollment_expires": {"$gt": now}},
        {"$set": {"status": "active", "device_hash": _token_hash(device_token), "enrolled_at": now.isoformat()},
         "$unset": {"enrollment_hash": "", "enrollment_expires": ""}},
        return_document=ReturnDocument.AFTER,
    )
    if not doc:
        raise HTTPException(401, "De koppelcode is ongeldig, verlopen of al gebruikt.")
    return {"id": connector_id, "device_token": device_token}


async def heartbeat(db, *, company_id, connector_id, device_token):
    if not valid_identifier(company_id) or not valid_identifier(connector_id) \
            or not isinstance(device_token, str) or not TOKEN_PATTERN.fullmatch(device_token):
        raise HTTPException(401, "Ongeldige connectorregistratie.")
    result = await _collection(db).update_one(
        {"_id": connector_id, "company_id": company_id, "mode": "live", "status": "active",
         "device_hash": _token_hash(device_token)},
        {"$set": {"last_seen": datetime.now(timezone.utc).isoformat()}},
    )
    if not result.matched_count:
        raise HTTPException(401, "De productieconnector is niet gekoppeld of is ingetrokken.")
    pending = await _collection(db).find_one({
        "_id": connector_id, "company_id": company_id, "mode": "live", "status": "active",
        "device_hash": _token_hash(device_token), "probe_expires": {"$gt": datetime.now(timezone.utc)},
        "probe_acknowledged_at": {"$exists": False},
    }, {"probe_id": 1})
    result = {"id": connector_id, "mode": "live", "status": "connected"}
    if pending and "probe_id" in pending:
        result["probe_id"] = pending["probe_id"]
    return result


async def create_connection_probe(db, *, company_id, connector_id):
    """Create one short-lived, non-payment request for an enrolled connector."""
    if not valid_identifier(company_id) or not valid_identifier(connector_id):
        raise HTTPException(400, "De connectorgegevens zijn ongeldig.")
    now = datetime.now(timezone.utc)
    probe_id = str(uuid.uuid4())
    expires = now + timedelta(minutes=2)
    expires = expires.replace(microsecond=(expires.microsecond // 1000) * 1000)
    result = await _collection(db).update_one({
        "_id": connector_id, "company_id": company_id, "mode": "live", "status": "active",
        "$or": [{"probe_id": {"$exists": False}}, {"probe_expires": {"$lte": now}},
                {"probe_acknowledged_at": {"$exists": True}}],
    }, {"$set": {"probe_id": probe_id, "probe_expires": expires},
        "$unset": {"probe_acknowledged_at": ""}})
    if not result.matched_count:
        raise HTTPException(409, "Connector niet beschikbaar of een verbindingstest loopt al.")
    return {"id": probe_id, "state": "pending", "expires_at": expires.isoformat()}


async def connection_probe_status(db, *, company_id, connector_id):
    if not valid_identifier(company_id) or not valid_identifier(connector_id):
        raise HTTPException(400, "De connectorgegevens zijn ongeldig.")
    row = await _collection(db).find_one(
        {"_id": connector_id, "company_id": company_id, "mode": "live"},
        {"status": 1, "probe_id": 1, "probe_expires": 1, "probe_acknowledged_at": 1},
    )
    if row is None:
        raise HTTPException(404, "Productieconnector niet gevonden.")
    probe_id = row.get("probe_id")
    if probe_id is None:
        if "probe_id" in row or "probe_expires" in row or "probe_acknowledged_at" in row:
            raise HTTPException(409, "De verbindingstest vereist controle.")
        return {"state": "none"}
    expires = row.get("probe_expires")
    if not isinstance(probe_id, str) or not re.fullmatch(
            r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", probe_id
    ) or not isinstance(expires, datetime) or (
        "probe_acknowledged_at" in row and not isinstance(row["probe_acknowledged_at"], datetime)
    ):
        raise HTTPException(409, "De verbindingstest vereist controle.")
    expires = expires.replace(tzinfo=timezone.utc) if expires.tzinfo is None else expires
    state = ("received" if isinstance(row.get("probe_acknowledged_at"), datetime)
             else "expired" if expires <= datetime.now(timezone.utc) or row.get("status") != "active"
             else "pending")
    return {"id": probe_id, "state": state, "expires_at": expires.isoformat()}


async def acknowledge_connection_probe(db, *, company_id, connector_id, device_token, probe_id):
    if (not valid_identifier(company_id) or not valid_identifier(connector_id)
            or not isinstance(device_token, str) or not TOKEN_PATTERN.fullmatch(device_token)
            or not isinstance(probe_id, str) or not re.fullmatch(
                r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", probe_id)):
        raise HTTPException(400, "De verbindingstest is ongeldig.")
    now = datetime.now(timezone.utc)
    result = await _collection(db).update_one({
        "_id": connector_id, "company_id": company_id, "mode": "live", "status": "active",
        "device_hash": _token_hash(device_token), "probe_id": probe_id,
        "probe_expires": {"$gt": now}, "probe_acknowledged_at": {"$exists": False},
    }, {"$set": {"probe_acknowledged_at": now}})
    if not result.matched_count:
        raise HTTPException(409, "De verbindingstest is verlopen of niet beschikbaar.")
    return {"id": probe_id, "mode": "live", "status": "received"}


async def revoke(db, *, company_id, connector_id, revoked_by):
    if not valid_identifier(company_id) or not valid_identifier(connector_id) or not valid_identifier(revoked_by):
        raise HTTPException(400, "De connectorgegevens zijn ongeldig.")
    identity = {"_id": connector_id, "company_id": company_id, "mode": "live"}
    result = await _collection(db).update_one(
        {**identity, "status": {"$in": ["pending", "active"]}},
        {"$set": {"status": "revoked", "revoked_at": datetime.now(timezone.utc).isoformat(),
                  "revoked_by": revoked_by},
         "$unset": {"enrollment_hash": "", "enrollment_expires": "", "device_hash": ""}},
    )
    if not result.matched_count:
        existing = await _collection(db).find_one(identity, {"status": 1})
        if not existing:
            raise HTTPException(404, "Productieconnector niet gevonden.")
        if existing.get("status") != "revoked":
            raise HTTPException(409, "De productieconnector vereist controle.")
    return {"status": "revoked"}


async def issue_local_release(db, *, company_id, connector_id, issued_by):
    if not valid_identifier(company_id) or not valid_identifier(connector_id) or not valid_identifier(issued_by):
        raise HTTPException(400, "De connectorgegevens zijn ongeldig.")
    token = secrets.token_urlsafe(32)
    expires = datetime.now(timezone.utc) + timedelta(minutes=10)
    result = await _collection(db).update_one(
        {"_id": connector_id, "company_id": company_id, "mode": "live", "status": "revoked"},
        {"$set": {"local_release_hash": _token_hash(token), "local_release_expires": expires,
                  "local_release_issued_by": issued_by}},
    )
    if not result.matched_count:
        raise HTTPException(409, "Trek de productieconnector eerst in.")
    return {"id": connector_id, "mode": "live", "release_token": token, "expires_at": expires.isoformat()}


async def consume_local_release(db, *, connector_id, release_token):
    if not valid_identifier(connector_id) or not isinstance(release_token, str) \
            or not TOKEN_PATTERN.fullmatch(release_token):
        raise HTTPException(401, "Ongeldige ontkoppelcode.")
    now = datetime.now(timezone.utc)
    result = await _collection(db).update_one(
        {"_id": connector_id, "mode": "live", "status": "revoked", "local_release_hash": _token_hash(release_token),
         "local_release_expires": {"$gt": now}},
        {"$set": {"local_release_used_at": now.isoformat()},
         "$unset": {"local_release_hash": "", "local_release_expires": ""}},
    )
    if not result.matched_count:
        raise HTTPException(401, "De ontkoppelcode is ongeldig, verlopen of al gebruikt.")
    return {"id": connector_id, "mode": "live", "status": "release_approved"}
