import asyncio
import os
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

os.environ.setdefault("MONGO_URL", "mongodb://127.0.0.1:27017")
os.environ.setdefault("DB_NAME", "wifi_contract_test")
os.environ.setdefault("JWT_SECRET", "wifi-contract-test-only")
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import server


class Jobs:
    def __init__(self):
        self.docs = {}

    async def insert_one(self, doc):
        self.docs[doc["_id"]] = dict(doc)

    def matches(self, doc, query):
        return all(doc.get(k) == v if not isinstance(v, dict) else doc.get(k) > v["$gt"]
                   for k, v in query.items())

    async def find_one_and_update(self, query, update):
        doc = self.docs.get(query["_id"])
        if not doc or not self.matches(doc, query):
            return None
        old = dict(doc)
        doc.update(update["$set"])
        for key in update.get("$unset", {}):
            doc.pop(key, None)
        return old

    async def find_one(self, query, *_):
        doc = self.docs.get(query["_id"])
        return doc if doc and self.matches(doc, query) else None

    async def update_one(self, query, update):
        doc = self.docs.get(query["_id"])
        found = bool(doc and self.matches(doc, query))
        if found:
            doc.update(update["$set"])
        return SimpleNamespace(matched_count=int(found))

    async def delete_one(self, query):
        self.docs.pop(query["_id"], None)


def test_remote_contract_job_is_scoped_single_use_and_reports_acceptance(monkeypatch):
    jobs = Jobs()
    printer = {"id": "p1", "company_id": "a", "kind": "wifi"}

    async def find_printer(query, *_):
        return printer if all(printer.get(k) == v for k, v in query.items() if not isinstance(v, dict)) else None

    async def pdf(contract_id, user):
        assert contract_id == "c1" and user["active_company_id"] == "a"
        return b"%PDF-1.4 test"

    async def online(cid, **_):
        return [{"id": "p1", "kind": "wifi"}] if cid == "a" else []

    events = []

    async def publish(channel, event, **_):
        events.append(event)

    async def by_token(token):
        return printer if token == "valid" else {"id": "p2", "company_id": "b", "kind": "wifi"}

    monkeypatch.setattr(server, "db", SimpleNamespace(
        kiosk_printers=SimpleNamespace(find_one=find_printer), wifi_contract_print_jobs=jobs))
    monkeypatch.setattr(server, "_wifi_contract_pdf", pdf)
    monkeypatch.setattr(server, "_online_printers", online)
    monkeypatch.setattr(server, "_kb_publish", publish)
    monkeypatch.setattr(server, "_printer_by_token", by_token)
    user = {"active_company_id": "a", "role": "admin"}
    result = asyncio.run(server.wifi_contract_remote_print("c1", server.RemotePrintIn(printer_id="p1"), user))
    job = result["job_id"]
    assert events[0]["data"] == {"template": "contract_pdf"}
    assert b"%PDF" not in repr(events).encode()
    other = SimpleNamespace(headers={"authorization": "Bearer other"})
    with pytest.raises(HTTPException) as error:
        asyncio.run(server.wifi_contract_job_pdf(job, other))
    assert error.value.status_code == 404
    valid = SimpleNamespace(headers={"authorization": "Bearer valid"})
    response = asyncio.run(server.wifi_contract_job_pdf(job, valid))
    async def read_response():
        return b"".join([part async for part in response.body_iterator])
    assert asyncio.run(read_response()) == b"%PDF-1.4 test"
    assert "pdf" not in jobs.docs[job]
    with pytest.raises(HTTPException):
        asyncio.run(server.wifi_contract_job_pdf(job, valid))
    asyncio.run(server.wifi_contract_job_result(job, server.WifiContractJobResult(ok=True), valid))
    assert asyncio.run(server.wifi_contract_job_status(job, user)) == {"state": "accepted"}
    with pytest.raises(HTTPException):
        asyncio.run(server.wifi_contract_job_status(job, {"active_company_id": "b"}))


def test_contract_pdf_respects_company_and_imported_document_permissions(monkeypatch):
    async def find_one(query, *_):
        return {"id": "c1", "company_id": "a", "imported_document": True} if query == {
            "id": "c1", "company_id": "a"
        } else None

    async def pdf(contract):
        return b"%PDF-1.4"

    monkeypatch.setattr(server, "db", SimpleNamespace(contracts=SimpleNamespace(find_one=find_one)))
    monkeypatch.setattr(server, "_contract_pdf_bytes", pdf)
    assert asyncio.run(server._wifi_contract_pdf("c1", {"active_company_id": "a", "role": "admin"})) == b"%PDF-1.4"
    for user, status in [
        ({"active_company_id": "b", "role": "admin"}, 404),
        ({"active_company_id": "a", "role": "boekhouder"}, 403),
        ({"role": "admin"}, 403),
    ]:
        with pytest.raises(HTTPException) as error:
            asyncio.run(server._wifi_contract_pdf("c1", user))
        assert error.value.status_code == status


def test_revoked_printer_cannot_claim_contract(monkeypatch):
    async def revoked(_token):
        return None

    monkeypatch.setattr(server, "_printer_by_token", revoked)
    request = SimpleNamespace(headers={"authorization": "Bearer revoked"})
    with pytest.raises(HTTPException) as error:
        asyncio.run(server.wifi_contract_job_pdf("job", request))
    assert error.value.status_code == 401
