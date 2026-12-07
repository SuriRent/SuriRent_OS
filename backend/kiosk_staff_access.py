"""Access boundaries for kiosk staff sessions."""

import re

from fastapi import HTTPException


_STAFF_OPERATIONAL_PREFIXES = (
    "/api/apartments", "/api/tenants", "/api/locations", "/api/contracts",
    "/api/invoices", "/api/payments", "/api/bank-statements",
    "/api/bank-reconciliation", "/api/payment-plans", "/api/deposits",
    "/api/maintenance", "/api/kasgeld", "/api/employees", "/api/salaries",
    "/api/salary-payouts", "/api/utility-orders", "/api/email", "/api/message", "/api/sms",
    "/api/rent-checkouts", "/api/power", "/api/shelly",
)
_STAFF_EXACT_PATHS = {
    "/api/auth/me", "/api/auth/admin-to-kiosk",
    "/api/admin/stats", "/api/admin/events", "/api/admin/nfc/pending",
    "/api/admin/kiosk-utility-amounts", "/api/admin/kiosk-utility-expenses",
    "/api/companies/me/branding", "/api/companies/me/portal-poster.pdf",
    "/api/settings",
}


def check_staff_path(path: str, method: str) -> None:
    if path == "/api/settings" and method != "GET":
        raise HTTPException(status_code=403, detail="Geen toegang tot instellingen")
    if path == "/api/companies/me/branding" and method != "GET":
        raise HTTPException(status_code=403, detail="Geen toegang tot instellingen")
    if (path == "/api/power/devices" and method == "POST"
            or re.fullmatch(r"/api/power/devices/[^/]+", path) and method == "DELETE"
            or re.fullmatch(r"/api/apartments/[^/]+/shelly", path) and method == "PUT"):
        raise HTTPException(status_code=403, detail="Geen toegang tot instellingen")
    if path == "/api/salary-payouts/settings" or path == "/api/power/config" or path.startswith("/api/power/config/"):
        raise HTTPException(status_code=403, detail="Geen toegang tot instellingen")
    if path in _STAFF_EXACT_PATHS or any(
        path == prefix or path.startswith(prefix + "/") for prefix in _STAFF_OPERATIONAL_PREFIXES
    ) or path.startswith("/api/admin/apartments/") or (
        path.startswith("/api/admin/tenants/") and path.endswith("/nfc-card")
    ):
        return
    raise HTTPException(status_code=403, detail="Geen toegang tot deze functie")


def check_staff_employee_change(user: dict, current: dict | None, body=None) -> None:
    if not user.get("staff"):
        return
    current_role = (current or {}).get("app_role") or "admin"
    requested_role = (getattr(body, "app_role", None) or current_role) if body else None
    if current is None and requested_role == "admin":
        raise HTTPException(status_code=403, detail="Alleen een beheerder kan beheerdersrechten toekennen")
    if current and current_role != "admin" and requested_role == "admin":
        raise HTTPException(status_code=403, detail="Alleen een beheerder kan beheerdersrechten toekennen")
    if current and current_role == "admin":
        if body is None or requested_role != "admin" or getattr(body, "password", None) or getattr(body, "pin", None):
            raise HTTPException(status_code=403, detail="Alleen een beheerder kan beheerdersrechten of inloggegevens wijzigen")
        if (getattr(body, "email", "") or "").strip().lower() != (current.get("email") or "").strip().lower() or getattr(body, "active", True) != current.get("active", True):
            raise HTTPException(status_code=403, detail="Alleen een beheerder kan beheerdersrechten of inloggegevens wijzigen")
