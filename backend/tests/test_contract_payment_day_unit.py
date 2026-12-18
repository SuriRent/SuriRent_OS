import ast
import asyncio
import base64
import copy
import io
import secrets
from pathlib import Path
from types import SimpleNamespace
from typing import Optional
from unittest.mock import AsyncMock

import pymupdf
import pytest
from fastapi import HTTPException
from PIL import Image
from pydantic import BaseModel, Field

from pdf_gen import contract_pdf


class Contracts:
    def __init__(self):
        self.doc = {"id": "c1", "company_id": "company-1", "status": "draft",
                    "signed_at": None, "payment_day": 1, "sign_token": "old"}

    async def find_one_and_update(self, query, update, **kwargs):
        if "$or" in query:
            if self.doc.get("sign_token") != query["sign_token"] or self.doc.get("signed_at") is not None:
                return None
            self.doc.update(update["$set"])
            return copy.deepcopy(self.doc)
        if any(self.doc.get(key) != value for key, value in query.items()):
            return None
        self.doc.update(update["$set"])
        return copy.deepcopy(self.doc)

    async def find_one(self, query, projection=None):
        return copy.deepcopy(self.doc) if self.doc.get("sign_token") == query.get("sign_token") else None


def load_functions(collection):
    source = Path(__file__).resolve().parents[1] / "server.py"
    names = {"ContractPaymentDayUpdate", "update_contract_payment_day", "_contract_payment_day",
             "ContractDraftTermsUpdate", "update_contract_draft_terms"}
    nodes = [node for node in ast.parse(source.read_text(encoding="utf-8")).body
             if isinstance(node, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in names]
    for node in nodes:
        node.decorator_list = []
        if isinstance(node, ast.AsyncFunctionDef):
            node.args.defaults = []
    ns = {"Optional": Optional, "BaseModel": BaseModel, "Field": Field, "HTTPException": HTTPException,
          "db": SimpleNamespace(contracts=collection), "company_id_of": lambda user: user.get("company_id"),
          "_enrich_contract": AsyncMock(side_effect=lambda doc: doc), "secrets": secrets}
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(source), "exec"), ns)
    return ns


def test_update_rotates_link_and_rejects_stale_or_other_company():
    contracts = Contracts()
    ns = load_functions(contracts)
    body = ns["ContractPaymentDayUpdate"](payment_day=10, expected_payment_day=1)
    update = ns["update_contract_payment_day"]
    with pytest.raises(HTTPException) as exc:
        asyncio.run(update("c1", body, {"company_id": "other"}))
    assert exc.value.status_code == 409
    result = asyncio.run(update("c1", body, {"company_id": "company-1"}))
    assert result["payment_day"] == 10
    assert result["sign_token"] != "old"
    with pytest.raises(HTTPException) as exc:
        asyncio.run(update("c1", body, {"company_id": "company-1"}))
    assert exc.value.status_code == 409


@pytest.mark.parametrize("changes", [{"status": "active"}, {"signed_at": "2026-01-01"}])
def test_update_does_not_change_signed_or_active_contract(changes):
    contracts = Contracts()
    contracts.doc.update(changes)
    original = copy.deepcopy(contracts.doc)
    ns = load_functions(contracts)
    body = ns["ContractPaymentDayUpdate"](payment_day=10, expected_payment_day=1)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(ns["update_contract_payment_day"]("c1", body, {"company_id": "company-1"}))
    assert exc.value.status_code == 409
    assert contracts.doc == original


def test_only_valid_fixed_invoice_day_is_suggested():
    fn = load_functions(Contracts())["_contract_payment_day"]
    assert fn({"mode": "due_next_month", "due_day": 10}) == 10
    for settings in (None, {}, {"mode": "fixed_day"}, {"mode": "due_next_month"},
                     {"mode": "due_next_month", "due_day": 32}):
        assert fn(settings) is None


@pytest.mark.parametrize("changes", [
    {"company_id": "other"}, {"status": "active"}, {"signed_at": "2026-01-01"},
    {"sign_token": "newer"},
])
def test_draft_terms_reject_other_company_signed_or_stale(changes):
    contracts = Contracts()
    contracts.doc.update(deposit_amount=2500, **changes)
    original = copy.deepcopy(contracts.doc)
    ns = load_functions(contracts)
    body = ns["ContractDraftTermsUpdate"](payment_day=10, deposit_amount=5000, expected_sign_token="old")
    with pytest.raises(HTTPException) as exc:
        asyncio.run(ns["update_contract_draft_terms"]("c1", body, {"company_id": "company-1"}))
    assert exc.value.status_code == 409
    assert contracts.doc == original


def test_draft_terms_update_both_values_and_rotate_link():
    contracts = Contracts()
    contracts.doc["deposit_amount"] = 2500
    ns = load_functions(contracts)
    body = ns["ContractDraftTermsUpdate"](payment_day=10, deposit_amount=5000, expected_sign_token="old")
    result = asyncio.run(ns["update_contract_draft_terms"]("c1", body, {"company_id": "company-1"}))
    assert result["payment_day"] == 10
    assert result["deposit_amount"] == 5000
    assert result["sign_token"] != "old"
    with pytest.raises(HTTPException):
        asyncio.run(ns["update_contract_draft_terms"]("c1", body, {"company_id": "company-1"}))


@pytest.mark.parametrize("amount", [-1, float("inf"), float("nan")])
def test_draft_terms_reject_invalid_deposit(amount):
    from pydantic import ValidationError
    ns = load_functions(Contracts())
    with pytest.raises(ValidationError):
        ns["ContractDraftTermsUpdate"](payment_day=10, deposit_amount=amount, expected_sign_token="old")


@pytest.mark.parametrize("change_deposit", [False, True])
def test_in_flight_signature_cannot_commit_after_draft_change(change_deposit):
    contracts = Contracts()
    contracts.doc.update(tenant_id="t1", apartment_id="a1")
    ns = load_functions(contracts)
    source = Path(__file__).resolve().parents[1] / "server.py"
    node = next(node for node in ast.parse(source.read_text(encoding="utf-8")).body
                if isinstance(node, ast.AsyncFunctionDef) and node.name == "contract_do_sign")
    node.decorator_list = []
    ns.update({
        "SignIn": object, "Request": object, "base64": base64, "io": io, "asyncio": asyncio,
        "now_utc": lambda: None, "iso": lambda _: "2026-01-02",
    })
    ns["db"].tenants = SimpleNamespace(find_one=AsyncMock(return_value={"id": "t1"}))
    ns["db"].apartments = SimpleNamespace(find_one=AsyncMock(return_value={"id": "a1"}))

    async def create_pdf(*args):
        if change_deposit:
            body = ns["ContractDraftTermsUpdate"](payment_day=10, deposit_amount=5000, expected_sign_token="old")
            await ns["update_contract_draft_terms"]("c1", body, {"company_id": "company-1"})
        else:
            body = ns["ContractPaymentDayUpdate"](payment_day=10, expected_payment_day=1)
            await ns["update_contract_payment_day"]("c1", body, {"company_id": "company-1"})
        return b"pdf"

    ns["_contract_pdf_bytes"] = create_pdf
    exec(compile(ast.Module(body=[node], type_ignores=[]), str(source), "exec"), ns)
    image = io.BytesIO()
    Image.new("RGB", (2, 2)).save(image, format="PNG")
    signature = "data:image/png;base64," + base64.b64encode(image.getvalue()).decode()
    body = SimpleNamespace(accept=True, signature_png=signature, signed_by="Test", signed_via="link")
    with pytest.raises(HTTPException) as exc:
        asyncio.run(ns["contract_do_sign"]("old", body, SimpleNamespace(client=None)))
    assert exc.value.status_code == 409
    assert contracts.doc["payment_day"] == 10
    assert contracts.doc["signed_at"] is None


def test_pdf_uses_payment_day_and_preserves_legacy_signed_text():
    tenant = {"id": "t1", "name": "Huurder"}
    apt = {"id": "a1", "number": "1", "rent_amount": 100}
    contract = {"id": "c1", "start_date": "2026-01-01", "payment_day": 5}

    def text(doc):
        with pymupdf.open(stream=contract_pdf(doc, tenant, apt), filetype="pdf") as pdf:
            return " ".join(page.get_text() for page in pdf)

    assert "5e dag" in text(contract)
    assert "5e dag" in text({**contract, "signed_at": "2026-01-02", "_generating_signature": True})
    assert "10e dag" in text({**contract, "signed_at": "2026-01-02"})
    assert "Betaal op 5" in text({**contract, "template_articles": [
        {"title": "Eigen", "paragraphs": ["Betaal op {{betaaldag}}"]}]})


def test_pdf_shows_deposit_in_new_standard_and_custom_contracts_but_not_legacy_signed_documents():
    tenant = {"id": "t1", "name": "Huurder"}
    apartment = {"id": "a1", "number": "1", "rent_amount": 100, "currency": "SRD"}
    contract = {"id": "c1", "start_date": "2026-01-01", "payment_day": 5, "deposit_amount": 17000}

    def text(doc):
        with pymupdf.open(stream=contract_pdf(doc, tenant, apartment), filetype="pdf") as pdf:
            return " ".join(page.get_text() for page in pdf)

    for doc in (contract, {**contract, "template_articles": [{"title": "Eigen", "paragraphs": ["Voorwaarden"]}]},
                {**contract, "signed_at": "2026-01-02", "_generating_signature": True}):
        assert "17,000.00" in text(doc)
        assert "waarborgsom bedraagt" in text(doc)
    assert "17,000.00" not in text({**contract, "signed_at": "2026-01-02"})


def test_deposit_amount_appears_in_article_six_for_new_and_existing_standard_templates():
    from pdf_gen import default_contract_articles

    tenant = {"id": "t1", "name": "Huurder"}
    apartment = {"id": "a1", "number": "1", "rent_amount": 100, "currency": "USD"}
    contract = {"id": "c1", "start_date": "2026-01-01", "payment_day": 5, "deposit_amount": 17000}
    old_articles = default_contract_articles()
    old_articles[5]["paragraphs"] = old_articles[5]["paragraphs"][1:]

    def text(doc):
        with pymupdf.open(stream=contract_pdf(doc, tenant, apartment), filetype="pdf") as pdf:
            return " ".join(page.get_text() for page in pdf)

    for doc in (contract, {**contract, "template_articles": default_contract_articles()},
                {**contract, "template_articles": old_articles},
                {**contract, "signed_at": "2026-01-02", "_generating_signature": True}):
        output = text(doc)
        article_six = output.split("Artikel 6", 1)[1].split("Artikel 7", 1)[0]
        assert "USD 17,000.00" in article_six
        assert output.count("17,000.00") == 1

    zero = text({**contract, "deposit_amount": 0})
    assert "USD 0.00" in zero.split("Artikel 6", 1)[1].split("Artikel 7", 1)[0]
    legacy = text({**contract, "signed_at": "2026-01-02", "template_articles": old_articles})
    assert "17,000.00" not in legacy


def test_custom_template_can_place_deposit_with_placeholder():
    tenant = {"id": "t1", "name": "Huurder"}
    apartment = {"id": "a1", "number": "1", "rent_amount": 100, "currency": "SRD"}
    contract = {"id": "c1", "start_date": "2026-01-01", "deposit_amount": 5000,
                "template_articles": [{"title": "Eigen afspraak", "paragraphs": ["Borg: {{waarborgsom}}"]}]}
    with pymupdf.open(stream=contract_pdf(contract, tenant, apartment), filetype="pdf") as pdf:
        output = " ".join(page.get_text() for page in pdf)
    assert "Borg: SRD 5,000.00" in output
    assert output.count("5,000.00") == 1
