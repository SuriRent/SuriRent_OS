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
                raise MessenteError("BudgetSMS heeft de verzending niet bevestigd.", delivery_uncertain=True)
            payload = response.read(257)
            if len(payload) > 256:
                raise MessenteError("BudgetSMS gaf een te lang antwoord.", delivery_uncertain=True)
            return payload.decode("utf-8").strip()
    except (HTTPError, URLError, OSError, UnicodeError):
        raise MessenteError(
            "BudgetSMS netwerkfout of ongeldig antwoord; controleer de verzendstatus voordat u opnieuw probeert.",
            delivery_uncertain=True,
        ) from None


async def send_sms(cfg: dict, to: str, body: str, *, max_segments: int = 1, simulate: bool = False) -> dict:
    if not cfg.get("enabled"):
        raise MessenteError("SMS is niet ingeschakeld.")
    username = (cfg.get("budgetsms_username") or "").strip()
    userid = (cfg.get("budgetsms_userid") or "").strip()
    handle = (cfg.get("budgetsms_handle") or "").strip()
    sender = (cfg.get("budgetsms_sender") or "").strip()
    if not username or not userid or not handle or not sender:
        raise MessenteError("BudgetSMS gebruikersnaam, gebruikers-ID, API-handle of afzender ontbreekt.")
    if not re.fullmatch(r"[0-9]+", userid):
        raise MessenteError("BudgetSMS gebruikers-ID moet uit cijfers bestaan.")
    if not (re.fullmatch(r"[0-9]{1,16}", sender) or re.fullmatch(r"[A-Za-z0-9]{1,11}", sender)):
        raise MessenteError("Ongeldige BudgetSMS-afzender: maximaal 11 letters/cijfers of 16 cijfers.")
    recipient = _validate_number(to)[1:]
    validate_sms_body(body, max_segments=max_segments)
    endpoint = "testsms" if simulate else "sendsms"
    params = urlencode({"username": username, "userid": userid, "handle": handle,
                        "msg": body, "from": sender, "to": recipient})
    result = await asyncio.to_thread(_request, f"https://api.budgetsms.net/{endpoint}/?{params}")
    accepted = re.fullmatch(r"OK\s+([0-9]+)(?:\s+[0-9]+(?:\.[0-9]+)?)*", result)
    if accepted:
        return {"message_id": accepted.group(1)}
    rejected = re.fullmatch(r"ERR\s+([0-9]+)", result)
    if rejected:
        raise MessenteError(f"BudgetSMS heeft het bericht geweigerd (foutcode {rejected.group(1)}).")
    raise MessenteError("BudgetSMS heeft de verzending niet bevestigd.", delivery_uncertain=True)
