import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from sms_templates import COMPANY, PLATFORM, render, validate_templates
from settings_service import merge_section


@pytest.mark.parametrize("catalog", [COMPANY, PLATFORM])
def test_catalog_defaults_are_valid(catalog):
    validate_templates({key: value["default"] for key, value in catalog.items()}, catalog)


@pytest.mark.parametrize("value", [
    "Geen code", "Code {andere}", "Code {code.__class__}", "Code {code!r}",
    "Code {code:>5}", "Code {code", "", 12,
])
def test_invalid_or_missing_code_is_rejected(value):
    with pytest.raises(ValueError):
        validate_templates({"password_reset": value}, COMPANY)


def test_checkout_link_and_extra_are_required():
    with pytest.raises(ValueError):
        validate_templates({"checkout": "Betaal {bedrag}: {link}"}, COMPANY)
    with pytest.raises(ValueError):
        validate_templates({"checkout": "{extra} Betaal {bedrag}"}, COMPANY)


def test_saved_templates_are_scoped_and_unset_defaults_preserve_existing_messages():
    company = merge_section("messente", {}, {"sms_templates": {"password_reset": "Bedrijf: {code}"}})
    platform = merge_section("messente", {}, {"sms_templates": {"password_reset": "Platform: {code}"}})
    assert render(company, "password_reset", "old", {"code": "123"}) == "Bedrijf: 123"
    assert render(platform, "password_reset", "old", {"code": "123"}, platform=True) == "Platform: 123"
    assert render(company, "receipt", "ongewijzigd") == "ongewijzigd"
    assert merge_section("messente", company, {})["sms_templates"] == company["sms_templates"]


def test_password_reset_selects_the_active_sms_account(monkeypatch):
    import server
    send = AsyncMock()
    platform = {"enabled": True, "sms_templates": {"password_reset": "Platform: {code}"}}
    company = {"enabled": True, "sms_templates": {"password_reset": "Bedrijf: {code}"}}
    get_company = AsyncMock(return_value=company)
    monkeypatch.setattr(server, "get_company_section", get_company)
    monkeypatch.setattr(server, "_send_company_sms", send)
    monkeypatch.setattr(server, "_reveal_section", lambda section, data: data)
    monkeypatch.setattr(server, "db", SimpleNamespace(
        saas_settings=SimpleNamespace(find_one=AsyncMock(return_value={"messente": platform}))))
    asyncio.run(server._send_password_reset_sms("+5971234567", "", "123456", "company-a"))
    assert send.await_args.args[3] == "Bedrijf: 123456"
    get_company.return_value = {"enabled": False}
    asyncio.run(server._send_password_reset_sms("+5971234567", "", "123456", "company-a"))
    assert send.await_args.args[3] == "Platform: 123456"


def test_company_and_platform_templates_reject_other_scope_and_invalid_fields():
    import server
    from settings_service import empty_section
    with pytest.raises(HTTPException) as error:
        server._validate_messente_settings({
            **empty_section("messente"), "sms_templates": {"website_contact": "Test"},
        })
    assert error.value.status_code == 422
    with pytest.raises(HTTPException):
        server._validate_messente_settings({
            **empty_section("messente"), "sms_templates": {"password_reset": "Geen code"},
        }, platform=True)


def test_only_company_admin_can_modify_templates(monkeypatch):
    import server
    monkeypatch.setattr(server, "_get_company_settings_doc", AsyncMock(return_value={"messente": {}}))
    with pytest.raises(HTTPException) as error:
        asyncio.run(server.update_settings_section(
            "messente", {"sms_templates": {"password_reset": "Code: {code}"}},
            user={"active_company_id": "company-a", "staff": True, "role": "admin"},
        ))
    assert error.value.status_code == 403
