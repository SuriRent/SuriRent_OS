"""SMTP email service.

Uses Python's built-in smtplib + email.message for portability. Each company
has its own SMTP config in `company_settings.smtp`. Secrets are decrypted only
at send time via settings_service.get_company_section().
"""
import asyncio
import smtplib
import ssl
import socket
from email.message import EmailMessage
from email.utils import formataddr
from html import escape


class EmailError(Exception):
    pass


def _build_message(cfg: dict, to: str, subject: str, body_html: str,
                   body_text: str | None = None,
                   attachments: list[tuple[str, bytes, str]] | None = None) -> EmailMessage:
    msg = EmailMessage()
    from_name = cfg.get("from_name") or "SuriRent"
    from_email = cfg.get("from_email") or cfg.get("username") or "no-reply@example.com"
    msg["From"] = formataddr((from_name, from_email))
    msg["To"] = to
    msg["Subject"] = subject
    msg.set_content(body_text or "Bekijk deze e-mail in een HTML-compatibele e-mailclient.")
    msg.add_alternative(body_html, subtype="html")
    for filename, content, content_type in attachments or []:
        # Allow callers to flag an attachment as inline with a Content-ID by
        # appending '; cid=<id>; inline' to the content_type string.
        # Example: 'image/png; cid=loginqr; inline'
        ctype = content_type or "application/octet-stream"
        parts = [p.strip() for p in ctype.split(";")]
        mime = parts[0] or "application/octet-stream"
        params = dict(p.split("=", 1) for p in parts[1:] if "=" in p)
        inline = any(p.lower() == "inline" for p in parts[1:])
        cid = params.get("cid")
        maintype, _, subtype = mime.partition("/")
        kwargs = {"maintype": maintype or "application", "subtype": subtype or "octet-stream"}
        if inline:
            kwargs["disposition"] = "inline"
            if cid:
                kwargs["cid"] = f"<{cid}>"
        else:
            kwargs["filename"] = filename
        msg.add_attachment(content, **kwargs)
    return msg


def _send_sync(cfg: dict, msg: EmailMessage) -> None:
    """Synchronous SMTP send. Raises EmailError on failure."""
    host = (cfg.get("host") or "").strip()
    port = int(cfg.get("port") or 587)
    username = cfg.get("username") or ""
    password = cfg.get("password") or ""
    use_tls = bool(cfg.get("use_tls"))
    if not host:
        raise EmailError("SMTP host is niet geconfigureerd")
    try:
        if port == 465 or not use_tls:
            # Implicit SSL (port 465) or plain (rare).
            if port == 465:
                ctx = ssl.create_default_context()
                with smtplib.SMTP_SSL(host, port, timeout=15, context=ctx) as s:
                    if username:
                        s.login(username, password)
                    s.send_message(msg)
            else:
                with smtplib.SMTP(host, port, timeout=15) as s:
                    if username:
                        s.login(username, password)
                    s.send_message(msg)
        else:
            # STARTTLS path (port 587).
            with smtplib.SMTP(host, port, timeout=15) as s:
                s.ehlo()
                s.starttls(context=ssl.create_default_context())
                s.ehlo()
                if username:
                    s.login(username, password)
                s.send_message(msg)
    except (smtplib.SMTPException, socket.gaierror, socket.timeout, ConnectionError, OSError) as e:
        raise EmailError(f"SMTP fout: {e}") from e


async def send_email(cfg: dict, to: str, subject: str, body_html: str,
                     body_text: str | None = None,
                     attachments: list[tuple[str, bytes, str]] | None = None) -> None:
    """Non-blocking wrapper around smtplib (runs in threadpool)."""
    if not cfg.get("enabled"):
        raise EmailError("SMTP is niet ingeschakeld voor dit bedrijf")
    msg = _build_message(cfg, to, subject, body_html, body_text, attachments)
    await asyncio.to_thread(_send_sync, cfg, msg)


def get_platform_smtp_config() -> dict | None:
    """Read SuriRent's platform-wide SMTP from env vars (for transactional
    mails like the post-signup welcome email). Returns None when not configured."""
    import os
    host = (os.environ.get("PLATFORM_SMTP_HOST") or "").strip()
    if not host:
        return None
    return {
        "enabled": True,
        "host": host,
        "port": int(os.environ.get("PLATFORM_SMTP_PORT") or 587),
        "username": os.environ.get("PLATFORM_SMTP_USERNAME") or "",
        "password": os.environ.get("PLATFORM_SMTP_PASSWORD") or "",
        "use_tls": (os.environ.get("PLATFORM_SMTP_TLS") or "true").lower() != "false",
        "from_name": os.environ.get("PLATFORM_FROM_NAME") or "SuriRent",
        "from_email": os.environ.get("PLATFORM_FROM_EMAIL") or "no-reply@surirent.sr",
    }


async def send_platform_email(to: str, subject: str, body_html: str,
                              body_text: str | None = None,
                              attachments: list[tuple[str, bytes, str]] | None = None,
                              *, strict: bool = False) -> None:
    """Send a transactional email using SuriRent's platform SMTP.

    Silently no-ops when not configured (so registration still succeeds
    even if the operator hasn't filled in PLATFORM_SMTP_HOST yet).
    """
    cfg = get_platform_smtp_config()
    if not cfg:
        if strict:
            raise EmailError("Platform SMTP is niet geconfigureerd")
        return
    msg = _build_message(cfg, to, subject, body_html, body_text, attachments)
    try:
        await asyncio.to_thread(_send_sync, cfg, msg)
    except EmailError:
        if strict:
            raise
        # Welcome email is best-effort: registration must not fail.
        return


# ============== Branded HTML helpers ==============
def platform_customer_email(content_html: str, *, title: str) -> str:
    """Wrap customer platform messages in the registration email's visual style."""
    return f"""<!DOCTYPE html>
<html lang="nl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>{escape(title)}</title>
<style>
  .content p {{ font-size:15px;line-height:1.6;color:#5a687b; }}
  .content h1 {{ font-size:22px;line-height:1.3;color:#15243b; }}
  .content table.kv {{ width:100%;border-collapse:collapse; }}
  .content table.kv td {{ padding:11px 15px;border-bottom:1px solid #edf0f4;font-size:13px; }}
  .content table.kv td:first-child {{ color:#738095; }}
  .content table.kv td:last-child {{ color:#243650;font-weight:bold;text-align:right; }}
</style></head>
<body style="margin:0;padding:0;background:#f0f3f7;font-family:Arial,sans-serif;color:#15243b;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f0f3f7;"><tr><td align="center" style="padding:24px 12px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;background:#fff;border:1px solid #e1e7ef;border-radius:20px;">
    <tr><td style="padding:26px 32px;border-bottom:1px solid #eef1f5;font-size:23px;font-weight:bold;color:#142640;">Suri<span style="color:#f75d19;">Rent</span></td></tr>
    <tr><td style="padding:32px;">
      <span style="display:inline-block;padding:6px 11px;background:#fff0e7;border-radius:20px;color:#c34309;font-size:11px;font-weight:bold;letter-spacing:1px;">SURIRENT &middot; UW ACCOUNT</span>
      <h1 style="margin:18px 0 16px;font-size:26px;line-height:1.2;color:#15243b;">{escape(title)}</h1>
      <div class="content" style="font-size:15px;line-height:1.6;color:#5a687b;">{content_html}</div>
    </td></tr>
    <tr><td style="padding:20px 32px;background:#f8fafc;color:#8390a2;text-align:center;font-size:11px;">SuriRent &middot; Uw verhuur overzichtelijk geregeld</td></tr>
  </table>
</td></tr></table></body></html>"""


def registration_welcome_email(*, company_name: str, email: str, plan_name: str,
                               plan_price: str, app_url: str, login_url: str,
                               activation_text: str, has_qr: bool,
                               has_pdf: bool) -> tuple[str, str]:
    """Render the platform registration email without changing tenant email branding."""
    app_url = app_url.rstrip("/")
    windows_url = f"{app_url}/api/public/exe/download"
    android_url = f"{app_url}/api/public/apk/download"
    company_html = escape(company_name)
    email_html = escape(email)
    plan_html = escape(plan_name)
    price_html = escape(plan_price)
    login_html = escape(login_url, quote=True)
    activation_html = escape(activation_text)
    windows_html = escape(windows_url, quote=True)
    android_html = escape(android_url, quote=True)
    qr_html = """
      <tr><td style="padding:24px 0 0;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e9edf3;border-radius:12px;background:#f9fafc;">
          <tr><td style="padding:18px;text-align:center;">
            <strong style="font-size:16px;color:#15243b;">Ook op uw telefoon</strong>
            <p style="font-size:13px;color:#718096;">Scan de QR-code om uw omgeving te openen.</p>
            <img src="cid:loginqr" alt="QR-code voor uw omgeving" width="160" height="160" style="display:inline-block;background:#fff;border:1px solid #e9edf3;padding:6px;" />
          </td></tr>
        </table>
      </td></tr>""" if has_qr else ""
    pdf_html = (
        "Uw welkomstpakket met inloggegevens en installatie-instructies vindt u in de bijlage. "
        if has_pdf else ""
    )
    body_html = f"""<!DOCTYPE html>
<html lang="nl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Welkom bij SuriRent</title></head>
<body style="margin:0;padding:0;background:#f0f3f7;font-family:Arial,sans-serif;color:#15243b;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f0f3f7;"><tr><td align="center" style="padding:24px 12px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;background:#fff;border:1px solid #e1e7ef;border-radius:20px;">
    <tr><td style="padding:26px 32px;border-bottom:1px solid #eef1f5;font-size:23px;font-weight:bold;color:#142640;">Suri<span style="color:#f75d19;">Rent</span></td></tr>
    <tr><td style="padding:32px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr><td>
          <span style="display:inline-block;padding:6px 11px;background:#fff0e7;border-radius:20px;color:#c34309;font-size:11px;font-weight:bold;letter-spacing:1px;">UW ACCOUNT STAAT KLAAR</span>
          <h1 style="margin:18px 0 10px;font-size:30px;line-height:1.2;color:#15243b;">Welkom bij SuriRent!</h1>
          <p style="margin:0;font-size:15px;line-height:1.6;color:#5a687b;">Uw omgeving voor <strong>{company_html}</strong> is aangemaakt. Vanaf nu heeft u uw verhuuradministratie overzichtelijk op één plek.</p>
          <p style="margin:24px 0 10px;"><a href="{login_html}" style="display:inline-block;background:#f75d19;color:#fff;padding:14px 23px;border-radius:10px;text-decoration:none;font-size:14px;font-weight:bold;">Open mijn omgeving &rarr;</a></p>
          <p style="margin:0;font-size:12px;line-height:1.5;color:#718096;word-break:break-all;">Werkt de knop niet? <a href="{login_html}" style="color:#c34309;">{login_html}</a></p>
        </td></tr>
        <tr><td style="padding-top:28px;">
          <h2 style="margin:0 0 12px;font-size:16px;color:#15243b;">Uw accountgegevens</h2>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e9edf3;border-radius:12px;font-size:13px;">
            <tr><td style="padding:11px 15px;color:#738095;width:38%;">E-mailadres</td><td style="padding:11px 15px;color:#243650;font-weight:bold;word-break:break-word;">{email_html}</td></tr>
            <tr><td style="padding:11px 15px;border-top:1px solid #edf0f4;color:#738095;">Wachtwoord</td><td style="padding:11px 15px;border-top:1px solid #edf0f4;color:#243650;font-weight:bold;">Zoals u dit heeft ingevoerd</td></tr>
          </table>
        </td></tr>
        <tr><td style="padding-top:28px;">
          <h2 style="margin:0 0 12px;font-size:16px;color:#15243b;">Uw gekozen pakket</h2>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e9edf3;border-radius:12px;font-size:13px;">
            <tr><td style="padding:11px 15px;color:#738095;width:38%;">Pakket</td><td style="padding:11px 15px;color:#243650;font-weight:bold;">{plan_html}</td></tr>
            <tr><td style="padding:11px 15px;border-top:1px solid #edf0f4;color:#738095;">Prijs</td><td style="padding:11px 15px;border-top:1px solid #edf0f4;color:#243650;font-weight:bold;">{price_html}</td></tr>
          </table>
          <p style="margin:18px 0 0;padding:15px 17px;border-left:3px solid #f75d19;background:#fff8f3;color:#69412d;font-size:13px;line-height:1.5;">{activation_html}</p>
        </td></tr>
        <tr><td style="padding-top:25px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e9edf3;border-radius:12px;"><tr><td style="padding:18px;">
            <h2 style="margin:0 0 6px;font-size:16px;color:#15243b;">Download SuriRent Beheer</h2>
            <p style="margin:0 0 14px;font-size:12px;line-height:1.5;color:#718096;">Gebruik de beheerapp op uw computer of Android-telefoon.</p>
            <a href="{windows_html}" style="display:inline-block;margin:0 7px 7px 0;padding:10px 14px;border:1px solid #f75d19;border-radius:8px;color:#c34309;text-decoration:none;font-size:12px;font-weight:bold;">Windows downloaden (.exe)</a>
            <a href="{android_html}" style="display:inline-block;margin:0 0 7px;padding:10px 14px;border:1px solid #f75d19;border-radius:8px;color:#c34309;text-decoration:none;font-size:12px;font-weight:bold;">Android downloaden (.apk)</a>
          </td></tr></table>
        </td></tr>
        {qr_html}
        <tr><td style="padding-top:24px;font-size:13px;line-height:1.6;color:#5a687b;">{pdf_html}Heeft u vragen? Antwoord gerust op deze e-mail.</td></tr>
      </table>
    </td></tr>
    <tr><td style="padding:20px 32px;background:#f8fafc;color:#8390a2;text-align:center;font-size:11px;">SuriRent &middot; Uw verhuur overzichtelijk geregeld</td></tr>
  </table>
</td></tr></table></body></html>"""
    body_text = (
        f"Welkom bij SuriRent!\n\nUw omgeving voor {company_name} is aangemaakt.\n"
        f"Open uw omgeving: {login_url}\n\n"
        f"E-mailadres: {email}\nWachtwoord: zoals u dit heeft ingevoerd\n"
        f"Pakket: {plan_name}\nPrijs: {plan_price}\n\n{activation_text}\n\n"
        f"Download SuriRent Beheer:\nWindows (.exe): {windows_url}\n"
        f"Android (.apk): {android_url}\n\n"
        f"{pdf_html}Heeft u vragen? Antwoord gerust op deze e-mail."
    )
    return body_html, body_text


def _darken_hex(hex_color: str, factor: float = 0.7) -> str:
    """Return a darker variant of `hex_color` (e.g. #FF8A3D → #B36126)."""
    try:
        h = (hex_color or "").lstrip("#")
        if len(h) != 6:
            return "#C74600"
        r = max(0, min(255, int(int(h[0:2], 16) * factor)))
        g = max(0, min(255, int(int(h[2:4], 16) * factor)))
        b = max(0, min(255, int(int(h[4:6], 16) * factor)))
        return f"#{r:02X}{g:02X}{b:02X}"
    except Exception:
        return "#C74600"


def wrap_template(content_html: str, footer: str = "", *,
                  brand_name: str = "SuriRent",
                  brand_color: str = "#FF8A3D",
                  brand_color_dark: str | None = None,
                  logo_url: str = "") -> str:
    """Wrap a snippet in a white-label styled HTML email shell.

    Alle branding-elementen (brand-pil, header, footer, background-tint) worden
    dynamisch afgeleid uit `brand_name` + `brand_color`. Wanneer `logo_url`
    is opgegeven wordt daar een <img> voor gerenderd i.p.v. de brand-tekst.
    Callers die een `send_email` doen namens een klant moeten deze kwargs
    altijd vullen met de gegevens van het klantbedrijf — nooit SuriRent
    branding meesturen in tenant-mails.
    """
    dark = brand_color_dark or _darken_hex(brand_color, 0.6)
    brand_block = (
        f'<img src="{logo_url}" alt="{brand_name}" '
        f'style="max-height:56px;max-width:220px;display:inline-block;" />'
        if logo_url else
        f'<div class="brand">{brand_name}</div>'
    )
    footer_text = footer or f"Deze e-mail is automatisch verzonden door {brand_name}."
    return f"""<!DOCTYPE html>
<html lang="nl"><head><meta charset="utf-8" />
<title>{brand_name}</title>
<style>
  body {{ margin: 0; padding: 0; background: #F8FAFC; font-family: -apple-system, Segoe UI, Roboto, Arial, sans-serif; color: #0f172a; }}
  .container {{ max-width: 560px; margin: 0 auto; padding: 24px 16px; }}
  .card {{ background: #fff; border: 1px solid #e2e8f0; border-radius: 18px; padding: 28px; }}
  .brand {{ background: linear-gradient(135deg, {brand_color}, {dark}); color: #fff; border-radius: 14px; padding: 14px 18px; font-weight: 800; letter-spacing: 0.5px; display: inline-block; }}
  h1 {{ font-size: 22px; margin: 18px 0 4px; }}
  p {{ line-height: 1.55; font-size: 14px; color: #334155; }}
  .footer {{ text-align: center; color: #94a3b8; font-size: 11px; margin-top: 18px; line-height: 1.5; }}
  table.kv {{ width: 100%; border-collapse: collapse; margin-top: 8px; }}
  table.kv td {{ padding: 6px 0; border-bottom: 1px dashed #e2e8f0; font-size: 13px; }}
  table.kv td:first-child {{ color: #64748b; }}
  table.kv td:last-child {{ font-weight: 700; text-align: right; }}
</style></head>
<body><div class="container">
  <div class="card">
    {brand_block}
    {content_html}
  </div>
  <div class="footer">{footer_text}</div>
</div></body></html>"""
