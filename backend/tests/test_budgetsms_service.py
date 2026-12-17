import asyncio
from urllib.error import URLError
from urllib.parse import parse_qs, urlsplit

import pytest

import budgetsms_service
from messente_service import MessenteError
from settings_service import MASK, decrypt, mask_section, merge_section


CFG = {"enabled": True, "budgetsms_username": "user", "budgetsms_userid": "123",
       "budgetsms_handle": "secret", "budgetsms_sender": "SuriRent"}


@pytest.mark.parametrize("simulate,path", [(False, "/sendsms/"), (True, "/testsms/")])
def test_sends_encoded_request_and_returns_message_id(monkeypatch, simulate, path):
    urls = []
    monkeypatch.setattr(budgetsms_service, "_request", lambda url: urls.append(url) or "OK 12345678")
    result = asyncio.run(budgetsms_service.send_sms(CFG, "+597 123-4567", "Hé & hallo", simulate=simulate))
    parsed = urlsplit(urls[0])
    assert (parsed.scheme, parsed.hostname, parsed.path) == ("https", "api.budgetsms.net", path)
    assert parse_qs(parsed.query) == {"username": ["user"], "userid": ["123"], "handle": ["secret"],
                                     "from": ["SuriRent"], "to": ["5971234567"], "msg": ["Hé & hallo"]}
    assert result == {"message_id": "12345678"}


def test_accepts_documented_extra_numeric_response_fields(monkeypatch):
    monkeypatch.setattr(budgetsms_service, "_request", lambda url: "OK 1234567 0.055 1 20416")
    assert asyncio.run(budgetsms_service.send_sms(CFG, "+5971234567", "Test"))["message_id"] == "1234567"


def test_redirect_does_not_forward_sensitive_request():
    assert budgetsms_service._NoRedirect().redirect_request(None, None, 302, "", {}, "https://other.invalid") is None


@pytest.mark.parametrize("reply,uncertain", [
    ("ERR 1001", False), ("ERR 3001", False), ("OK", True),
    ("OK garbage", True), ("ERR secret", True), ("", True),
])
def test_error_and_unconfirmed_responses_are_distinct(monkeypatch, reply, uncertain):
    monkeypatch.setattr(budgetsms_service, "_request", lambda url: reply)
    with pytest.raises(MessenteError) as error:
        asyncio.run(budgetsms_service.send_sms(CFG, "+5971234567", "Test"))
    assert error.value.delivery_uncertain is uncertain
    assert "secret" not in str(error.value)


def test_network_errors_do_not_expose_request_url(monkeypatch):
    class Opener:
        def open(self, url, timeout):
            raise URLError(url)

    monkeypatch.setattr(budgetsms_service, "build_opener", lambda *args: Opener())
    with pytest.raises(MessenteError) as error:
        asyncio.run(budgetsms_service.send_sms(CFG, "+5971234567", "Test"))
    assert error.value.delivery_uncertain is True
    assert "secret" not in str(error.value)
    assert error.value.__suppress_context__


@pytest.mark.parametrize("field,value", [
    ("budgetsms_userid", "abc"), ("budgetsms_sender", "A bad sender!"),
    ("budgetsms_sender", "abcdefghijkl"), ("budgetsms_handle", ""),
])
def test_invalid_configuration_is_rejected_before_request(monkeypatch, field, value):
    monkeypatch.setattr(budgetsms_service, "_request", lambda url: pytest.fail("unexpected request"))
    with pytest.raises(MessenteError) as error:
        asyncio.run(budgetsms_service.send_sms({**CFG, field: value}, "+5971234567", "Test"))
    assert error.value.delivery_uncertain is False


def test_credentials_are_encrypted_masked_and_preserved():
    stored = merge_section("messente", {}, CFG)
    masked = mask_section("messente", stored)
    assert masked["budgetsms_username"] == masked["budgetsms_handle"] == MASK
    assert stored["budgetsms_username"] != "user"
    assert stored["budgetsms_handle"] != "secret"
    saved = merge_section("messente", stored, masked)
    assert decrypt(saved["budgetsms_username"]) == "user"
    assert decrypt(saved["budgetsms_handle"]) == "secret"
