from io import BytesIO

import pytest
from pypdf import PdfReader

from pdf_gen import onboarding_pdf, saas_invoice_pdf


@pytest.fixture(autouse=True)
def invoice_signing_key(monkeypatch):
    monkeypatch.setenv("JWT_SECRET", "test-invoice-capability-secret")


@pytest.mark.parametrize("trial", [True, False])
def test_onboarding_pdf_preserves_registration_details_and_login(trial):
    login_url = "https://example.com/login?c=voorbeeld"
    pdf = onboarding_pdf(
        company_name="Voorbeeld & Vastgoed",
        contact_name="Voorbeeld Persoon",
        email="beheer@example.com",
        password="Voorbeeld<&2026",
        plan_name="Professional",
        plan_price_text="SRD 5.000 / maand",
        login_url=login_url,
        app_url="https://example.com/",
        company_slug="voorbeeld",
        allow_marketing_site=trial,
        subdomain_url=None,
        kiosk_pin="1234",
        trial=trial,
    )
    reader = PdfReader(BytesIO(pdf))
    text = "\n".join(page.extract_text() for page in reader.pages)
    assert "Voorbeeld & Vastgoed" in text
    assert "beheer@example.com" in text
    assert "Voorbeeld<&2026" in text
    assert "SRD 5.000 / maand" in text
    assert "1234" in text
    assert login_url in text
    assert "iPhone / iPad" in text and "Zet op beginscherm" in text
    assert "Windows (.exe)" in text and "Android (.apk)" in text
    assert "Chrome of Edge" not in text
    assert "Klantenscherm" in text
    assert "Handleiding voor uw app" in text
    assert "maak eerst een koppeling" in text
    assert ("Publieke bedrijfspagina" in text) is trial
    assert ("14 dagen gratis" in text) is trial
    assert ("Voltooi de eerste betaling" in text) is not trial
    links = {
        annotation.get_object().get("/A", {}).get("/URI")
        for page in reader.pages for annotation in page.get("/Annots", [])
    }
    assert login_url in links
    assert "https://example.com/api/public/exe/download" in links
    assert "https://example.com/api/public/apk/download" in links
    assert "https://example.com/voorbeeld/admin" in links
    assert "https://example.com/voorbeeld/kiosk" in links
    assert "https://example.com/voorbeeld/kiosk/huurder" in links
    assert "https://example.com/voorbeeld/kiosk/klant" in links
    assert "https://surirent.sr/handleiding" in links
    assert ("https://example.com/site/voorbeeld" in links) is trial
    assert any(
        obj.get_object().get("/Subtype") == "/Image"
        for page in reader.pages
        for obj in page["/Resources"].get("/XObject", {}).values()
    )


@pytest.mark.parametrize(("status", "paid", "balance", "expected"), [
    ("open", 40, 60, ("Reeds betaald", "Nog te betalen", "SRD 60.00")),
    ("paid", 100, 0, ("VOLDAAN", "Ontvangen op 10 december 2026")),
])
def test_saas_invoice_preserves_payment_details_and_verification(status, paid, balance, expected):
    pdf = saas_invoice_pdf({
        "id": "invoice123", "invoice_number": "FACT-123", "plan": "starter",
        "amount": 100, "paid_amount": paid, "balance_due": balance, "status": status,
        "currency": "SRD", "due_date": "2026-12-10", "paid_at": "2026-12-10",
        "charge_history": [{"kind": "subscription", "amount": 100,
                            "period_start": "2026-12-01", "period_end": "2026-12-31"}],
    }, {"id": "company", "name": "Bedrijf & Co", "slug": "bedrijf"},
       {"name": "SuriRent N.V.", "address": "Paramaribo", "email": "factuur@example.test"})
    text = "\n".join(page.extract_text() for page in PdfReader(BytesIO(pdf)).pages)
    for value in ("FACT-123", "Bedrijf & Co", "SRD 100.00", "factuur@example.test",
                  "10 december 2026", "Document-hash", *expected):
        assert value in text


def test_saas_invoice_long_charge_history_spans_pages():
    charges = [{"kind": f"regel_{i}", "amount": i} for i in range(60)]
    pdf = saas_invoice_pdf({"id": "test", "amount": 1770, "charge_history": charges}, {"id": "company", "name": "Bedrijf"})
    reader = PdfReader(BytesIO(pdf))
    text = "\n".join(page.extract_text() for page in reader.pages)
    assert len(reader.pages) > 1
    assert "Regel 0" in text
    assert "Regel 59" in text
    assert "SRD 1,770.00" in text


@pytest.mark.parametrize(("status", "balance", "has_link"), [
    ("open", 60, True), ("overdue", 60, True), ("paid", 0, False),
    ("cancelled", 60, False), ("open", 0, False),
])
def test_saas_invoice_payment_link_only_for_open_balance(monkeypatch, status, balance, has_link):
    monkeypatch.setenv("APP_PUBLIC_URL", "https://app.example.test")
    pdf = saas_invoice_pdf({
        "id": "invoice-123", "status": status, "amount": 100, "balance_due": balance,
    }, {"id": "company", "name": "Bedrijf"})
    reader = PdfReader(BytesIO(pdf))
    links = {
        annotation.get_object().get("/A", {}).get("/URI")
        for page in reader.pages for annotation in page.get("/Annots", [])
    }
    payment_links = [link for link in links if link and link.startswith(
        "https://app.example.test/saas/factuur-betalen/invoice-123#"
    )]
    assert bool(payment_links) is has_link
    if has_link:
        from saas_invoice_access import decode_invoice_token
        assert decode_invoice_token(payment_links[0].split("#", 1)[1])["company_id"] == "company"
        annotations = [a.get_object() for page in reader.pages for a in page.get("/Annots", [])]
        link = next(a for a in annotations if a.get("/A", {}).get("/URI") in links)
        assert float(link["/Rect"][2]) - float(link["/Rect"][0]) > 150


def test_saas_invoice_rejects_unsafe_payment_origin(monkeypatch):
    monkeypatch.setenv("APP_PUBLIC_URL", "https://app.example.test@evil.example")
    with pytest.raises(ValueError, match="APP_PUBLIC_URL"):
        saas_invoice_pdf({"id": "invoice-123", "status": "open", "amount": 100}, {"id": "company", "name": "Bedrijf"})
