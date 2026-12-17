"""Company settings service.

Each company has ONE settings document in `company_settings` collection,
keyed by `company_id`. Secret fields (passwords, API keys, tokens) are
encrypted-at-rest using Fernet (symmetric AES-128-CBC + HMAC-SHA256).

When returning settings to the frontend, secret fields are MASKED ("•••••")
so the encrypted blob never leaves the server. On update, if the client sends
back the masked value or empty string, we keep the existing secret.
"""
import os
import base64
import hashlib
from cryptography.fernet import Fernet, InvalidToken


def _derive_key() -> bytes:
    """Derive a stable Fernet key from JWT_SECRET so credentials survive restarts."""
    secret = os.environ.get("SETTINGS_ENCRYPTION_KEY") or os.environ.get("JWT_SECRET", "fallback-secret")
    # Fernet needs a 32-byte url-safe base64 key.
    digest = hashlib.sha256(secret.encode()).digest()
    return base64.urlsafe_b64encode(digest)


_FERNET = Fernet(_derive_key())

MASK = "•••••"


def encrypt(value: str | None) -> str | None:
    if not value:
        return None
    return _FERNET.encrypt(value.encode()).decode()


def decrypt(token: str | None) -> str | None:
    if not token:
        return None
    try:
        return _FERNET.decrypt(token.encode()).decode()
    except (InvalidToken, ValueError):
        return None


# Map of section -> secret field names (everything else is plain).
SECTION_SECRETS = {
    "smtp": ["password"],
    "messente": ["api_username", "api_password", "gatewayapi_token", "budgetsms_username", "budgetsms_handle"],
    "shelly": ["cloud_token"],
    "domain": [],
    "invoicing": [],
    "mope": ["api_token"],
    "saas_mope": ["api_token"],
    "saas_uni5pay": ["test_api_key", "live_api_key"],
    "uni5pay": ["test_api_key", "live_api_key"],
}


# Default empty shape per section — used to bootstrap UIs.
def empty_section(section: str) -> dict:
    return {
        "smtp": {"host": "", "port": 587, "username": "", "password": None,
                 "from_email": "", "from_name": "", "use_tls": True, "enabled": False},
        "messente": {"api_username": None, "api_password": None,
                   "whatsapp_from": "", "sms_from": "", "enabled": False,
                   "sms_provider": "budgetsms", "gatewayapi_token": None,
                   "gatewayapi_sender": "", "gatewayapi_region": "global",
                   "budgetsms_username": None, "budgetsms_userid": "", "budgetsms_handle": None,
                   "budgetsms_sender": "", "sms_templates": {},
                   "receipt_template": "", "receipt_media_template": "", "reminder_template": "",
                   "authentication_template": "", "template_language": "nl"},
        "shelly": {"cloud_token": None, "server": "shelly-cloud.shelly.cloud", "enabled": False},
        "domain": {"custom_domain": "", "dns_verified": False, "enabled": False,
                   "marketing_domain": "", "marketing_enabled": False},
        # Invoicing — automatische factuur-generatie + grace period
        # `grace_workdays`: aantal werkdagen NA de laatste dag van de maand
        # waarin de huurder nog moet betalen. Pas DAARNA wordt de volgende
        # maand-factuur automatisch aangemaakt. Voorbeeld: maart-factuur
        # verloopt 31 maart + 10 werkdagen = ~14 april → april-factuur
        # wordt op 15 april automatisch gegenereerd.
        # `last_auto_run`: laatste datum (YYYY-MM-DD) dat de auto-loop heeft
        # gedraaid voor deze company, gebruikt om idempotent te blijven.
        "invoicing": {
            "auto_generate": False,
            # Modus voor het bepalen van de factuur-datum:
            #  - "grace_workdays" (default): einde vorige maand + N werkdagen
            #  - "fixed_day"                : vaste dag van de HUIDIGE maand (bv. 5)
            #  - "due_next_month"           : vaste factuurdag + vervaldag in
            #                                 de VOLGENDE maand (bv. 1 juli
            #                                 factureren, vervalt 10 augustus)
            "mode": "grace_workdays",
            "grace_workdays": 10,
            "billing_day": 1,
            # Alleen relevant voor mode=due_next_month: op deze dag van de
            # VOLGENDE maand vervalt de factuur (bv. 10 → 10 augustus voor
            # de juli-factuur). Wordt geclamped naar de laatste dag als
            # 29/30/31 niet in de doelmaand valt.
            "due_day": 10,
            # Betaaltermijn in KALENDERdagen: aantal dagen tussen factuurdatum
            # en vervaldatum. Bepaalt zowel de "Vervaldatum" op de PDF als
            # wanneer een factuur naar "achterstand" (overdue) verhuist.
            # Alleen gebruikt voor fixed_day en grace_workdays modi.
            "payment_term_days": 14,
            # Aantal dagen VÓÓR de vervaldatum waarop een huurder een
            # herinnering ontvangt (WhatsApp/SMS via Messente + Email via SMTP,
            # indien geconfigureerd). 0 = uit. Idempotent: max 1 herinnering
            # per factuur per drempel-passage.
            "reminder_days_before": 3,
            "last_auto_run": None,
            "enabled": False,
            # ── Automatische boetes ──
            # Wanneer `fines_enabled` aan, berekent de kiosk/tenant-portal
            # overview-endpoint een boete-bedrag per huurder op basis van
            # hun achterstallige facturen. Niets wordt automatisch geïn-
            # casseerd — de boete-rij informeert alleen in het Financieel
            # overzicht zodat kiosk-medewerker + huurder deze bewust kunnen
            # meerekenen bij de volgende betaling.
            #
            #   fines_mode:
            #     - "per_overdue" (default): vast bedrag × aantal overdue
            #     - "per_day"              : vast bedrag × dagen te laat
            #                                 (sommig over alle overdue)
            #   fines_grace_days: aantal dagen na vervaldatum voordat
            #                     de boete start. 0 = direct dag 1.
            "fines_enabled": False,
            "fines_amount": 0.0,
            "fines_currency": "SRD",
            "fines_mode": "per_overdue",
            "fines_grace_days": 0,
        },
        "mope": {"api_token": None, "enabled": False},
        "saas_mope": {"api_token": None, "enabled": False},
        "saas_uni5pay": {"mode": "test", "enabled": False,
                         "test_api_key": None, "live_api_key": None},
        "uni5pay": {"mode": "test", "enabled": False,
                    "test_api_key": None, "live_api_key": None},
        "deposit": {"rent_multiplier": 1.0},
        # Kwitantie-afdruk: welk paginaformaat gebruikt de Kiosk voor het
        # renderen van betalingsbonnen. 'a4' = normale A4 kantoorprinter,
        # 'thermal' = 80mm-brede bonprinter (compacte 1-kolom layout).
        "receipts": {
            "print_format": "a4",
            "font_size": "groot",  # klein | normaal | groot (bonprint)
            # Per stand zelf aan te passen px-waardes + APK textZoom.
            "presets": {
                "klein": {"base": 12, "name": 16, "title": 13, "amount": 18, "text_zoom": 280},
                "normaal": {"base": 16, "name": 20, "title": 18, "amount": 22, "text_zoom": 350},
                "groot": {"base": 20, "name": 26, "title": 22, "amount": 28, "text_zoom": 420},
            },
            # Bon-inhoud (KT-V520 APK, template "lines").
            "bon": {
                "split_name": True, "apk_normal": True, "footer": "Bedankt voor uw betaling",
                "show_address": True, "show_phone": True, "show_tenant_phone": True,
                "show_apartment": True, "show_tenant_address": True, "show_method": True,
                "show_outstanding_period": True, "show_employee": True, "show_note": True, "extra_lines": [],
            },
            "kasbon": {"show_balance": True, "show_employee": True, "show_note": True, "footer": "", "extra_lines": []},
            "borgbon": {"show_apartment": True, "show_method": True, "footer": "Borg ontvangen.", "extra_lines": []},
        },
        # Kiosk apparaten: KingTop KT-V520 (KTPsdk.aar in de APK) voor alle kiosks.
        "kiosk_devices": {"kt_v520_enabled": False, "printer_mode": None, "paper_width": 58},
        # Android-app (FCM) meldingen per soort — één instelling per bedrijf.
        "fcm_prefs": {"payment": True, "overdue": True, "approval": True, "kasgeld": True,
                      "employee": True, "maintenance": True, "invoices": True},
    }.get(section, {})


def mask_section(section: str, data: dict) -> dict:
    """Replace encrypted secret values with MASK before returning to client."""
    if not data:
        return empty_section(section)
    out = dict(data)
    for f in SECTION_SECRETS.get(section, []):
        out[f] = MASK if out.get(f) else None
    return out


def merge_section(section: str, existing: dict, incoming: dict) -> dict:
    """Build new section doc.
    - For secret fields: if incoming is empty, MASK, or None → keep existing encrypted value.
      Otherwise encrypt new value.
    - For non-secret fields: take incoming as-is.
    """
    existing = existing or {}
    incoming = incoming or {}
    secret_fields = SECTION_SECRETS.get(section, [])
    out = {}
    base = empty_section(section)
    for key in base.keys():
        if key in secret_fields:
            new_val = incoming.get(key)
            if new_val and new_val != MASK:
                out[key] = encrypt(str(new_val))
            else:
                out[key] = existing.get(key)  # keep encrypted blob
        else:
            out[key] = incoming.get(key, existing.get(key, base[key]))
    return out


def reveal_section(section: str, data: dict) -> dict:
    """Return section with secret fields DECRYPTED — for internal use only
    when actually calling SMTP/Messente/etc."""
    if not data:
        return empty_section(section)
    out = dict(data)
    for f in SECTION_SECRETS.get(section, []):
        out[f] = decrypt(out.get(f))
    return out
