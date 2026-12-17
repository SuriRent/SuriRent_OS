"""BudgetSMS HTTP API integration."""
import asyncio
import re
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, build_opener

from messente_service import MessenteError, _validate_number, validate_sms_body


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _request(url: str) -> str:
    try:
        with build_opener(_NoRedirect()).open(url, timeout=15) as response:
            if response.status != 200:
                raise MessenteError("BudgetSMS gaf geen geldige HTTP-respons.", delivery_uncertain=True)
            payload = response.read(257)
            if len(payload) > 256:
                raise MessenteError("BudgetSMS gaf een te lang antwoord.", delivery_uncertain=True)
            return payload.decode("utf-8").strip()
    except (HTTPError, URLError, OSError, UnicodeError):
        raise MessenteError(
            "BudgetSMS netwerkfout of ongeldig antwoord; controleer bij een verzending de status voordat u opnieuw probeert.",
            delivery_uncertain=True,
        ) from None


def _credentials(cfg: dict) -> dict:
    username = (cfg.get("budgetsms_username") or "").strip()
    userid = (cfg.get("budgetsms_userid") or "").strip()
    handle = (cfg.get("budgetsms_handle") or "").strip()
    if not username or not userid or not handle:
        raise MessenteError("BudgetSMS gebruikersnaam, gebruikers-ID of API-handle ontbreekt.")
    if not re.fullmatch(r"[0-9]+", userid):
        raise MessenteError("BudgetSMS gebruikers-ID moet uit cijfers bestaan.")
    return {"username": username, "userid": userid, "handle": handle}


async def _account_request(cfg: dict, endpoint: str, **params: str) -> str:
    query = urlencode({**_credentials(cfg), **params})
    result = await asyncio.to_thread(_request, f"https://api.budgetsms.net/{endpoint}/?{query}")
    rejected = re.fullmatch(r"ERR\s+([0-9]+)", result)
    if rejected:
        raise MessenteError(f"BudgetSMS heeft de aanvraag geweigerd (foutcode {rejected.group(1)}).")
    return result


async def check_credit(cfg: dict) -> str:
    result = await _account_request(cfg, "checkcredit")
    match = re.fullmatch(r"OK\s+([0-9]+(?:\.[0-9]+)?)", result)
    if not match:
        raise MessenteError("BudgetSMS gaf een ongeldig saldo terug.")
    return match.group(1)


async def check_status(cfg: dict, message_id: str) -> str:
    if not re.fullmatch(r"[0-9]+", message_id):
        raise MessenteError("Ongeldig BudgetSMS-berichtnummer.")
    result = await _account_request(cfg, "checksms", smsid=message_id)
    match = re.fullmatch(r"OK\s+(0|1|2|3|4|5|6|7|8|11|12|13)", result)
    if not match:
        raise MessenteError("BudgetSMS gaf een onbekende afleverstatus terug.")
    return match.group(1)


async def send_sms(cfg: dict, to: str, body: str, *, max_segments: int = 1,
                   simulate: bool = False, custom_id: str | None = None) -> dict:
    if not cfg.get("enabled"):
        raise MessenteError("SMS is niet ingeschakeld.")
    credentials = _credentials(cfg)
    sender = (cfg.get("budgetsms_sender") or "").strip()
    if not sender:
        raise MessenteError("BudgetSMS-afzender ontbreekt.")
    if not (re.fullmatch(r"[0-9]{1,16}", sender) or re.fullmatch(r"[A-Za-z0-9]{1,11}", sender)):
        raise MessenteError("Ongeldige BudgetSMS-afzender: maximaal 11 letters/cijfers of 16 cijfers.")
    recipient = _validate_number(to)[1:]
    validate_sms_body(body, max_segments=max_segments)
    endpoint = "testsms" if simulate else "sendsms"
    params = {**credentials, "msg": body, "from": sender, "to": recipient, "price": "1"}
    if custom_id is not None:
        if not re.fullmatch(r"[a-f0-9]{32}", custom_id):
            raise MessenteError("Ongeldige BudgetSMS-berichtreferentie.")
        params["customid"] = custom_id
    params = urlencode(params)
    result = await asyncio.to_thread(_request, f"https://api.budgetsms.net/{endpoint}/?{params}")
    accepted = re.fullmatch(r"OK\s+([0-9]+)(?:\s+[0-9]+(?:\.[0-9]+)?)*", result)
    if accepted:
        response = {"message_id": accepted.group(1)}
        price = re.fullmatch(r"OK\s+[0-9]+\s+([0-9]+(?:\.[0-9]+)?)\s+([0-9]+)(?:\s+[0-9]+)*", result)
        if price and not simulate:
            response.update({"cost_eur": price.group(1), "segments": int(price.group(2))})
        return response
    rejected = re.fullmatch(r"ERR\s+([0-9]+)", result)
    if rejected:
        raise MessenteError(f"BudgetSMS heeft het bericht geweigerd (foutcode {rejected.group(1)}).")
    raise MessenteError("BudgetSMS heeft de verzending niet bevestigd.", delivery_uncertain=True)
