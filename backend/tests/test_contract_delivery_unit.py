import ast
import asyncio
import base64
import copy
import hashlib
import io
import logging
import re
import secrets
import smtplib
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException, Request
from PIL import Image, ImageDraw


SOURCE = Path(__file__).resolve().parents[1] / "server.py"


def load_functions(names, namespace):
    nodes = [node for node in ast.parse(SOURCE.read_text(encoding="utf-8")).body
             if isinstance(node, ast.AsyncFunctionDef) and node.name in names]
    for node in nodes:
        node.decorator_list = []
    namespace.update({"asyncio": asyncio, "base64": base64, "io": io,
                      "HTTPException": HTTPException, "Request": Request,
                      "SignIn": object, "Optional": __import__("typing").Optional})
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(SOURCE), "exec"), namespace)
    return namespace


class Contracts:
    def __init__(self, doc):
        self.doc = copy.deepcopy(doc)

    async def find_one(self, query, projection=None):
        if query.get("sign_token") != self.doc.get("sign_token"):
            return None
        result = copy.deepcopy(self.doc)
        if projection:
            for key, value in projection.items():
                if value == 0:
                    result.pop(key, None)
        return result

    async def find_one_and_update(self, query, update, projection=None, **kwargs):
        if "delivery.status" in query:
            if self.doc.get("delivery", {}).get("status") != query["delivery.status"]:
                return None
            self.doc["delivery"]["status"] = "sending"
            self.doc["delivery"]["started_at"] = update["$set"]["delivery.started_at"]
        else:
            if self.doc.get("signed_at") or (
                query.get("status") == {"$ne": "ended"} and self.doc.get("status") == "ended"
            ):
                return None
            self.doc.update(copy.deepcopy(update["$set"]))
        result = copy.deepcopy(self.doc)
        for key, value in (projection or {}).items():
            if value == 0:
                result.pop(key, None)
        return result

    async def update_one(self, query, update):
        if self.doc.get("delivery", {}).get("status") == query.get("delivery.status"):
            self.doc.update(copy.deepcopy(update["$set"]))


def png_signature():
    image = Image.new("RGB", (80, 30), "white")
    ImageDraw.Draw(image).line((3, 10, 70, 20), fill="black", width=2)
    data = io.BytesIO()
    image.save(data, format="PNG")
    return data.getvalue()


def test_signing_saves_exact_signed_pdf_and_rejects_duplicate():
    contracts = Contracts({"id": "c1", "company_id": "co", "tenant_id": "t1",
                           "apartment_id": "a1", "sign_token": "secret", "signed_at": None,
                           "payment_day": 10})
    tenant = {"id": "t1", "email": "tenant@example.test", "phone": ""}
    captured = []

    def render(contract, current_tenant, apartment, **evidence):
        captured.append((contract, current_tenant, evidence))
        return b"%PDF-signed"

    ns = load_functions({"_contract_pdf_bytes", "contract_do_sign"}, {
        "db": SimpleNamespace(
            contracts=contracts,
            tenants=SimpleNamespace(find_one=AsyncMock(return_value=tenant)),
            apartments=SimpleNamespace(find_one=AsyncMock(return_value={"id": "a1"})),
        ),
        "_load_tenant_evidence_bundle": AsyncMock(return_value={"signature_bytes": b"profile-signature"}),
        "_company_brand_info": AsyncMock(return_value={}),
        "contract_pdf": render, "iso": lambda _: "2026-01-01T10:00:00Z",
        "now_utc": lambda: datetime.now(timezone.utc), "_process_contract_delivery": AsyncMock(),
        "_enrich_contract": AsyncMock(side_effect=lambda doc: doc),
    })
    signature = png_signature()
    body = SimpleNamespace(accept=True, signed_by="Test huurder", signed_via="link",
                           signature_png="data:image/png;base64," + base64.b64encode(signature).decode())
    request = SimpleNamespace(client=SimpleNamespace(host="127.0.0.1"))

    async def run():
        result = await ns["contract_do_sign"]("secret", body, request)
        await asyncio.sleep(0)
        assert "signed_pdf_b64" not in result and "delivery_contact" not in result
        assert contracts.doc["delivery"]["status"] == "pending"
        assert await ns["_contract_pdf_bytes"](contracts.doc) == b"%PDF-signed"
        with pytest.raises(HTTPException):
            await ns["contract_do_sign"]("secret", body, request)

    asyncio.run(run())
    assert len(captured) == 1
    assert captured[0][2]["signature_bytes"] == signature
    assert captured[0][0]["signed_by"] == "Test huurder"
    assert ns["_process_contract_delivery"].await_count == 1


def test_invalid_signature_never_signs():
    contracts = Contracts({"id": "c1", "sign_token": "secret", "signed_at": None})
    ns = load_functions({"contract_do_sign"}, {"db": SimpleNamespace(contracts=contracts)})
    body = SimpleNamespace(accept=True, signed_by="Test", signature_png="data:image/png;base64,AAAA")
    with pytest.raises(HTTPException) as error:
        asyncio.run(ns["contract_do_sign"]("secret", body, SimpleNamespace(client=None)))
    assert error.value.status_code == 400
    assert contracts.doc["signed_at"] is None


def test_ended_unsigned_contract_cannot_be_opened_or_signed():
    contracts = Contracts({"id": "c1", "sign_token": "secret", "signed_at": None, "status": "ended"})
    ns = load_functions({"contract_sign_info", "contract_sign_pdf", "contract_do_sign"},
                        {"db": SimpleNamespace(contracts=contracts)})
    body = SimpleNamespace(accept=True, signed_by="Test")
    for call in (ns["contract_sign_info"]("secret"), ns["contract_sign_pdf"]("secret"),
                 ns["contract_do_sign"]("secret", body, SimpleNamespace(client=None))):
        with pytest.raises(HTTPException) as error:
            asyncio.run(call)
        assert error.value.status_code == 410
    assert contracts.doc["status"] == "ended"


def test_contract_ending_during_signing_is_not_reactivated():
    contracts = Contracts({"id": "c1", "company_id": "co", "tenant_id": "t1",
                           "apartment_id": "a1", "sign_token": "secret", "signed_at": None,
                           "payment_day": 10, "status": "draft"})

    async def render(*args):
        contracts.doc["status"] = "ended"
        return b"%PDF"

    ns = load_functions({"contract_do_sign"}, {
        "db": SimpleNamespace(
            contracts=contracts,
            tenants=SimpleNamespace(find_one=AsyncMock(return_value={"id": "t1"})),
            apartments=SimpleNamespace(find_one=AsyncMock(return_value={"id": "a1"})),
        ),
        "_contract_pdf_bytes": render, "iso": lambda _: "2026-01-01T10:00:00Z",
        "now_utc": lambda: datetime.now(timezone.utc),
    })
    body = SimpleNamespace(accept=True, signed_by="Test", signed_via="link",
                           signature_png="data:image/png;base64," + base64.b64encode(png_signature()).decode())
    with pytest.raises(HTTPException) as error:
        asyncio.run(ns["contract_do_sign"]("secret", body, SimpleNamespace(client=None)))
    assert error.value.status_code == 409
    assert contracts.doc["status"] == "ended"
    assert contracts.doc["signed_at"] is None


def delivery_environment(email, phone, smtp_enabled=True, email_error=None, sms_error=None):
    import email_service

    contract = {"id": "c1", "company_id": "co", "tenant_id": "t1", "contract_number": "HC1",
                "delivery": {"status": "pending"}, "delivery_contact": {"email": email, "phone": phone},
                "signed_pdf_b64": base64.b64encode(b"%PDF-signed").decode()}
    contracts = Contracts(contract)
    email_send = AsyncMock(side_effect=email_error)
    sms_send = AsyncMock(side_effect=sms_error)
    settings = AsyncMock(side_effect=lambda company, section: (
        {"enabled": smtp_enabled, "host": "smtp.example.test"} if section == "smtp" else {"enabled": True}
    ))
    ns = load_functions({"_contract_delivery_set", "_process_contract_delivery"}, {
        "db": SimpleNamespace(contracts=contracts), "get_company_section": settings,
        "_tenant_email_brand": AsyncMock(return_value={"brand_name": "Test"}),
        "_sms_document_message": AsyncMock(return_value="Contract https://example.test/api/r/secret"),
        "_send_company_sms": sms_send, "_logging": logging,
        "iso": lambda _: "2026-01-01T10:00:00Z", "now_utc": lambda: datetime.now(timezone.utc),
    })
    return ns, contracts, email_send, sms_send, email_service


def test_email_preferred_and_same_signed_pdf_sent(monkeypatch):
    ns, contracts, email_send, sms_send, email_service = delivery_environment("a@example.test", "+5971234567")
    monkeypatch.setattr(email_service, "send_email", email_send)

    async def run():
        await ns["_process_contract_delivery"]("c1")
        await ns["_process_contract_delivery"]("c1")
    asyncio.run(run())
    assert email_send.await_count == 1
    assert email_send.await_args.kwargs["attachments"][0][1] == b"%PDF-signed"
    assert sms_send.await_count == 0
    assert contracts.doc["delivery"]["status"] == "accepted"
    assert contracts.doc["delivery"]["channel"] == "email"


@pytest.mark.parametrize("case", ["no_email", "disabled", "refused"])
def test_sms_fallback_for_missing_or_definitely_failed_email(monkeypatch, case):
    import email_service
    error = None
    if case == "refused":
        error = email_service.EmailError("refused")
        error.__cause__ = smtplib.SMTPRecipientsRefused({"recipient": (550, b"refused")})
    ns, contracts, email_send, sms_send, _ = delivery_environment(
        "" if case == "no_email" else "a@example.test", "+5971234567",
        smtp_enabled=case != "disabled", email_error=error)
    monkeypatch.setattr(email_service, "send_email", email_send)
    asyncio.run(ns["_process_contract_delivery"]("c1"))
    assert sms_send.await_count == 1
    assert sms_send.await_args.kwargs["tenant_id"] == "t1"
    assert contracts.doc["delivery"]["status"] == "accepted"
    assert contracts.doc["delivery"]["channel"] == "sms"


def test_uncertain_email_does_not_send_duplicate_sms(monkeypatch):
    import email_service
    error = email_service.EmailError("timeout")
    error.__cause__ = TimeoutError()
    ns, contracts, email_send, sms_send, _ = delivery_environment("a@example.test", "+5971234567", email_error=error)
    monkeypatch.setattr(email_service, "send_email", email_send)
    asyncio.run(ns["_process_contract_delivery"]("c1"))
    assert contracts.doc["delivery"]["status"] == "unconfirmed"
    assert sms_send.await_count == 0


def test_no_phone_after_email_failure_is_visible(monkeypatch):
    ns, contracts, email_send, sms_send, email_service = delivery_environment(
        "a@example.test", "", smtp_enabled=False)
    monkeypatch.setattr(email_service, "send_email", email_send)
    asyncio.run(ns["_process_contract_delivery"]("c1"))
    assert contracts.doc["delivery"]["status"] == "failed"
    assert sms_send.await_count == 0


@pytest.mark.parametrize("uncertain", [False, True])
def test_sms_failure_reports_whether_delivery_is_uncertain(monkeypatch, uncertain):
    import email_service
    from messente_service import MessenteError

    ns, contracts, email_send, _, _ = delivery_environment(
        "", "+5971234567", sms_error=MessenteError("failed", delivery_uncertain=uncertain))
    monkeypatch.setattr(email_service, "send_email", email_send)
    asyncio.run(ns["_process_contract_delivery"]("c1"))
    assert contracts.doc["delivery"]["status"] == ("unconfirmed" if uncertain else "failed")


def test_sms_link_is_hashed_expiring_and_serves_the_signed_snapshot():
    from fastapi.responses import StreamingResponse

    links = []
    now = datetime.now(timezone.utc)

    async def insert_link(doc):
        links.append(doc)

    async def find_link(query):
        return next((link for link in links if link["_id"] == query["_id"]
                     and link["expires_at"] > query["expires_at"]["$gt"]), None)

    async def find_contract(query, projection):
        if query["id"] == "c1" and query["company_id"] == "co":
            return {"signed_pdf_b64": base64.b64encode(b"%PDF-signed").decode()}
        return None

    ns = load_functions({"_sms_document_message", "sms_receipt_image"}, {
        "db": SimpleNamespace(
            sms_receipt_links=SimpleNamespace(insert_one=insert_link, find_one=find_link),
            contracts=SimpleNamespace(find_one=find_contract),
        ),
        "_public_url": lambda path: "https://example.test" + path,
        "_pdf_response": lambda data, filename: StreamingResponse(io.BytesIO(data), media_type="application/pdf"),
        "secrets": secrets, "hashlib": hashlib, "re": re, "timedelta": timedelta, "now_utc": lambda: now,
    })

    async def run():
        message = await ns["_sms_document_message"]("co", "contract", "c1", "Contract:", max_segments=2)
        token = message.rsplit("/", 1)[1]
        assert links[0]["_id"] == hashlib.sha256(token.encode()).hexdigest()
        assert token not in str(links[0])
        assert links[0]["expires_at"] == now + timedelta(days=30)
        response = await ns["sms_receipt_image"](token)
        assert response.media_type == "application/pdf"
        assert response.headers["cache-control"] == "private, no-store"
        assert b"".join([chunk async for chunk in response.body_iterator]) == b"%PDF-signed"
        links[0]["expires_at"] = now
        with pytest.raises(HTTPException) as error:
            await ns["sms_receipt_image"](token)
        assert error.value.status_code == 404

    asyncio.run(run())


def test_actual_pdf_embeds_contract_signature_not_profile_signature():
    import pymupdf
    from pdf_gen import contract_pdf

    signature = png_signature()
    tenant = {"id": "t1", "name": "Test huurder"}
    apartment = {"id": "a1", "number": "1", "rent_amount": 500, "currency": "SRD"}
    contract = {"id": "c1", "company_id": "co", "tenant_id": "t1", "apartment_id": "a1",
                "start_date": "2026-01-01", "contract_number": "HC1", "signed_at": "2026-01-01T10:00:00Z",
                "signed_by": "Test huurder", "signature_png": "data:image/png;base64," + base64.b64encode(signature).decode()}
    ns = load_functions({"_contract_pdf_bytes"}, {
        "_load_tenant_evidence_bundle": AsyncMock(return_value={"signature_bytes": b"not the contract signature"}),
        "_company_brand_info": AsyncMock(return_value={}), "contract_pdf": contract_pdf,
    })
    pdf = asyncio.run(ns["_contract_pdf_bytes"](contract, tenant, apartment))
    with pymupdf.open(stream=pdf, filetype="pdf") as document:
        images = [image for page in document for image in page.get_images()]
        assert images
        image_bytes = document.extract_image(images[0][0])["image"]
        with Image.open(io.BytesIO(image_bytes)) as embedded, Image.open(io.BytesIO(signature)) as original:
            assert embedded.convert("RGB").tobytes() == original.convert("RGB").tobytes()
