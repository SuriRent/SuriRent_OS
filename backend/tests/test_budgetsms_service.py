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
                                     "from": ["SuriRent"], "to": ["5971234567"], "msg": ["Hé & hallo"], "price": ["1"]}
    assert result == {"message_id": "12345678"}


def test_accepts_documented_extra_numeric_response_fields(monkeypatch):
    monkeypatch.setattr(budgetsms_service, "_request", lambda url: "OK 1234567 0.055 1 20416")
    assert asyncio.run(budgetsms_service.send_sms(CFG, "+5971234567", "Test")) == {
        "message_id": "1234567", "cost_eur": "0.055", "segments": 1,
    }


def test_simulated_price_is_not_recorded_as_a_real_cost(monkeypatch):
    monkeypatch.setattr(budgetsms_service, "_request", lambda url: "OK 123 0.055 1")
    assert asyncio.run(budgetsms_service.send_sms(CFG, "+5971234567", "Test", simulate=True)) == {"message_id": "123"}


def test_sending_includes_unique_callback_reference(monkeypatch):
    urls = []
    monkeypatch.setattr(budgetsms_service, "_request", lambda url: urls.append(url) or "OK 123")
    asyncio.run(budgetsms_service.send_sms(CFG, "+5971234567", "Test", custom_id="a" * 32))
    assert parse_qs(urlsplit(urls[0]).query)["customid"] == ["a" * 32]


def test_invalid_callback_reference_does_not_send(monkeypatch):
    monkeypatch.setattr(budgetsms_service, "_request", lambda url: pytest.fail("unexpected request"))
    with pytest.raises(MessenteError):
        asyncio.run(budgetsms_service.send_sms(CFG, "+5971234567", "Test", custom_id="bad"))


@pytest.mark.parametrize("endpoint,reply,expected", [
    ("credit", "OK 100.05", "100.05"), ("status", "OK 1", "1"), ("status", "OK 13", "13"),
])
def test_account_queries_use_expected_endpoint(monkeypatch, endpoint, reply, expected):
    urls = []
    monkeypatch.setattr(budgetsms_service, "_request", lambda url: urls.append(url) or reply)
    if endpoint == "credit":
        result = asyncio.run(budgetsms_service.check_credit(CFG))
        path, extra = "/checkcredit/", {}
    else:
        result = asyncio.run(budgetsms_service.check_status(CFG, "1234"))
        path, extra = "/checksms/", {"smsid": ["1234"]}
    parsed = urlsplit(urls[0])
    assert (parsed.scheme, parsed.hostname, parsed.path) == ("https", "api.budgetsms.net", path)
    assert parse_qs(parsed.query) == {"username": ["user"], "userid": ["123"], "handle": ["secret"], **extra}
    assert result == expected


@pytest.mark.parametrize("reply", ["OK nope", "OK -1", "OK 99", "ERR 1001", "secret", ""])
def test_bad_status_response_is_not_reported_as_success(monkeypatch, reply):
    monkeypatch.setattr(budgetsms_service, "_request", lambda url: reply)
    with pytest.raises(MessenteError) as error:
        asyncio.run(budgetsms_service.check_status(CFG, "123"))
    assert "secret" not in str(error.value)


@pytest.mark.parametrize("reply", ["OK -10", "OK 1e4", "ERR 1001", "", "secret"])
def test_bad_credit_response_is_not_reported_as_balance(monkeypatch, reply):
    monkeypatch.setattr(budgetsms_service, "_request", lambda url: reply)
    with pytest.raises(MessenteError):
        asyncio.run(budgetsms_service.check_credit(CFG))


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
