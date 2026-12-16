"""Shared dependency-injection helpers voor route-modules.

Deze module wordt door server.py gevuld tijdens module-init (na de
declaratie van db, get_current_user, etc.). Route-modules importeren
hier vandaan i.p.v. uit server.py om circulaire imports te voorkomen.

Patroon:
    # in server.py, NA declaratie van db / get_current_user / etc:
    from routes import _deps
    _deps.db = db
    _deps.get_current_user = get_current_user
    _deps.get_kiosk_session = get_kiosk_session
    _deps.company_id_of = company_id_of
    _deps.scope = scope
    _deps.require_role = require_role
    _deps.saas_email = _saas_email
    _deps.iso = iso
    _deps.now_utc = now_utc
    _deps.new_id = new_id
"""

# Worden vanuit server.py gezet — placeholder Nones zodat IDE's de
# attribuut-toegang niet flaggen.
db = None
get_current_user = None
get_kiosk_session = None
get_tenant_session = None
company_id_of = None
scope = None
require_role = None       # server.require_role factory (role_or_roles -> Depends)
saas_email = None          # async (to_email, subject, body_html) -> bool
send_platform_sms = None
notify_superadmin_sms = None
iso = None                 # datetime → ISO-string helper
now_utc = None             # aware datetime.now(timezone.utc) helper
new_id = None              # nieuwe UUID string
public_url = None          # (path) -> absolute URL op het frontend-domein
billing_summary = None     # (company_doc) -> {billing_status, monthly_amount, currency, ...}
get_plan = None             # async (plan_id) -> plan_catalog entry
plan_period_end = None       # (plan_doc, start_datetime) -> datetime | None
plan_period_start = None     # (plan_doc, start_datetime) -> datetime
saas_invoice_amount = None   # (plan_doc, amount, period_start, period_end) -> float
saas_invoice_cycle_fields = None  # (plan_doc) -> invoice metadata
monthly_billing_period = None  # (issue_datetime) -> (period_start, period_end)
next_monthly_invoice_date = None  # (period_end) -> next invoice generation datetime
invoice_covers_period = None  # (invoice, period_start, period_end) -> bool
saas_due_date = None         # (invoice_issue_datetime) -> ISO YYYY-MM-DD
is_online = None           # (last_seen_iso, threshold_seconds=300) -> bool
activate_company_after_payment = None  # async (company_id, plan_in_payment=None)
send_saas_payment_email = None         # async (company, amount, currency, method, invoice_id)
get_eur_per_srd = None                 # async () -> {rate, source, fetched_at}
ensure_open_invoice = None
notify_company_admins = None           # async (company_id, title, body, data) -> int
notify_superadmins = None              # async (category, title, body, data) -> int
notify_kiosk_employees = None          # async (company_id, title, body, data, category) -> int
notify_tenant_power = None             # async (company_id, tenant_id, tekst) -> None             # async (company_doc, user_email) -> invoice
publish_power_cutoff_receipt = None    # async (company_id, receipt_data) -> None
get_overdue_tenants = None             # async (company_id) -> [{tenant_id, amounts, ...}]
require_plan_feature = None            # async (company_id, feature_key, feature_label) -> None
company_has_plan_feature = None         # async (company_id, feature_key) -> bool
enrich_rent_invoices = None
book_rent_checkout = None
book_debt_checkout = None
plan_payment_core = None
broadcast_company_event = None
send_company_sms = None
get_company_section = None
