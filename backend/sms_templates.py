"""Editable SMS text and its explicitly allowed replacement fields."""

import re
from string import Formatter


def _template(label, text, fields=(), required=(), note=""):
    return {"label": label, "default": text, "fields": list(fields),
            "required": list(required), "note": note}


def add_tenant_greeting(text, name):
    name = " ".join(str(name or "").split()) or "huurder"
    if re.match(rf"^\s*Beste\s+{re.escape(name)}\s*[,!]", text, re.IGNORECASE):
        return text
    return f"Beste {name}, {text}"


COMPANY = {
    "password_reset": _template("Wachtwoordherstel",
        "SuriRent herstelcode: {code}. 15 minuten geldig. Niet aangevraagd? Negeer dit bericht.",
        ("code",), ("code",)),
    "pin_reset": _template("Kiosk-PIN herstellen",
        "Uw nieuwe kiosk-PIN: {code}. Niet aangevraagd? Neem contact op met de receptie.",
        ("code",), ("code",)),
    "test": _template("Testbericht", "Dit is een testbericht van uw BudgetSMS SMS-koppeling."),
    "power_notice": _template("Aankondiging stroomafsluiting",
        "Beste {naam}, u heeft {maanden} maanden of meer achterstand. Betaal binnen {dagen} dag(en), anders wordt de stroom van uw appartement uitgezet.",
        ("naam", "maanden", "dagen")),
    "power_off": _template("Stroom afgesloten",
        "Uw stroom is uitgezet wegens achterstand. Na betaling gaat de stroom automatisch weer aan."),
    "power_on": _template("Stroom weer aangesloten",
        "Bedankt voor uw betaling. Uw stroom is weer aangezet."),
    "signature": _template("Handtekeningverzoek", "Teken binnen 24u: {link} ({huurder})",
        ("link", "huurder"), ("link",), "Een eventueel extra bericht wordt automatisch toegevoegd."),
    "receipt": _template("Betaalbewijs", "Betaling {bedrag} ontvangen{huurder}.",
        ("bedrag", "huurder"), note="Een eventuele toelichting en de beveiligde bonlink worden automatisch toegevoegd."),
    "invoice": _template("Factuur", "Factuur {nummer}: {huurder}, {bedrag}.",
        ("nummer", "huurder", "bedrag"), note="Een eventuele toelichting en de beveiligde factuurlink worden automatisch toegevoegd."),
    "checkout": _template("Betaallink", "{extra}{omschrijving} {bedrag}. Betaal veilig: {link}",
        ("extra", "omschrijving", "bedrag", "link"), ("extra", "link"),
        "De betaallink is verplicht. Extra informatie wordt via {extra} toegevoegd."),
    "contract": _template("Contract", "Contract {nummer}: {link}{ondertekenen}",
        ("nummer", "link", "ondertekenen"), ("link", "ondertekenen"),
        "Een eventueel ondertekenverzoek wordt via {ondertekenen} toegevoegd."),
    "signed_contract": _template("Ondertekende huurovereenkomst",
        "Uw ondertekende huurovereenkomst (30 dagen):",
        note="De beveiligde documentlink wordt automatisch toegevoegd."),
    "salary": _template("Salarisuitbetaling", "Salarisuitbetaling {bedrag}.",
        ("bedrag",), note="De beveiligde documentlink wordt automatisch toegevoegd."),
    "utility_order": _template("Betaalopdracht",
        "Beste {naam}, er staat een nieuwe betaalopdracht voor EBS, SWM en Telesur. Bekijk het openstaande bedrag via onderstaande link:",
        ("naam",), note="De beveiligde documentlink wordt automatisch toegevoegd."),
    "reminder_summary": _template("Herinnering openstaande facturen",
        "Herinnering voor {huurder}: {aantal} openstaande {facturen}, totaal {bedrag}.",
        ("huurder", "aantal", "facturen", "bedrag")),
    "reminder_balance": _template("Herinnering openstaand saldo",
        "Herinnering voor {huurder}: {bedrag} staat open.", ("huurder", "bedrag")),
    "reminder_upcoming": _template("Herinnering vóór vervaldatum",
        "Herinnering: factuur {nummer} vervalt op {datum}. Bedrag: {bedrag}.",
        ("nummer", "datum", "bedrag")),
    "reminder_overdue": _template("Vervallen factuur",
        "Factuur {nummer} is vervallen. Openstaand saldo: {bedrag}. Betaal zo spoedig mogelijk om een boete en extra kosten te voorkomen.",
        ("nummer", "bedrag")),
    "reminder_installment": _template("Achterstallige termijnen",
        "Herinnering: {aantal} achterstallige termijn(en), totaal {bedrag}. Eerst vervallen: {datum}.",
        ("aantal", "bedrag", "datum")),
    "installment_paid": _template("Termijn betaald",
        "Termijn {nummer}/{totaal} betaald: {bedrag}. Nog {resterend} termijn(en).",
        ("nummer", "totaal", "bedrag", "resterend")),
    "installment_paid_receipt": _template("Termijn betaald met betaalbewijs",
        "Termijn {nummer}/{totaal} betaald. Nog {resterend} termijn(en).",
        ("nummer", "totaal", "resterend"),
        note="De betaalbewijs-sms en beveiligde bonlink worden automatisch toegevoegd."),
}

PLATFORM = {
    "password_reset": COMPANY["password_reset"],
    "test": COMPANY["test"],
    "trial_reminder_consent": _template("Herinnering proefperiode: keuze vereist",
        "SuriRent: uw proefperiode eindigt op {datum}. Kies zelf of u wilt doorgaan; zonder bevestiging volgt geen factuur.", ("datum",)),
    "trial_reminder_payment": _template("Herinnering proefperiode: eerste betaling",
        "SuriRent: uw proefperiode eindigt op {datum}. Voltooi de eerste betaling om uw abonnement te activeren.", ("datum",),
        note="Een noodzakelijke betaallink wordt automatisch toegevoegd."),
    "new_customer": _template("Nieuwe klant",
        "SuriRent: nieuwe klant {bedrijf} heeft zich geregistreerd.", ("bedrijf",)),
    "welcome_trial": _template("Welkom proefperiode",
        "SuriRent: uw proefperiode van 14 dagen is gestart. U kiest zelf of u daarna doorgaat."),
    "welcome_paid": _template("Welkom betaald abonnement",
        "SuriRent: uw omgeving is aangemaakt. Voltooi de eerste betaling om uw abonnement te activeren."),
    "invoice_created": _template("Nieuwe abonnementsfactuur",
        "SuriRent: uw nieuwe abonnementsfactuur is beschikbaar. Bedrag: {bedrag}.", ("bedrag",),
        note="Een noodzakelijke betaallink wordt automatisch toegevoegd."),
    "invoice_reminder": _template("Abonnementsfactuur vervallen",
        "SuriRent: uw abonnementsfactuur is vervallen. Openstaand: {bedrag}.", ("bedrag",),
        note="Een noodzakelijke betaallink wordt automatisch toegevoegd."),
    "payment_received_admin": _template("Abonnementsbetaling ontvangen: beheerder",
        "SuriRent: betaling {bedrag} ontvangen van {bedrijf}.", ("bedrag", "bedrijf")),
    "payment_received_customer": _template("Abonnementsbetaling ontvangen: klant",
        "SuriRent: betaling van {bedrag} ontvangen. Factuur {factuur}.", ("bedrag", "factuur")),
    "website_contact": _template("Websitecontact",
        "SuriRent: er is een nieuw websitecontactbericht. Bekijk het in superadmin."),
    "enterprise": _template("Enterprise-aanvraag",
        "SuriRent: er is een nieuwe Enterprise-aanvraag. Bekijk deze in superadmin."),
    "cancel_admin": _template("Opzegging klant: beheerder",
        "SuriRent: een klant heeft het abonnement opgezegd. Bekijk dit in superadmin."),
    "cancel_customer": _template("Opzegging klant: bevestiging",
        "SuriRent: uw abonnement is opgezegd. Neem contact op met support voor heractivering."),
    "reactivated": _template("Abonnement geheractiveerd",
        "SuriRent: uw abonnement is geheractiveerd. U kunt weer inloggen."),
    "trial_expired_declined": _template("Proefperiode verlopen: klant gaat niet door",
        "SuriRent: uw proefperiode is verlopen. Uw keuze om niet door te gaan is vastgelegd; er volgt geen abonnementsfactuur."),
    "trial_expired_payment": _template("Proefperiode verlopen: betaling nodig",
        "SuriRent: uw proefperiode is verlopen. Voltooi de betaling om uw abonnement te activeren.",
        note="Een noodzakelijke betaallink wordt automatisch toegevoegd."),
    "trial_expired_choice": _template("Proefperiode verlopen: keuze nodig",
        "SuriRent: uw proefperiode is verlopen. Kies zelf of u wilt doorgaan; zonder bevestiging volgt geen factuur."),
    "trial_expired_grace": _template("Proefperiode verlopen: 7 dagen toegang",
        "SuriRent: uw proefperiode is verlopen. U behoudt nog 7 dagen volledige toegang. Activeer uw abonnement om door te gaan."),
}


def validate_templates(templates, catalog):
    if not isinstance(templates, dict):
        raise ValueError("SMS-sjablonen moeten een verzameling teksten zijn.")
    for key, text in templates.items():
        if key not in catalog:
            raise ValueError(f"Onbekend SMS-sjabloon: {key}")
        if not isinstance(text, str) or not text.strip() or len(text) > 1600:
            raise ValueError(f"Vul een tekst van maximaal 1600 tekens in voor {catalog[key]['label']}.")
        try:
            parsed = list(Formatter().parse(text))
        except ValueError:
            raise ValueError(f"Ongeldige accolades in {catalog[key]['label']}.") from None
        fields = set()
        for _, name, format_spec, conversion in parsed:
            if name is None:
                continue
            if name not in catalog[key]["fields"] or format_spec or conversion:
                raise ValueError(f"Onbekend of ongeldig invulveld in {catalog[key]['label']}: {{{name}}}.")
            fields.add(name)
        missing = set(catalog[key]["required"]) - fields
        if missing:
            raise ValueError(f"Verplicht invulveld ontbreekt in {catalog[key]['label']}: " +
                             ", ".join("{" + field + "}" for field in sorted(missing)) + ".")


def render(cfg, key, default, values=None, *, platform=False):
    templates = cfg.get("sms_templates") or {}
    if key not in templates:
        return default
    catalog = PLATFORM if platform else COMPANY
    validate_templates({key: templates[key]}, catalog)
    return templates[key].format_map(values or {})
