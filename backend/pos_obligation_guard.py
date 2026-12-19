"""Shared serialization point for unwired POS preparation and dispatch."""

import hashlib
import json
import re
import uuid

from fastapi import HTTPException
from pymongo import ReadPreference
from pymongo.errors import DuplicateKeyError
from pymongo.read_concern import ReadConcern

from pos_connector_registry import DURABLE_WRITE_CONCERN


def _key(company_id, obligation_id):
    value = json.dumps([company_id, obligation_id], ensure_ascii=True, separators=(",", ":"))
    return hashlib.sha256(value.encode("ascii")).hexdigest()


async def ensure_guard(db, *, company_id, obligation_id):
    collection = db.pos_obligation_guards.with_options(write_concern=DURABLE_WRITE_CONCERN)
    identity = {"_id": _key(company_id, obligation_id), "company_id": company_id, "obligation_id": obligation_id}
    race_error = None
    try:
        await collection.update_one(
            {"_id": identity["_id"]},
            {"$setOnInsert": {**identity, "generation": uuid.uuid4().hex}}, upsert=True,
        )
    except DuplicateKeyError as error:
        race_error = error
    existing = await collection.with_options(
        read_preference=ReadPreference.PRIMARY, read_concern=ReadConcern("majority"),
    ).find_one(identity, {"_id": 1, "generation": 1})
    if existing is None:
        raise HTTPException(409, "De POS-beveiliging vereist controle. Start geen betaling.") from race_error
    generation = existing.get("generation")
    return generation if isinstance(generation, str) and re.fullmatch(r"[a-f0-9]{32}", generation) else None


async def inspect_guard(db, *, company_id, obligation_id, expected_generation, session):
    identity = {"_id": _key(company_id, obligation_id), "company_id": company_id, "obligation_id": obligation_id}
    collection = db.pos_obligation_guards
    if session is None:
        collection = collection.with_options(read_preference=ReadPreference.PRIMARY)
    guard = await collection.find_one(identity, {"_id": 0, "generation": 1}, session=session)
    if expected_generation is None:
        preparation_state = "missing"
    elif not isinstance(expected_generation, str) or not re.fullmatch(r"[a-f0-9]{32}", expected_generation):
        preparation_state = "invalid"
    else:
        preparation_state = "valid"
    if guard is None:
        guard_state = "missing"
    else:
        generation = guard.get("generation")
        if not isinstance(generation, str) or not re.fullmatch(r"[a-f0-9]{32}", generation):
            guard_state = "invalid"
        elif preparation_state != "valid":
            guard_state = "unverifiable"
        else:
            guard_state = "matches" if generation == expected_generation else "changed"
    return {"preparation_guard": preparation_state, "guard": guard_state}


async def touch_guard(db, *, company_id, obligation_id, session, expected_generation=None):
    identity = {"_id": _key(company_id, obligation_id), "company_id": company_id, "obligation_id": obligation_id}
    if expected_generation is not None:
        identity["generation"] = expected_generation
    result = await db.pos_obligation_guards.update_one(
        identity, {"$set": {"coordination_nonce": uuid.uuid4().hex}}, session=session,
    )
    if not result.matched_count:
        raise HTTPException(409, "De POS-beveiliging vereist controle. Start geen betaling.")
