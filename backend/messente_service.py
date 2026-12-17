"""Shared SMS validation and legacy message formatting helpers."""
import re


class MessenteError(Exception):
    def __init__(self, message: str, *, delivery_uncertain: bool = False):
        super().__init__(message)
        self.delivery_uncertain = delivery_uncertain


GSM_BASIC = frozenset(
    "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ"
    " !\"#¤%&'()*+,-./0123456789:;<=>?"
    "¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà"
)
GSM_EXTENDED = frozenset("\f^{}\\[~]|€")


def validate_sms_body(body: str, *, max_segments: int = 1) -> None:
    if not body:
        raise MessenteError("SMS-bericht is leeg")
    if max_segments not in (1, 2, 3, 4):
        raise ValueError("SMS-validatie ondersteunt maximaal vier delen")
    if all(char in GSM_BASIC or char in GSM_EXTENDED for char in body):
        units = [2 if char in GSM_EXTENDED else 1 for char in body]
        single_limit, segment_limit = 160, 153
    else:
        units = [
            len(char.encode("utf-16-be", errors="surrogatepass")) // 2 for char in body
        ]
        single_limit, segment_limit = 70, 67

    segments = 1
    if sum(units) > single_limit:
        segments, used = 0, 0
        for size in units:
            if used + size > segment_limit:
                segments += 1
                used = 0
            used += size
        if used:
            segments += 1
    if segments > max_segments:
        if max_segments == 2:
            raise MessenteError(
                "SMS-bericht is te lang voor twee SMS-delen."
            )
        if max_segments > 2:
            raise MessenteError(
                f"SMS-bericht is te lang voor {max_segments} SMS-delen."
            )
        raise MessenteError(
            "SMS-bericht is te lang voor één SMS. Kort het bericht in "
            "(maximaal 160 GSM-tekens of 70 Unicode-tekens)."
        )


def _validate_number(number: str, kind: str = "ontvanger") -> str:
    value = (number or "").strip().removeprefix("whatsapp:").strip()
    value = re.sub(r"[\s().-]", "", value)
    if not re.fullmatch(r"\+[1-9][0-9]{6,14}", value):
        raise MessenteError(f"Ongeldig {kind} nummer: gebruik een nummer met landcode, bijvoorbeeld +5971234567")
    return value


def whatsapp_variables(name: str, company: str, amount: str, reference: str, link: str) -> dict:
    return {
        str(index): re.sub(r"\s+", " ", str(value or "")).strip()
        for index, value in enumerate((name, company, amount, reference, link), start=1)
    }
