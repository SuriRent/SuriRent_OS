"""Company-scoped search for the kiosk's management records."""
import asyncio
import re

from fastapi import APIRouter, Depends, HTTPException, Query, Request

from utility_cash import VISIBLE_CASH

# Only fields shown in the corresponding management pages are searchable.
# Credentials, tokens, attachments and integration configuration are excluded.
SEARCH_TYPES = {
    "huurders": {
        "collection": "tenants", "label": "Huurders", "page": "huurders",
        "fields": ("name", "email", "phone", "id_number"),
        "title": ("name",), "secondary": ("email", "phone"), "joins": ("apartment",),
        "filter": {"status": {"$nin": ["archived", "deleting"]}},
    },
    "archiefhuurders": {
        "collection": "tenants", "label": "Gearchiveerde huurders", "page": "huurders",
        "fields": ("name", "email", "phone", "id_number", "archived_apartment_number"),
        "title": ("name",), "secondary": ("archived_apartment_number", "email"),
        "filter": {"status": {"$in": ["archived", "deleting"]}},
    },
    "huurdersnotities": {
        "collection": "tenant_notes", "label": "Huurdersnotities", "page": "huurders",
        "fields": ("text", "created_by", "created_at", "remind_at"),
        "title": (), "secondary": ("text", "created_at"), "joins": ("tenant",),
        "join_filter": {"_search_tenant_docs.0": {"$exists": True}},
    },
    "appartementen": {
        "collection": "apartments", "label": "Appartementen", "page": "appartementen",
        "fields": ("number", "address", "description"), "numbers": ("rent_amount",),
        "title": ("number",), "secondary": ("address",), "joins": ("tenant", "location"),
    },
    "locaties": {
        "collection": "locations", "label": "Locaties", "page": "locaties",
        "fields": ("name", "address"), "title": ("name",), "secondary": ("address",),
    },
    "facturen": {
        "collection": "invoices", "label": "Facturen", "page": "facturen",
        "fields": ("invoice_number", "description", "status", "currency"),
        "numbers": ("amount", "period_month", "period_year"),
        "title": ("invoice_number",), "secondary": ("description", "status"), "joins": ("tenant", "apartment"),
        "filter": {"archived": {"$ne": True}},
    },
    "archief_facturen": {
        "collection": "invoices", "label": "Gearchiveerde facturen", "page": "huurders",
        "fields": ("invoice_number", "status", "currency"),
        "numbers": ("amount", "amount_due", "paid_amount", "period_month", "period_year"),
        "title": ("invoice_number",), "secondary": ("status",), "joins": ("tenant",),
        "filter": {"archived": True}, "join_filter": {"_search_tenant_docs.status": "archived"},
    },
    "betalingen": {
        "collection": "payments", "label": "Betalingen", "page": "betalingen",
        "fields": ("receipt_number", "note", "category", "method", "received_by", "approved_by", "status", "currency"),
        "numbers": ("amount", "period_month", "period_year"),
        "title": ("receipt_number",), "secondary": ("note", "paid_at", "status"), "joins": ("tenant", "apartment"),
    },
    "contracten": {
        "collection": "contracts", "label": "Contracten", "page": "contracten",
        "fields": ("contract_number", "landlord", "terms", "status", "start_date", "end_date"),
        "numbers": ("deposit_amount",), "title": ("contract_number",),
        "secondary": ("start_date", "status"), "joins": ("tenant", "apartment"),
    },
    "regelingen": {
        "collection": "payment_plans", "label": "Betalingsregelingen", "page": "regelingen",
        "fields": ("tenant_name", "notes", "status", "currency"),
        "numbers": ("total_amount",), "title": ("tenant_name",),
        "secondary": ("notes", "status"), "joins": ("tenant",),
    },
    "borg": {
        "collection": "deposits", "label": "Borg", "page": "borg",
        "fields": ("receipt_no", "note", "refund_note", "status", "currency"),
        "numbers": ("amount", "refund_amount"), "title": ("receipt_no",),
        "secondary": ("note", "status"), "joins": ("tenant",),
    },
    "onderhoud": {
        "collection": "maintenance", "label": "Onderhoud", "page": "onderhoud",
        "fields": ("title", "description", "priority", "status", "currency"),
        "numbers": ("cost",), "title": ("title",), "secondary": ("description", "status"),
        "joins": ("apartment",),
    },
    "werknemers": {
        "collection": "employees", "label": "Werknemers", "page": "werknemers",
        "fields": ("name", "role", "app_role", "phone", "email", "currency"),
        "numbers": ("monthly_salary",), "title": ("name",), "secondary": ("role", "email"),
    },
    "loonstroken": {
        "collection": "salaries", "label": "Loonstroken", "page": "werknemers",
        "fields": ("note", "currency", "paid_at"), "numbers": ("gross", "advance", "deductions", "net", "period_month", "period_year"),
        "title": (), "secondary": ("note", "paid_at"), "joins": ("employee",),
    },
    "kasgeld": {
        "collection": "kasgeld", "label": "Kasgeldmutaties", "page": "kasgeld",
        "fields": ("description", "category", "type", "created_by_name", "currency", "entry_date"),
        "numbers": ("amount",), "title": ("description",), "secondary": ("entry_date", "category"),
        "filter": VISIBLE_CASH,
    },
    "sms": {
        "collection": "sms_history", "label": "SMS-status", "page": "sms",
        "fields": ("to", "purpose", "status", "created_at"), "title": ("purpose",),
        "secondary": ("to", "status", "created_at"), "roles": ("admin", "superadmin"),
    },
    "stroomapparaten": {
        "collection": "power_devices", "label": "Stroomapparaten", "page": "stroom",
        "fields": ("tuya_device_id", "created_at"), "title": ("tuya_device_id",),
        "secondary": ("created_at",), "joins": ("apartment",),
        "roles": ("admin", "owner", "superadmin"), "feature": "allow_power",
    },
    "stroomlog": {
        "collection": "power_log", "label": "Stroomgeschiedenis", "page": "stroom",
        "fields": ("action", "by", "reason", "at"), "title": ("action",),
        "secondary": ("reason", "at"), "joins": ("apartment",),
        "roles": ("admin", "owner", "superadmin"), "feature": "allow_power",
    },
}

BOOKKEEPER_TYPES = {"huurders", "archiefhuurders", "huurdersnotities", "facturen", "archief_facturen", "betalingen", "regelingen", "borg", "kasgeld"}
JOINS = {
    "tenant": ("tenants", "tenant_id", "name"),
    "apartment": ("apartments", "apartment_id", "number"),
    "location": ("locations", "location_id", "name"),
    "employee": ("employees", "employee_id", "name"),
}
PAGE_SIZE = 10


async def kiosk_identity(request, get_kiosk_session):
    kiosk_token = request.headers.get("x-kiosk-token")
    kiosk_scope = dict(request.scope)
    headers = [(key, value) for key, value in request.scope["headers"] if key.lower() != b"authorization"]
    if kiosk_token:
        headers.append((b"authorization", f"Bearer {kiosk_token}".encode("latin-1")))
    kiosk_scope["headers"] = headers
    return await get_kiosk_session(Request(kiosk_scope))


def allowed_types(user):
    if user.get("role") not in {"admin", "owner", "superadmin", "boekhouder"}:
        return []
    return [key for key, spec in SEARCH_TYPES.items()
            if (user["role"] != "boekhouder" or key in BOOKKEEPER_TYPES)
            and ("roles" not in spec or user["role"] in spec["roles"])]


def build_pipeline(spec, company_id, term, offset):
    regex = re.escape(term)
    pipeline = [{"$match": {"company_id": company_id, **spec.get("filter", {})}}]
    for join in spec.get("joins", ()):
        collection, local_field, label_field = JOINS[join]
        pipeline.append({"$lookup": {
            "from": collection, "let": {"ref": f"${local_field}"},
            "pipeline": [
                {"$match": {"company_id": company_id, "$expr": {"$and": [
                    {"$ne": ["$$ref", None]}, {"$eq": ["$id", "$$ref"]},
                ]}}},
                {"$project": {"_id": 0, label_field: 1, **({"status": 1} if join == "tenant" else {})}},
                {"$limit": 1},
            ],
            "as": f"_search_{join}_docs",
        }})
        pipeline.append({"$set": {f"_search_{join}": {"$arrayElemAt": [f"$_search_{join}_docs.{label_field}", 0]}}})
    if spec.get("join_filter"):
        pipeline.append({"$match": spec["join_filter"]})
    text_fields = list(spec["fields"]) + [f"_search_{name}" for name in spec.get("joins", ())]
    alternatives = [{field: {"$regex": regex, "$options": "i"}} for field in text_fields]
    alternatives += [{"$expr": {"$regexMatch": {
        "input": {"$convert": {"input": f"${field}", "to": "string", "onError": "", "onNull": ""}},
        "regex": regex, "options": "i",
    }}} for field in spec.get("numbers", ())]
    pipeline.extend([
        {"$match": {"$or": alternatives}},
        {"$sort": {"_id": -1}},
        {"$skip": offset},
        {"$limit": PAGE_SIZE + 1},
        {"$project": {**{field: 1 for field in set(text_fields + list(spec.get("numbers", ()))
                                                     + list(spec.get("secondary", ())) + ["id", "tenant_id"])},
                       "_id": 0}},
    ])
    return pipeline


def display_result(spec, doc, term):
    joined = [doc.get(f"_search_{join}") for join in spec.get("joins", ())]
    title = next((str(doc[field]) for field in spec["title"] if doc.get(field)), None)
    title = title or next((str(value) for value in joined if value), spec["label"].rstrip("s"))
    details = [str(value) for value in joined if value and str(value) != title]
    for field in spec.get("secondary", ()):
        value = doc.get(field)
        if value and str(value) != title and str(value) not in details:
            details.append(str(value))
    for field in (*spec["fields"], *spec.get("numbers", ())):
        value = doc.get(field)
        if value is not None and term.casefold() in str(value).casefold() and str(value) != title and str(value) not in details:
            details.append(str(value))
            break
    return {"id": doc.get("id"), "title": title, "detail": " · ".join(details), "page": spec["page"]}


async def search_group(db, company_id, key, term, offset):
    spec = SEARCH_TYPES[key]
    docs = await db[spec["collection"]].aggregate(
        build_pipeline(spec, company_id, term, offset), maxTimeMS=5000,
    ).to_list(PAGE_SIZE + 1)
    return {
        "key": key, "label": spec["label"], "offset": offset,
        "items": [display_result(spec, doc, term) for doc in docs[:PAGE_SIZE]],
        "has_more": len(docs) > PAGE_SIZE,
    }


def make_router(db, get_current_user, get_kiosk_identity, company_has_feature):
    router = APIRouter()

    @router.get("/kiosk-search")
    async def kiosk_search(
        request: Request,
        q: str = Query(..., min_length=2, max_length=100),
        category: str = "",
        offset: int = Query(0, ge=0),
        user=Depends(get_current_user),
    ):
        term = q.strip()
        if len(term) < 2:
            raise HTTPException(422, "Vul minstens twee tekens in")
        company_id = user.get("active_company_id")
        kiosk = await get_kiosk_identity(request)
        if not company_id or kiosk.get("company_id") != company_id:
            raise HTTPException(403, "De kiosk en beheersessie horen niet bij hetzelfde bedrijf")
        if user.get("staff") and (not user.get("kiosk_account_id") or user["kiosk_account_id"] != kiosk.get("account_id")):
            raise HTTPException(403, "De kiosk en medewerkersessie horen niet bij elkaar")
        allowed = allowed_types(user)
        if not allowed:
            raise HTTPException(403, "Onvoldoende rechten")
        features = {SEARCH_TYPES[key]["feature"] for key in allowed if SEARCH_TYPES[key].get("feature")}
        enabled = {feature: await company_has_feature(company_id, feature) for feature in features}
        allowed = [key for key in allowed if not SEARCH_TYPES[key].get("feature") or enabled[SEARCH_TYPES[key]["feature"]]]
        if category and category not in allowed:
            raise HTTPException(403, "Geen toegang tot deze zoekcategorie")
        if not category and offset:
            raise HTTPException(422, "Selecteer een categorie voor meer resultaten")
        keys = [category] if category else allowed
        groups = await asyncio.gather(*(search_group(db, company_id, key, term, offset) for key in keys))
        return {"groups": groups}

    return router
