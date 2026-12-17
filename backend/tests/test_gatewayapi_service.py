import asyncio
import json

import httpx
import pytest

import gatewayapi_service
from messente_service import MessenteError
from settings_service import MASK, decrypt, mask_section, merge_section


CFG = {"enabled": True, "gatewayapi_token": "secret", "gatewayapi_sender": "SuriRent"}


@pytest.mark.parametrize("region,host", [("global", "messaging.gatewayapi.com"), ("eu", "messaging.gatewayapi.eu")])
def test_sends_mobile_message_with_token_and_matching_recipient(monkeypatch, region, host):
    requests = []

    def handle(request):
        requests.append(request)
        return httpx.Response(202, json={"msg_id": "id-1", "recipient": 5971234567, "reference": None})

    client = httpx.AsyncClient(transport=httpx.MockTransport(handle))
    monkeypatch.setattr(gatewayapi_service.httpx, "AsyncClient", lambda **kwargs: client)
    result = asyncio.run(gatewayapi_service.send_sms({**CFG, "gatewayapi_region": region}, "+597 123-4567", "Hallo"))
    assert result["msg_id"] == "id-1"
    assert str(requests[0].url) == f"https://{host}/mobile/single"
    assert requests[0].headers["authorization"] == "Token secret"
    assert json.loads(requests[0].content) == {"sender": "SuriRent", "recipient": 5971234567, "message": "Hallo"}


@pytest.mark.parametrize("response,uncertain", [
    (httpx.Response(422, json={"detail": "invalid"}), False),
    (httpx.Response(500), True),
    (httpx.Response(202, json={"msg_id": "id-1", "recipient": 5979999999}), True),
    (httpx.Response(202, text="not json"), True),
])
def test_provider_errors_do_not_report_success(monkeypatch, response, uncertain):
    client = httpx.AsyncClient(transport=httpx.MockTransport(lambda request: response))
    monkeypatch.setattr(gatewayapi_service.httpx, "AsyncClient", lambda **kwargs: client)
    with pytest.raises(MessenteError) as error:
        asyncio.run(gatewayapi_service.send_sms(CFG, "+5971234567", "Hallo"))
    assert error.value.delivery_uncertain is uncertain


def test_token_is_encrypted_masked_and_preserved():
    stored = merge_section("messente", {}, {"gatewayapi_token": "secret", "sms_provider": "gatewayapi"})
    assert stored["gatewayapi_token"] != "secret"
    assert mask_section("messente", stored)["gatewayapi_token"] == MASK
    saved = merge_section("messente", stored, {"gatewayapi_token": MASK})
    assert decrypt(saved["gatewayapi_token"]) == "secret"
    assert saved["sms_provider"] == "gatewayapi"


def test_network_timeout_is_uncertain(monkeypatch):
    def handle(request):
        raise httpx.ReadTimeout("timeout", request=request)

    client = httpx.AsyncClient(transport=httpx.MockTransport(handle))
    monkeypatch.setattr(gatewayapi_service.httpx, "AsyncClient", lambda **kwargs: client)
    with pytest.raises(MessenteError) as error:
        asyncio.run(gatewayapi_service.send_sms(CFG, "+5971234567", "Hallo"))
    assert error.value.delivery_uncertain is True
