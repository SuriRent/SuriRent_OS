"""GatewayAPI Mobile Messaging API for the selected SMS provider."""
import httpx

from messente_service import MessenteError, _validate_number, validate_sms_body


async def send_sms(cfg: dict, to: str, body: str, *, max_segments: int = 1) -> dict:
    if not cfg.get("enabled"):
        raise MessenteError("SMS is niet ingeschakeld.")
    token = (cfg.get("gatewayapi_token") or "").strip()
    sender = (cfg.get("gatewayapi_sender") or "").strip()
    if not token or not sender:
        raise MessenteError("GatewayAPI API-token of afzender ontbreekt.")
    region = cfg.get("gatewayapi_region") or "global"
    if region not in ("global", "eu"):
        raise MessenteError("Ongeldige GatewayAPI-regio.")
    recipient = int(_validate_number(to)[1:])
    validate_sms_body(body, max_segments=max_segments)
    endpoint = f"https://messaging.gatewayapi.{'eu' if region == 'eu' else 'com'}/mobile/single"
    try:
        async with httpx.AsyncClient(timeout=15) as client:
            response = await client.post(
                endpoint,
                headers={"Authorization": f"Token {token}", "Accept": "application/json"},
                json={"sender": sender, "recipient": recipient, "message": body},
            )
    except (httpx.HTTPError, OSError) as exc:
        raise MessenteError(
            "GatewayAPI netwerkfout; het bericht is niet bevestigd. Controleer de verzendstatus voordat u opnieuw probeert.",
            delivery_uncertain=True,
        ) from exc
    if response.status_code != 202:
        raise MessenteError(
            f"GatewayAPI heeft het bericht niet bevestigd (HTTP {response.status_code}).",
            delivery_uncertain=response.status_code not in (400, 401, 403, 404, 422),
        )
    try:
        result = response.json()
    except ValueError as exc:
        raise MessenteError("GatewayAPI gaf een ongeldig antwoord.", delivery_uncertain=True) from exc
    if (not isinstance(result, dict) or not isinstance(result.get("msg_id"), str)
            or not result["msg_id"] or result.get("recipient") != recipient):
        raise MessenteError("GatewayAPI heeft de verzending niet bevestigd.", delivery_uncertain=True)
    return result
