import ast
import asyncio
import copy
import re
import secrets
from pathlib import Path
from types import SimpleNamespace
from typing import List, Optional
from unittest.mock import AsyncMock

import pymupdf
import pytest
from fastapi import HTTPException
from pydantic import BaseModel, Field
from pymongo.errors import DuplicateKeyError

from pdf_gen import contract_pdf, default_contract_articles


def template_functions(collection):
    source = Path(__file__).resolve().parents[1] / "server.py"
    names = {
        "ContractTemplateArticle", "ContractTemplateUpdate",
        "_company_contract_template", "get_contract_template", "update_contract_template",
    }
    nodes = [node for node in ast.parse(source.read_text(encoding="utf-8")).body
             if isinstance(node, (ast.ClassDef, ast.AsyncFunctionDef)) and node.name in names]
    for node in nodes:
        node.decorator_list = []
        if isinstance(node, ast.AsyncFunctionDef):
            node.args.defaults = []
    namespace = {
        "BaseModel": BaseModel, "Field": Field, "List": List, "Optional": Optional,
        "db": SimpleNamespace(contract_templates=collection),
        "default_contract_articles": default_contract_articles,
        "company_id_of": lambda user: user.get("active_company_id"),
        "HTTPException": HTTPException, "DuplicateKeyError": DuplicateKeyError,
        "new_id": lambda: "version-1", "re": re,
    }
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(source), "exec"), namespace)
    return namespace


class Templates:
    def __init__(self):
        self.docs = {}

    async def find_one(self, query, projection=None):
        return self.docs.get(query["company_id"])

    async def insert_one(self, doc):
        if doc["company_id"] in self.docs:
            raise DuplicateKeyError("duplicate")
        self.docs[doc["company_id"]] = dict(doc)

    async def update_one(self, query, update):
        doc = self.docs.get(query["company_id"])
        matched = bool(doc and doc["version"] == query["version"])
        if matched:
            doc.update(update["$set"])
        return SimpleNamespace(matched_count=int(matched))


def test_existing_articles_and_company_template_are_isolated():
    ns = template_functions(Templates())
    one = {"active_company_id": "company-1"}
    two = {"active_company_id": "company-2"}
    default = asyncio.run(ns["get_contract_template"](one))
    assert len(default["articles"]) == 10
    article = {"title": "Eigen artikel", "paragraphs": ["Huur voor {{appartement}}"]}
    body = ns["ContractTemplateUpdate"](version="standaard", articles=[article])
    asyncio.run(ns["update_contract_template"](body, one))
    assert asyncio.run(ns["get_contract_template"](one))["articles"] == [article]
    assert asyncio.run(ns["get_contract_template"](two)) == default
    with pytest.raises(HTTPException) as error:
        asyncio.run(ns["update_contract_template"](body, one))
    assert error.value.status_code == 409


def test_rejects_empty_and_unknown_template_fields():
    ns = template_functions(Templates())
    user = {"active_company_id": "company-1"}
    for text in ("  ", "{{onbekend}}"):
        body = ns["ContractTemplateUpdate"](version="standaard", articles=[{"title": "Artikel", "paragraphs": [text]}])
        with pytest.raises(HTTPException) as error:
            asyncio.run(ns["update_contract_template"](body, user))
        assert error.value.status_code == 422


def test_deposit_placeholder_can_be_saved():
    ns = template_functions(Templates())
    body = ns["ContractTemplateUpdate"](version="standaard", articles=[
        {"title": "Waarborgsom", "paragraphs": ["De borg bedraagt {{waarborgsom}}."]},
    ])
    saved = asyncio.run(ns["update_contract_template"](body, {"active_company_id": "company-1"}))
    assert saved["articles"][0]["paragraphs"] == ["De borg bedraagt {{waarborgsom}}."]


def test_full_text_template_is_saved_exactly_and_checks_version_and_fields():
    ns = template_functions(Templates())
    user = {"active_company_id": "company-1"}
    content = "Artikel 1 – Woning\n\nAdres: {{adres}}\nTweede regel.\n\nArtikel 6 – Borg\n\n{{waarborgsom}}"
    body = ns["ContractTemplateUpdate"](version="standaard", content=content)
    saved = asyncio.run(ns["update_contract_template"](body, user))
    assert saved["content"] == content
    assert asyncio.run(ns["get_contract_template"](user)) == saved
    with pytest.raises(HTTPException) as error:
        asyncio.run(ns["update_contract_template"](body, user))
    assert error.value.status_code == 409
    for bad in ("  ", "{{onbekend}}"):
        with pytest.raises(HTTPException) as error:
            asyncio.run(ns["update_contract_template"](
                ns["ContractTemplateUpdate"](version=saved["version"], content=bad), user))
        assert error.value.status_code == 422


def test_full_text_contract_renders_every_line_and_uses_placeholders():
    content = "Artikel 1 – Woning\n\nAdres: {{adres}}\nTweede regel.\n\nArtikel 6 – Borg\n\nBorg: {{waarborgsom}}"
    contract = {"id": "c1", "start_date": "2026-01-01", "deposit_amount": 17000, "template_content": content}
    tenant = {"id": "t1", "name": "Huurder"}
    apartment = {"id": "a1", "number": "1", "address": "Straat & Laan", "rent_amount": 100, "currency": "SRD"}
    with pymupdf.open(stream=contract_pdf(contract, tenant, apartment), filetype="pdf") as pdf:
        output = " ".join(page.get_text() for page in pdf)
    assert "Straat & Laan" in output
    assert "Tweede regel." in output
    assert "SRD 17,000.00" in output.split("Artikel 6", 1)[1]
    assert output.count("17,000.00") == 1


def test_auto_created_contract_snapshots_full_text_template(monkeypatch):
    import mongo_transactions

    monkeypatch.setattr(mongo_transactions, "transactions_available", AsyncMock(return_value=False))
    source = Path(__file__).resolve().parents[1] / "server.py"
    node = next(n for n in ast.parse(source.read_text(encoding="utf-8")).body
                if isinstance(n, ast.AsyncFunctionDef) and n.name == "_link_tenant_apartment")
    saved = []
    namespace = {
        "db": SimpleNamespace(
            tenants=SimpleNamespace(find_one=AsyncMock(return_value={"apartment_id": "a1"})),
            apartments=SimpleNamespace(update_one=AsyncMock(), find_one=AsyncMock(return_value={"rent_amount": 100})),
            contracts=SimpleNamespace(find_one=AsyncMock(return_value=None), insert_one=AsyncMock(side_effect=lambda doc: saved.append(doc))),
            companies=SimpleNamespace(find_one=AsyncMock(return_value={"name": "Bedrijf"})),
            company_settings=SimpleNamespace(find_one=AsyncMock(return_value={})),
        ),
        "_company_contract_template": AsyncMock(return_value={"version": "v1", "content": "Artikel 1\n\nEigen tekst."}),
        "_contract_payment_day": lambda _: 10, "_next_seq": AsyncMock(return_value=1),
        "now_utc": lambda: SimpleNamespace(year=2026), "iso": lambda _: "2026-01-01",
        "new_id": lambda: "contract-1", "secrets": secrets, "HTTPException": HTTPException,
    }
    exec(compile(ast.Module(body=[node], type_ignores=[]), str(source), "exec"), namespace)
    asyncio.run(namespace["_link_tenant_apartment"]("co", "t1", "a1"))
    assert saved[0]["template_version"] == "v1"
    assert saved[0]["template_content"] == "Artikel 1\n\nEigen tekst."


def test_contract_preview_uses_full_text_template():
    source = Path(__file__).resolve().parents[1] / "server.py"
    node = next(n for n in ast.parse(source.read_text(encoding="utf-8")).body
                if isinstance(n, ast.AsyncFunctionDef) and n.name == "contract_pdf_preview")
    node.decorator_list = []
    node.args.defaults = []
    rendered = []
    namespace = {
        "ContractPreviewIn": object, "HTTPException": HTTPException, "asyncio": asyncio,
        "company_id_of": lambda user: user["active_company_id"],
        "scope": lambda user: {"company_id": user["active_company_id"]},
        "db": SimpleNamespace(
            tenants=SimpleNamespace(find_one=AsyncMock(return_value={"id": "t1"})),
            apartments=SimpleNamespace(find_one=AsyncMock(return_value={"id": "a1"})),
        ),
        "_company_contract_template": AsyncMock(return_value={"version": "v1", "content": "Eigen tekst."}),
        "_company_brand_info": AsyncMock(return_value={}), "_load_tenant_id_photo_bytes": AsyncMock(),
        "_load_tenant_evidence_bundle": AsyncMock(return_value={}), "now_utc": lambda: None,
        "iso": lambda _: "2026-01-01", "_pdf_response": lambda pdf, _: pdf,
        "contract_pdf": lambda c, *args, **kwargs: rendered.append(c) or b"pdf",
    }
    exec(compile(ast.Module(body=[node], type_ignores=[]), str(source), "exec"), namespace)
    body = SimpleNamespace(tenant_id="t1", apartment_id="a1", start_date="2026-01-01", end_date="",
                           payment_day=1, deposit_amount=100, landlord="", terms="")
    assert asyncio.run(namespace["contract_pdf_preview"](body, {"active_company_id": "co"})) == b"pdf"
    assert rendered[0]["template_content"] == "Eigen tekst."


def test_custom_articles_render_dynamic_values_and_leave_standard_pdf_unchanged():
    tenant = {"id": "t1", "name": "Huurder"}
    apartment = {"id": "a1", "number": "Huis 7", "address": "Straat & Laan", "rent_amount": 1250, "currency": "SRD"}
    contract = {"id": "c1", "start_date": "2026-01-01", "contract_number": "HC-1"}
    original = contract_pdf(contract, tenant, apartment)
    custom = contract_pdf({**contract, "template_articles": [
        {"title": "Eigen bepaling", "paragraphs": ["Woning: {{appartement}}. Adres: {{adres}}."]},
    ]}, tenant, apartment)
    def text(data):
        with pymupdf.open(stream=data, filetype="pdf") as doc:
            return " ".join(page.get_text() for page in doc)
    assert "Artikel 10" in text(original)
    assert "Eigen bepaling" in text(custom)
    assert "Huis 7" in text(custom)
    assert "Straat & Laan" in text(custom)
    assert "Artikel 10" not in text(custom)


@pytest.mark.parametrize("text_template", [False, True])
def test_new_contract_saves_its_company_template_as_a_snapshot(text_template):
    source = Path(__file__).resolve().parents[1] / "server.py"
    node = next(node for node in ast.parse(source.read_text(encoding="utf-8")).body
                if isinstance(node, ast.AsyncFunctionDef) and node.name == "create_contract")
    node.decorator_list = []
    node.args.defaults = []
    saved = []

    async def insert(doc):
        saved.append(copy.deepcopy(doc))

    template = ({"version": "v1", "content": "Eigen artikel\n\nEerste tekst"} if text_template else
                {"version": "v1", "articles": [{"title": "Eigen artikel", "paragraphs": ["Eerste tekst"]}]})
    namespace = {
        "ContractIn": object, "HTTPException": HTTPException,
        "company_id_of": lambda user: user["active_company_id"],
        "scope": lambda user: {"company_id": user["active_company_id"]},
        "db": SimpleNamespace(
            tenants=SimpleNamespace(find_one=AsyncMock(return_value={"id": "t1"})),
            apartments=SimpleNamespace(find_one=AsyncMock(return_value={"id": "a1"})),
            contracts=SimpleNamespace(insert_one=insert),
        ),
        "_company_contract_template": AsyncMock(return_value=template),
        "_enrich_contract": AsyncMock(side_effect=lambda doc: doc),
        "_next_seq": AsyncMock(return_value=1),
        "now_utc": lambda: SimpleNamespace(year=2026),
        "iso": lambda _: "2026-01-01",
        "new_id": lambda: "contract-1", "secrets": secrets,
    }
    exec(compile(ast.Module(body=[node], type_ignores=[]), str(source), "exec"), namespace)
    body = SimpleNamespace(tenant_id="t1", apartment_id="a1", start_date="2026-01-01", end_date="",
                           payment_day=1, deposit_amount=0, landlord="", terms="")
    asyncio.run(namespace["create_contract"](body, {"active_company_id": "company-1"}))
    assert saved[0]["template_version"] == "v1"
    if text_template:
        template["content"] = "Latere wijziging"
        assert saved[0]["template_content"] == "Eigen artikel\n\nEerste tekst"
    else:
        template["articles"][0]["paragraphs"][0] = "Latere wijziging"
        assert saved[0]["template_articles"][0]["paragraphs"] == ["Eerste tekst"]
