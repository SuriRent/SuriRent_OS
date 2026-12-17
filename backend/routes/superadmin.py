"""Superadmin routes — SaaS-eigenaar endpoints voor multi-tenant beheer.

Eerste batch (incrementele refactor van server.py):
  GET  /superadmin/overview               — KPI dashboard data
  GET  /superadmin/online-status          — per-bedrijf live presence
  GET  /superadmin/subscription-invoices  — lijst SaaS-facturen
  GET  /superadmin/subscription-payments  — lijst ontvangen betalingen

Vervolg-batches kunnen dezelfde patroon volgen: overige /superadmin/*
routes uit server.py verplaatsen naar deze module.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
import io
import logging
from contextlib import AsyncExitStack
from html import escape
from pymongo.errors import DuplicateKeyError, PyMongoError

from . import _deps
from saas_invoicing import (
    append_company_invoice_charge,
    apply_scheduled_plan_change,
    company_plan_for_period,
    find_company_invoice_for_period,
    register_invoice_financial_activity,
    InvoiceOperationConflict,
    invoice_financial_operation,
)
from saas_billing_calendar import saas_invoice_overdue_at
from saas_invoice_access import invoice_payment_url

router = APIRouter()
logger = logging.getLogger(__name__)


async def _superadmin(request: Request) -> dict:
    """Runtime-resolved auth dep. `_deps.get_current_user` wordt door
    server.py bij startup gevuld — daarom hier gewrapd i.p.v. direct als
    Depends() bij de route-definitie."""
    user = await _deps.get_current_user(request)
    if not user or user.get("role") != "superadmin":
        raise HTTPException(status_code=403, detail="Alleen superadmin")
    return user


# =====================================================================
# GET /superadmin/overview — aggregate KPI dashboard
# =====================================================================


@router.get("/superadmin/overview")
async def superadmin_overview(user: dict = Depends(_superadmin)):
    """Aggregate metrics voor het SaaS dashboard, incl. online-count,
    ontvangen inkomsten per valuta en open facturen in de lopende maand."""
    db = _deps.db
    companies = await db.companies.find({}, {"_id": 0}).to_list(None)
    total = len(companies)
    trial = active = expired = cancelled = online_now = 0
    mrr_by_currency: dict[str, float] = {}
    active_plans: dict[str, int] = {}
    recent_companies = []
    for c in companies:
        s = await _deps.billing_summary(c)
        st = s["billing_status"]
        if st == "trial":
            trial += 1
        elif st == "active":
            active += 1
            plan_name = c.get("plan") or "Onbekend"
            active_plans[plan_name] = active_plans.get(plan_name, 0) + 1
            interval = (s.get("plan_interval") or "month").lower()
            if interval not in {"lifetime", "once"}:
                period_count = {"quarter": 3, "year": 12}.get(interval, 1)
                currency = (s.get("currency") or "SRD").upper()
                mrr_by_currency[currency] = mrr_by_currency.get(currency, 0.0) + (
                    float(s.get("monthly_amount") or 0) / period_count
                )
        elif st == "expired":
            expired += 1
        elif st == "cancelled":
            cancelled += 1
        if _deps.is_online(c.get("last_seen_at")):
            online_now += 1
        recent_companies.append({
            "id": c.get("id"), "name": c.get("name"), "slug": c.get("slug"),
            "plan": c.get("plan"), "billing_status": st,
            "access_restricted": s.get("access_restricted", False),
            "grace_days_left": s.get("grace_days_left", 0),
            "created_at": c.get("created_at"),
        })

    recent_companies.sort(key=lambda c: str(c.get("created_at") or ""), reverse=True)
    recent_companies = recent_companies[:5]
    recent_ids = [company["id"] for company in recent_companies if company.get("id")]
    if recent_ids:
        admins = await db.users.find(
            {"company_id": {"$in": recent_ids}, "role": {"$in": ["admin", "owner"]}},
            {"_id": 0, "company_id": 1, "name": 1, "created_at": 1},
        ).sort("created_at", 1).to_list(None)
        admins_by_company = {}
        for admin in admins:
            if admin.get("name"):
                admins_by_company.setdefault(admin["company_id"], admin["name"])
        for company in recent_companies:
            company["admin_name"] = admins_by_company.get(company.get("id"))

    paid_invoices = await db.subscription_invoices.count_documents({
        "status": "paid", "merged_into_invoice_id": {"$exists": False},
    })
    pending_ocr = await db.saas_payment_requests.count_documents({"status": "pending_approval"})
    open_invoices = await db.subscription_invoices.count_documents({"status": {"$in": ["open", "overdue"]}})
    overdue_invoices = await db.subscription_invoices.count_documents({"status": "overdue"})

    # Aggregeer ontvangen SaaS-inkomsten per valuta (Kas saldo hero).
    # Bron: `subscription_payments` — bevat alle ontvangen bedragen én
    # handmatige mutaties/refunds (positief = in, negatief = uit).
    total_received_by_currency: dict[str, float] = {}
    total_received_srd = 0.0
    now = _deps.now_utc()
    month_start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    months = []
    for offset in range(5, -1, -1):
        month_index = month_start.year * 12 + month_start.month - 1 - offset
        months.append({"month": f"{month_index // 12:04d}-{month_index % 12 + 1:02d}", "by_currency": {}})
    monthly_payments = {entry["month"]: entry["by_currency"] for entry in months}
    async for pmt in db.subscription_payments.find({}, {"_id": 0, "amount": 1, "currency": 1, "paid_at": 1}):
        cur = (pmt.get("currency") or "SRD").upper()
        amt = float(pmt.get("amount") or 0)
        total_received_by_currency[cur] = total_received_by_currency.get(cur, 0.0) + amt
        if cur == "SRD":
            total_received_srd += amt
        paid_at = pmt.get("paid_at")
        month = str(paid_at or "")[:7]
        if month in monthly_payments:
            bucket = monthly_payments[month]
            bucket[cur] = bucket.get(cur, 0.0) + amt

    # Open facturen in de lopende maand — per valuta + telling.
    if month_start.month == 12:
        month_end = month_start.replace(year=month_start.year + 1, month=1)
    else:
        month_end = month_start.replace(month=month_start.month + 1)
    current_month_open_by_currency: dict[str, float] = {}
    current_month_open_count = 0
    async for iv in db.subscription_invoices.find({
        "status": {"$in": ["open", "overdue"]},
        "created_at": {"$gte": _deps.iso(month_start), "$lt": _deps.iso(month_end)},
    }, {"_id": 0, "amount": 1, "currency": 1}):
        cur = (iv.get("currency") or "SRD").upper()
        amt = float(iv.get("amount") or 0)
        current_month_open_by_currency[cur] = current_month_open_by_currency.get(cur, 0.0) + amt
        current_month_open_count += 1

    outstanding_by_currency: dict[str, float] = {}
    outstanding_invoice_count = 0
    async for iv in db.subscription_invoices.find({
        "status": {"$in": ["open", "overdue"]},
        "merged_into_invoice_id": {"$exists": False},
    }, {"_id": 0, "amount": 1, "paid_amount": 1, "balance_due": 1, "currency": 1}):
        cur = (iv.get("currency") or "SRD").upper()
        balance = iv.get("balance_due")
        if balance is None:
            balance = float(iv.get("amount") or 0) - float(iv.get("paid_amount") or 0)
        outstanding_by_currency[cur] = outstanding_by_currency.get(cur, 0.0) + max(0, float(balance))
        outstanding_invoice_count += 1

    return {
        "companies_total": total,
        "trial": trial, "active": active, "expired": expired, "cancelled": cancelled,
        "online_now": online_now,
        "mrr": mrr_by_currency.get("SRD", 0), "currency": "SRD",
        "mrr_by_currency": mrr_by_currency,
        "paid_invoices": paid_invoices,
        "open_invoices": open_invoices,
        "overdue_invoices": overdue_invoices,
        "pending_ocr": pending_ocr,
        "total_received_srd": total_received_srd,
        "total_received_by_currency": total_received_by_currency,
        "current_month_open_count": current_month_open_count,
        "current_month_open_by_currency": current_month_open_by_currency,
        "monthly_payments": months,
        "active_plans": active_plans,
        "recent_companies": recent_companies,
        "outstanding_by_currency": outstanding_by_currency,
        "outstanding_invoice_count": outstanding_invoice_count,
    }


# =====================================================================
# GET /superadmin/online-status — per-bedrijf presence widget
# =====================================================================


@router.get("/superadmin/online-status")
async def superadmin_online_status(user: dict = Depends(_superadmin)):
    """Returns per-company online status: last_seen, online (bool), billing_status,
    plus een count van users gezien in de laatste 5 min."""
    db = _deps.db
    companies = await db.companies.find({}, {"_id": 0}).to_list(1000)
    threshold = _deps.now_utc().timestamp() - 300
    recent_user_counts: dict[str, int] = {}
    async for u in db.users.find(
        {"last_seen_at": {"$exists": True}, "company_id": {"$ne": None}},
        {"_id": 0, "company_id": 1, "last_seen_at": 1},
    ):
        try:
            ts = datetime.fromisoformat(str(u["last_seen_at"]).replace("Z", "+00:00")).timestamp()
            if ts >= threshold:
                cid = u.get("company_id")
                if cid:
                    recent_user_counts[cid] = recent_user_counts.get(cid, 0) + 1
        except Exception:
            continue

    rows = []
    for c in companies:
        last_seen = c.get("last_seen_at")
        s = await _deps.billing_summary(c)
        rows.append({
            "id": c.get("id"),
            "name": c.get("name"),
            "slug": c.get("slug"),
            "last_seen_at": last_seen,
            "online": _deps.is_online(last_seen),
            "active_users": recent_user_counts.get(c.get("id"), 0),
            "billing_status": s["billing_status"],
            "access_restricted": s.get("access_restricted", False),
            "grace_days_left": s.get("grace_days_left", 0),
            "plan": c.get("plan"),
            "trial_ends_at": c.get("trial_ends_at"),
            "monthly_amount": s.get("monthly_amount"),
            "currency": s.get("currency") or "SRD",
        })
    rows.sort(key=lambda r: (
        0 if r["online"] else 1,
        -(datetime.fromisoformat(str(r["last_seen_at"]).replace("Z", "+00:00")).timestamp()
           if r["last_seen_at"] else 0),
    ))
    return {
        "companies": rows,
        "total_online": sum(1 for r in rows if r["online"]),
        "threshold_seconds": 300,
        "checked_at": _deps.iso(_deps.now_utc()),
    }


# =====================================================================
# Subscription invoices — lijst + mark paid
# =====================================================================


@router.get("/superadmin/subscription-invoices")
async def list_subscription_invoices(user: dict = Depends(_superadmin)):
    docs = await _deps.db.subscription_invoices.find(
        {"merged_into_invoice_id": {"$exists": False},
         "status": {"$nin": ["merged", "superseded"]}}, {"_id": 0},
    ).sort("created_at", -1).to_list(500)
    invoice_ids = [invoice["id"] for invoice in docs]
    plans = await _deps.db.saas_payment_plans.find(
        {"invoice_id": {"$in": invoice_ids}}, {"_id": 0},
    ).to_list(1000)
    plans_by_invoice: dict[str, list[dict]] = {}
    for plan in plans:
        plans_by_invoice.setdefault(plan["invoice_id"], []).append(plan)
    for invoice in docs:
        invoice["payment_plans"] = plans_by_invoice.get(invoice["id"], [])
    return docs


@router.delete("/superadmin/subscription-invoices/{inv_id}")
async def delete_subscription_invoice(
    inv_id: str, user: dict = Depends(_superadmin), delete_payments: bool = False,
    delete_shared_payments: bool = False,
):
    db = _deps.db
    invoice = await db.subscription_invoices.find_one({"id": inv_id}, {"_id": 0})
    if not invoice:
        raise HTTPException(status_code=404, detail="Factuur niet gevonden")
    if invoice.get("merged_into_invoice_id"):
        raise HTTPException(status_code=409, detail="Deze factuur is samengevoegd met een andere factuur en kan niet afzonderlijk worden verwijderd")
    if delete_payments:
        try:
            return await _delete_invoice_with_payments(invoice, user, delete_shared_payments=delete_shared_payments)
        except InvoiceOperationConflict as exc:
            raise HTTPException(409, str(exc))
    if invoice.get("financial_activity"):
        raise HTTPException(status_code=409, detail="Verwijderen geblokkeerd: voor deze factuur is al een betaalpoging, pakketwijziging of betalingsregeling geregistreerd. Er is niets verwijderd.")
    references = {"$or": [{"invoice_id": inv_id}, {"invoice_ids": inv_id}]}
    blockers = [
        (db.subscription_payments, references, "gekoppelde betaalregistraties"),
        (db.saas_payment_requests, references, "gekoppelde betaalverzoeken"),
        (db.saas_payment_plans, {"$or": [
            {"invoice_id": inv_id}, {"source_invoice_id": inv_id}, {"invoice_ids": inv_id},
        ]}, "een gekoppelde betalingsregeling"),
        (db.saas_stripe_transactions, references, "een gekoppelde Stripe-transactie"),
        (db.saas_uni5pay_transactions, references, "een gekoppelde Uni5Pay-transactie"),
        (db.saas_mope_transactions, references, "een gekoppelde Mope-transactie"),
        (db.bank_statements, {"invoice_id": inv_id}, "een gekoppeld bankafschrift"),
        (db.companies, {"pending_invoice_id": inv_id}, "een nog niet afgehandelde registratie of pakketwijziging"),
        (db.subscription_invoices, {"merged_into_invoice_id": inv_id}, "gekoppelde samengevoegde facturen"),
    ]
    for collection, query, reason in blockers:
        if await collection.find_one(query, {"_id": 0, "id": 1}):
            raise HTTPException(
                status_code=409,
                detail=f"Verwijderen geblokkeerd: deze factuur heeft {reason}. Er is niets verwijderd.",
            )
    deleted = await db.subscription_invoices.find_one_and_delete({
        "id": inv_id, "status": invoice.get("status"), "amount": invoice.get("amount"),
        "paid_amount": invoice.get("paid_amount"), "charge_keys": invoice.get("charge_keys"),
        "financial_activity": {"$ne": True},
        "financial_operation_id": {"$exists": False},
    })
    if not deleted:
        raise HTTPException(status_code=409, detail="De factuur is ondertussen gewijzigd. Vernieuw het overzicht en probeer opnieuw.")
    await db.audit_log.insert_one({
        "id": _deps.new_id(), "type": "subscription_invoice_deleted",
        "actor": user.get("email"), "invoice_id": inv_id,
        "invoice_number": invoice.get("invoice_number"), "company_id": invoice.get("company_id"),
        "status": invoice.get("status"), "amount": invoice.get("amount"),
        "currency": invoice.get("currency"), "at": _deps.iso(_deps.now_utc()),
    })
    return {"ok": True, "invoice_id": inv_id}


async def _shared_saas_cleanup(db, invoice_ids: set[str], saved: dict) -> dict:
    provider_fields = [
        ("stripe", "saas_stripe_transactions", "payment_intent_id", "stripe_payment_intent_id"),
        ("uni5pay", "saas_uni5pay_transactions", "mcht_order_no", "uni5pay_order_no"),
        ("mope", "saas_mope_transactions", "payment_request_id", "mope_payment_request_id"),
    ]
    provider_ids = {field: set((saved.get("provider_ids") or {}).get(field) or []) for _, _, _, field in provider_fields}
    plan_ids = set(saved.get("plan_ids") or [])
    statement_ids = set(saved.get("statement_ids") or [])
    related_ids = set(saved.get("invoice_ids") or []) | invoice_ids
    references = [{"invoice_id": {"$in": sorted(invoice_ids)}}, {"invoice_ids": {"$in": sorted(invoice_ids)}}]
    collections = ["subscription_payments", "saas_payment_requests", "saas_payment_plans",
                   "saas_stripe_transactions", "saas_uni5pay_transactions", "saas_mope_transactions", "bank_statements"]
    while True:
        before = len(plan_ids) + len(statement_ids) + len(related_ids) + sum(map(len, provider_ids.values()))
        queries = {}
        for collection in collections:
            clauses = list(references)
            if collection == "bank_statements":
                clauses.append({"id": {"$in": sorted(statement_ids)}})
            elif collection == "saas_payment_plans":
                clauses.extend([{"source_invoice_id": {"$in": sorted(invoice_ids)}}, {"id": {"$in": sorted(plan_ids)}}])
            else:
                clauses.extend([{"plan_id": {"$in": sorted(plan_ids)}}, {"bank_statement_id": {"$in": sorted(statement_ids)}}])
                for provider, transaction_collection, transaction_field, payment_field in provider_fields:
                    values = sorted(provider_ids[payment_field])
                    clauses.append({payment_field: {"$in": values}})
                    if collection == transaction_collection:
                        clauses.append({transaction_field: {"$in": values}})
                    if collection == "subscription_payments":
                        clauses.append({"reference": {"$in": [f"{provider}:{value}" for value in values]}})
                    if collection == "saas_payment_requests":
                        clauses.append({"provider": provider, "provider_id": {"$in": values}})
            query = {"$or": clauses}
            queries[collection] = query
            records = await getattr(db, collection).find(query, {"_id": 0, "data_b64": 0}).to_list(None)
            for record in records:
                related_ids.update(record.get("invoice_ids") or [])
                related_ids.update((record.get("invoice_amounts") or {}).keys())
                related_ids.update(record[key] for key in ("invoice_id", "source_invoice_id") if record.get(key))
                if record.get("plan_id"):
                    plan_ids.add(record["plan_id"])
                if record.get("bank_statement_id"):
                    statement_ids.add(record["bank_statement_id"])
                if collection == "saas_payment_plans":
                    plan_ids.add(record["id"])
                if collection == "bank_statements":
                    statement_ids.add(record["id"])
                for provider, transaction_collection, transaction_field, payment_field in provider_fields:
                    if record.get(payment_field):
                        provider_ids[payment_field].add(record[payment_field])
                    if collection == transaction_collection and record.get(transaction_field):
                        provider_ids[payment_field].add(record[transaction_field])
                    if collection == "saas_payment_requests" and record.get("provider") == provider and record.get("provider_id"):
                        provider_ids[payment_field].add(record["provider_id"])
                    reference = str(record.get("reference") or "")
                    if collection == "subscription_payments" and reference.startswith(f"{provider}:") and len(reference) > len(provider) + 1:
                        provider_ids[payment_field].add(reference[len(provider) + 1:])
        if before == len(plan_ids) + len(statement_ids) + len(related_ids) + sum(map(len, provider_ids.values())):
            break
    legacy_terms = await db.subscription_invoices.find(
        {"saas_plan_id": {"$in": sorted(plan_ids)}}, {"_id": 0, "id": 1},
    ).to_list(None)
    related_ids.update(term["id"] for term in legacy_terms)
    return {
        "queries": queries,
        "seed": {"provider_ids": {field: sorted(values) for field, values in provider_ids.items()},
                 "plan_ids": sorted(plan_ids), "statement_ids": sorted(statement_ids), "invoice_ids": sorted(related_ids)},
    }


async def _delete_invoice_with_payments(invoice: dict, user: dict, *, delete_shared_payments: bool) -> dict:
    db = _deps.db
    invoice_ids = {invoice["id"]}
    while True:
        children = await db.subscription_invoices.find(
            {"merged_into_invoice_id": {"$in": list(invoice_ids)}}, {"_id": 0},
        ).to_list(None)
        if any(child.get("company_id") != invoice.get("company_id") for child in children):
            raise HTTPException(409, "De factuurhistorie verwijst naar een ander bedrijf. Er is niets verwijderd.")
        new_ids = {child["id"] for child in children} - invoice_ids
        if not new_ids:
            break
        invoice_ids.update(new_ids)

    async with AsyncExitStack() as operations:
        await operations.enter_async_context(invoice_financial_operation(db, list(invoice_ids), deleting=True))
        invoice = await db.subscription_invoices.find_one({"id": invoice["id"]}, {"_id": 0})
        ids = sorted(invoice_ids)
        references = {"$or": [{"invoice_id": {"$in": ids}}, {"invoice_ids": {"$in": ids}}]}
        plans_query = {"$or": [*references["$or"], {"source_invoice_id": {"$in": ids}}]}
        plans = await db.saas_payment_plans.find(plans_query, {"_id": 0}).to_list(None)
        plan_ids = [plan["id"] for plan in plans]
        payments_query = {"$or": [*references["$or"], {"plan_id": {"$in": plan_ids}}]}
        queries = {
            "subscription_payments": payments_query,
            "saas_payment_requests": payments_query,
            "saas_payment_plans": plans_query,
            "saas_stripe_transactions": references,
            "saas_uni5pay_transactions": references,
            "saas_mope_transactions": references,
        }
        statements = set()
        for collection, query in queries.items():
            records = await getattr(db, collection).find(query, {"_id": 0}).to_list(None)
            for record in records:
                linked = set(record.get("invoice_ids") or []) | set((record.get("invoice_amounts") or {}).keys())
                linked.update(record[key] for key in ("invoice_id", "source_invoice_id") if record.get(key))
                if linked - invoice_ids and not delete_shared_payments:
                    raise HTTPException(
                        409, "Deze betaling of regeling hoort ook bij andere facturen. "
                        "Die betaalgegevens kunnen niet met alleen deze factuur worden verwijderd. Er is niets verwijderd.",
                    )
                if record.get("bank_statement_id"):
                    statements.add(record["bank_statement_id"])
        if not delete_shared_payments and plan_ids and await db.subscription_invoices.find_one(
            {"saas_plan_id": {"$in": plan_ids}, "id": {"$nin": ids}}, {"_id": 0, "id": 1},
        ):
            raise HTTPException(409, "De betalingsregeling bevat ook andere facturen. Er is niets verwijderd.")
        bank_query = {"$or": [{"invoice_id": {"$in": ids}}, {"id": {"$in": sorted(statements)}}]}
        bank_records = await db.bank_statements.find(bank_query, {"_id": 0, "data_b64": 0}).to_list(None)
        if not delete_shared_payments and any(record.get("invoice_id") and record["invoice_id"] not in invoice_ids for record in bank_records):
            raise HTTPException(409, "Het bankafschrift hoort bij een andere factuur. Er is niets verwijderd.")
        statement_ids = [record["id"] for record in bank_records]
        for collection in ("subscription_payments", "saas_payment_requests", "payments"):
            shared = await getattr(db, collection).find(
                {"bank_statement_id": {"$in": statement_ids}}, {"_id": 0, "invoice_id": 1, "plan_id": 1},
            ).to_list(None)
            if not delete_shared_payments and any(record.get("invoice_id") not in invoice_ids and record.get("plan_id") not in plan_ids for record in shared):
                raise HTTPException(409, "Het bankafschrift is ook aan een andere betaling gekoppeld. Er is niets verwijderd.")
        shared_cleanup = None
        rental_statement_ids = set()
        if delete_shared_payments:
            locked_ids = set(invoice_ids)
            while True:
                shared_cleanup = await _shared_saas_cleanup(db, invoice_ids, invoice.get("deletion_cleanup") or {})
                related = await db.subscription_invoices.find(
                    {"id": {"$in": sorted(set(shared_cleanup["seed"]["invoice_ids"]) - locked_ids)}},
                    {"_id": 0, "id": 1},
                ).to_list(None)
                if not related:
                    break
                await operations.enter_async_context(invoice_financial_operation(db, [record["id"] for record in related], deleting=True))
                locked_ids.update(record["id"] for record in related)
            queries = dict(shared_cleanup["queries"])
            plan_ids = shared_cleanup["seed"]["plan_ids"]
            statement_ids = shared_cleanup["seed"]["statement_ids"]
            rental_payments = await db.payments.find(
                {"bank_statement_id": {"$in": statement_ids}}, {"_id": 0, "bank_statement_id": 1},
            ).to_list(None)
            rental_statement_ids.update(record["bank_statement_id"] for record in rental_payments)
            rental_statements = await db.bank_statements.find(
                {"id": {"$in": statement_ids}, "tenant_id": {"$exists": True}}, {"_id": 0, "id": 1},
            ).to_list(None)
            rental_statement_ids.update(record["id"] for record in rental_statements)
            bank_query = {"id": {"$in": sorted(set(statement_ids) - rental_statement_ids)}}
            queries.pop("bank_statements")
        audit_id = _deps.new_id()
        deleted_counts = {}
        try:
            await db.audit_log.insert_one({
                "id": audit_id, "type": "subscription_invoice_deletion_started",
                "actor": user.get("email"), "invoice_id": invoice["id"], "invoice_ids": ids,
                "invoice_number": invoice.get("invoice_number"), "company_id": invoice.get("company_id"),
                "status": invoice.get("status"), "amount": invoice.get("amount"),
                "currency": invoice.get("currency"), "delete_payments": True,
                "delete_shared_payments": delete_shared_payments,
                "affected_invoice_ids": shared_cleanup["seed"]["invoice_ids"] if shared_cleanup else ids,
                "at": _deps.iso(_deps.now_utc()),
            })
            await db.subscription_invoices.update_many(
                {"id": {"$in": ids}}, {"$set": {"deletion_pending": True}},
            )
            if shared_cleanup:
                await db.subscription_invoices.update_one(
                    {"id": invoice["id"]}, {"$set": {"deletion_cleanup": shared_cleanup["seed"]}},
                )
                await db.subscription_invoices.update_many(
                    {"id": {"$in": sorted(locked_ids - invoice_ids)}},
                    {"$set": {"financial_cleanup_pending": invoice["id"]}},
                )
            # Keep source references until their dependants are removed, so a failed cleanup can be retried.
            cleanup = {"bank_statements": bank_query, **queries}
            cleanup["saas_payment_plans"] = cleanup.pop("saas_payment_plans")
            for collection, query in cleanup.items():
                result = await getattr(db, collection).delete_many(query)
                deleted_counts[collection] = result.deleted_count
            if shared_cleanup:
                await db.subscription_invoices.update_many(
                    {"saas_plan_id": {"$in": plan_ids}, "id": {"$nin": ids}},
                    {"$unset": {"saas_plan_id": ""}},
                )
                await db.bank_statements.update_many(
                    {"id": {"$in": sorted(rental_statement_ids)}, "invoice_id": {"$in": ids}},
                    {"$unset": {"invoice_id": ""}},
                )
                await db.subscription_invoices.update_many(
                    {"financial_cleanup_pending": invoice["id"]},
                    {"$unset": {"financial_cleanup_pending": ""}},
                )
            await db.companies.update_many(
                {"pending_invoice_id": {"$in": ids}},
                {"$unset": {"pending_invoice_id": "", "pending_charge_key": "", "pending_plan": "",
                            "plan_change_requested_at": ""}},
            )
            children_deleted = await db.subscription_invoices.delete_many(
                {"id": {"$in": sorted(invoice_ids - {invoice["id"]})}},
            )
            result = await db.subscription_invoices.delete_one({"id": invoice["id"]})
            if result.deleted_count != 1:
                raise HTTPException(409, "De factuur is ondertussen gewijzigd. Vernieuw het overzicht.")
            deleted_counts["subscription_invoices"] = children_deleted.deleted_count + result.deleted_count
            await db.audit_log.update_one(
                {"id": audit_id},
                {"$set": {"type": "subscription_invoice_deleted", "deleted_counts": deleted_counts}},
            )
        except PyMongoError as exc:
            logger.exception("SaaS-factuur verwijderen niet voltooid: %s", invoice["id"])
            raise HTTPException(
                503, "De verwijdering kon niet volledig worden afgerond. Er kunnen al betaalgegevens verwijderd zijn. "
                "Vernieuw het overzicht en probeer opnieuw; een resterende factuur blijft geblokkeerd voor betaling.",
            ) from exc
        return {"ok": True, "invoice_id": invoice["id"], "deleted_counts": deleted_counts}


# =====================================================================
# Subscription payments — lijst
# =====================================================================


@router.get("/superadmin/subscription-payments")
async def list_subscription_payments(user: dict = Depends(_superadmin)):
    docs = await _deps.db.subscription_payments.find({}, {"_id": 0}).sort("paid_at", -1).to_list(500)
    return docs


# =====================================================================
# Handmatige factuur aanmaken (POST /superadmin/subscription-invoices)
# =====================================================================


class NewInvoiceIn(BaseModel):
    company_id: str
    amount: float = Field(..., gt=0)
    currency: Literal["SRD", "USD", "EUR"] = "SRD"
    plan: Optional[str] = None                     # bv "starter", "pro"
    period_start: Optional[str] = None             # ISO; monthly default = latest 28th cycle
    period_end: Optional[str] = None               # ISO; default based on plan interval
    note: Optional[str] = ""


@router.post("/superadmin/subscription-invoices")
async def create_subscription_invoice(body: NewInvoiceIn,
                                       user: dict = Depends(_superadmin)):
    db = _deps.db
    c = await db.companies.find_one({"id": body.company_id}, {"_id": 0})
    if not c:
        raise HTTPException(status_code=404, detail="Bedrijf niet gevonden")
    if c.get("trial_requires_consent") and not c.get("subscription_started_at"):
        raise HTTPException(status_code=409, detail="De eerste factuur wordt aangemaakt nadat de klant het abonnement bevestigt.")
    now = _deps.now_utc()
    plan_id = body.plan or c.get("plan", "starter")
    plan = await _deps.get_plan(plan_id)
    if not plan:
        raise HTTPException(status_code=400, detail=f"Onbekend pakket '{plan_id}'")
    monthly = str(plan.get("interval") or "month").lower() == "month"
    default_start = now
    if monthly:
        period = _deps.monthly_billing_period(now) if now.day < 28 else _deps.fixed_monthly_billing_period(now)
        default_start = period[0]
    try:
        requested_start = (
            datetime.fromisoformat(body.period_start.replace("Z", "+00:00"))
            if body.period_start else default_start
        )
    except ValueError:
        raise HTTPException(status_code=400, detail="Ongeldige startdatum voor de factuurperiode")
    period_start_dt = _deps.plan_period_start(plan, requested_start)
    period_start = _deps.iso(period_start_dt)
    default_period_end = _deps.plan_period_end(plan, period_start_dt)
    if str(plan.get("interval") or "month").lower() == "month":
        period_end = _deps.iso(default_period_end) if default_period_end else None
    else:
        period_end = body.period_end or (_deps.iso(default_period_end) if default_period_end else None)
    try:
        period_end_dt = (
            datetime.fromisoformat(period_end.replace("Z", "+00:00"))
            if period_end else None
        )
    except ValueError:
        raise HTTPException(status_code=400, detail="Ongeldige einddatum voor de factuurperiode")
    inv = {
        "id": _deps.new_id(),
        "company_id": body.company_id,
        "company_name": c.get("name", ""),
        "plan": plan_id,
        "amount": _deps.saas_invoice_amount(
            plan, float(body.amount), period_start_dt, period_end_dt,
        ),
        "currency": body.currency,
        "status": "open",
        "kind": "subscription",
        "period_start": period_start,
        "period_end": period_end,
        "due_date": _deps.saas_due_date(period_end_dt + timedelta(days=1) if monthly else now),
        "created_at": _deps.iso(now),
        "created_by": user.get("email", "superadmin"),
        "note": body.note or "",
        "manual": True,                             # zichtbaar in UI als 'Handmatig'
        **_deps.saas_invoice_cycle_fields(plan),
    }
    try:
        inv, created = await append_company_invoice_charge(
            db, inv, f"manual:{str(period_start)[:10]}",
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    if not created:
        inv["autopay_result"] = "already_exists"
        return inv
    from .saas_stripe import on_new_saas_invoice
    inv["autopay_result"] = await on_new_saas_invoice(inv)
    return inv


class CorrectInvoiceIn(BaseModel):
    expected_amount: float = Field(..., gt=0, allow_inf_nan=False)
    amount: float = Field(..., ge=0.01, allow_inf_nan=False)
    period_start: str
    reason: str = Field(..., min_length=3, max_length=500)


@router.patch("/superadmin/subscription-invoices/{inv_id}")
async def correct_subscription_invoice(
    inv_id: str, body: CorrectInvoiceIn, user: dict = Depends(_superadmin),
):
    db = _deps.db
    invoice = await db.subscription_invoices.find_one({"id": inv_id}, {"_id": 0})
    if not invoice:
        raise HTTPException(404, "Factuur niet gevonden")
    if (invoice.get("invoice_schema") != "period" or not invoice.get("manual")
            or invoice.get("kind") != "subscription"
            or invoice.get("status") not in {"open", "overdue"}
            or float(invoice.get("paid_amount") or 0) != 0
            or len(invoice.get("charge_history") or []) > 1):
        raise HTTPException(409, "Alleen een onbetaalde, afzonderlijke handmatige abonnementsfactuur kan worden gecorrigeerd.")
    if invoice["amount"] != body.expected_amount:
        raise HTTPException(409, "De factuur is ondertussen gewijzigd. Vernieuw het overzicht.")
    if not body.reason.strip():
        raise HTTPException(400, "Geef een reden voor de factuurcorrectie.")
    plan = await _deps.get_plan(invoice.get("plan"))
    if not plan or str(plan.get("interval") or "month").lower() != "month":
        raise HTTPException(400, "Deze correctie is alleen beschikbaar voor maandfacturen.")
    try:
        start = _deps.plan_period_start(plan, datetime.fromisoformat(body.period_start.replace("Z", "+00:00")))
    except ValueError:
        raise HTTPException(400, "Ongeldige startdatum voor de factuurperiode")
    end = _deps.plan_period_end(plan, start)
    now = _deps.now_utc()
    due_date = _deps.saas_due_date(end + timedelta(days=1))
    key = f"subscription:{start:%Y-%m}"
    if await db.subscription_invoices.find_one({
        "company_id": invoice["company_id"], "invoice_schema": "period",
        "charge_key": key, "id": {"$ne": inv_id},
    }):
        raise HTTPException(409, "Deze abonnementsmaand is al gefactureerd.")
    charge_key = f"manual:{start.date().isoformat()}"
    corrected = {
        "amount": round(body.amount, 2), "balance_due": round(body.amount, 2),
        "period_start": _deps.iso(start), "period_end": _deps.iso(end),
        "due_date": due_date, "charge_key": key, "charge_keys": [charge_key],
        "status": "overdue" if saas_invoice_overdue_at({"due_date": due_date}) <= now else "open",
    }
    entry = (invoice.get("charge_history") or [invoice])[0]
    corrected["charge_history"] = [{
        **entry, **{field: corrected[field] for field in ("amount", "period_start", "period_end", "due_date")},
        "charge_key": charge_key,
    }]
    correction = {
        "at": _deps.iso(now), "by": user.get("email"), "reason": body.reason,
        "before": {field: invoice.get(field) for field in corrected},
        "after": corrected,
    }
    try:
        async with invoice_financial_operation(db, [inv_id]):
            if await db.subscription_payments.find_one({
                "$or": [{"invoice_id": inv_id}, {"invoice_ids": inv_id}],
            }):
                raise HTTPException(409, "Voor deze factuur bestaat al een betalingsregistratie. Er is niets gecorrigeerd.")
            result = await db.subscription_invoices.update_one({
                "id": inv_id, "amount": body.expected_amount,
                "paid_amount": invoice.get("paid_amount", {"$exists": False}),
                "status": invoice["status"], "period_start": invoice.get("period_start"),
            }, {"$set": corrected, "$push": {"correction_history": correction}})
            if result.matched_count != 1:
                raise HTTPException(409, "De factuur is ondertussen gewijzigd of betaald. Er is niets gecorrigeerd.")
            await db.audit_log.insert_one({
                "id": _deps.new_id(), "type": "subscription_invoice_corrected",
                "invoice_id": inv_id, "company_id": invoice["company_id"], **correction,
            })
    except (InvoiceOperationConflict, DuplicateKeyError) as exc:
        raise HTTPException(409, "De factuur of abonnementsmaand wordt momenteel verwerkt. Vernieuw het overzicht.") from exc
    return await db.subscription_invoices.find_one({"id": inv_id}, {"_id": 0})


# =====================================================================
# SaaS auto-invoice tick (aangeroepen vanuit daily-billing loop in server.py)
# =====================================================================


async def saas_auto_invoice_tick() -> list[dict]:
    """Create monthly invoices on the 28th and preserve quarter/year intervals."""
    db = _deps.db
    now = _deps.now_utc()
    created: list[dict] = []
    cursor = db.companies.find(
        {"billing_status": {"$in": ["active", "expired"]}}, {"_id": 0},
    )
    async for c in cursor:
        c = await apply_scheduled_plan_change(db, c, now)
        if c.get("trial_requires_consent") and not c.get("subscription_started_at"):
            continue
        # Gebruik dezelfde plan-catalogus als pakkettenbeheer en registratie.
        plan_id = c.get("plan") or "starter"
        plan = await _deps.get_plan(plan_id)
        interval = str((plan or {}).get("interval") or "month").lower()
        expired = c.get("billing_status") == "expired"
        if expired and not c.get("subscription_started_at") and (interval != "month" or not c.get("trial_ends_at")):
            continue
        is_trial_expiry = expired and not c.get("subscription_renews_at") and not c.get("subscription_started_at")

        summary = await _deps.billing_summary(c)
        amount = float(summary.get("monthly_amount") or 0)
        currency = str(summary.get("currency") or (plan or {}).get("currency") or "SRD").upper()
        next_invoice_at = None
        if interval == "month" and is_trial_expiry:
            try:
                trial_ends_at = datetime.fromisoformat(
                    str(c["trial_ends_at"]).replace("Z", "+00:00"),
                )
                if trial_ends_at.tzinfo is None:
                    trial_ends_at = trial_ends_at.replace(tzinfo=timezone.utc)
            except (TypeError, ValueError):
                continue
            if trial_ends_at > now:
                continue
            period_start, period_end, next_invoice_at = _deps.first_monthly_invoice_after_trial(
                trial_ends_at,
            )
            due_date = _deps.saas_due_date(period_end + timedelta(days=1))
        elif interval == "month":
            renews_at_raw = c.get("subscription_renews_at")
            try:
                renews_at = datetime.fromisoformat(str(renews_at_raw).replace("Z", "+00:00"))
                if renews_at.tzinfo is None:
                    renews_at = renews_at.replace(tzinfo=timezone.utc)
            except (TypeError, ValueError):
                renews_at = None
            if renews_at is None or renews_at.day != 28:
                renews_at = _deps.fixed_monthly_invoice_date(now, include_current=True)
                await db.companies.update_one(
                    {"id": c["id"]},
                    {"$set": {"subscription_renews_at": _deps.iso(renews_at)}},
                )
            if renews_at > now:
                continue
            period_start, period_end = _deps.fixed_monthly_billing_period(renews_at)
            next_invoice_at = _deps.fixed_monthly_invoice_date(
                renews_at, include_current=False,
            )
            due_date = _deps.saas_due_date(period_end + timedelta(days=1))
        else:
            if expired and not c.get("subscription_started_at"):
                continue
            renews_at_raw = c.get("subscription_renews_at")
            if not renews_at_raw:
                continue
            try:
                renews_at = datetime.fromisoformat(str(renews_at_raw).replace("Z", "+00:00"))
                if renews_at.tzinfo is None:
                    renews_at = renews_at.replace(tzinfo=timezone.utc)
            except (TypeError, ValueError):
                continue
            if renews_at > now:
                continue
            period_start = _deps.plan_period_start(plan, renews_at)
            period_end = _deps.plan_period_end(plan, period_start)
            due_date = _deps.saas_due_date(now)
        billed_plan_id = company_plan_for_period(c, period_start)
        if billed_plan_id != plan_id:
            plan_id = billed_plan_id
            plan = await _deps.get_plan(plan_id)
            summary = await _deps.billing_summary({**c, "plan": plan_id})
            amount = float(summary.get("monthly_amount") or 0)
            currency = str(summary.get("currency") or plan.get("currency") or "SRD").upper()
        if amount <= 0:
            continue
        current_invoice = await find_company_invoice_for_period(
            db, c["id"], period_start, period_end, fully=interval == "month",
        )
        if current_invoice:
            if interval == "month" and next_invoice_at:
                await db.companies.update_one(
                    {"id": c["id"]},
                    {"$set": {"subscription_renews_at": _deps.iso(next_invoice_at)}},
                )
            continue
        cycle_fields = _deps.saas_invoice_cycle_fields(plan)
        if interval == "month":
            cycle_fields.update({
                "billing_cycle": "fixed_28_arrears",
                "next_invoice_at": _deps.iso(next_invoice_at),
            })
        inv = {
            "id": _deps.new_id(),
            "company_id": c["id"],
            "company_name": c.get("name", ""),
            "plan": plan_id,
            "amount": amount,
            "currency": currency,
            "status": "open",
            "kind": "subscription",
            "period_start": _deps.iso(period_start),
            "period_end": _deps.iso(period_end) if period_end else None,
            "due_date": due_date,
            "created_at": _deps.iso(now),
            "created_by": "auto_saas_invoice",
            "auto_generated": True,
            **cycle_fields,
        }
        try:
            inv, created_charge = await append_company_invoice_charge(
                db, inv, f"subscription:{_deps.iso(period_start)[:10]}",
            )
        except ValueError as exc:
            print(f"[saas-invoice] could not add charge for {c['id']}: {exc}")
            continue
        if interval == "month" and next_invoice_at:
            await db.companies.update_one(
                {"id": c["id"]},
                {"$set": {"subscription_renews_at": _deps.iso(next_invoice_at)}},
            )
        if not created_charge:
            continue
        try:
            from .saas_stripe import on_new_saas_invoice
            await on_new_saas_invoice(inv)
        except Exception as e:  # noqa: BLE001
            print(f"[saas-invoice] autopay/push hook faalde: {e}")
        else:
            if _deps.send_platform_sms and c.get("owner_email"):
                await _deps.send_platform_sms(
                    f"invoice-created:{inv['id']}", c["owner_email"], "Nieuwe abonnementsfactuur",
                    f"SuriRent: uw nieuwe abonnementsfactuur is beschikbaar. "
                    f"Bedrag: {currency} {amount:.2f}.",
                    company=c, invoice=inv, template_key="invoice_created",
                    template_values={"bedrag": f"{currency} {amount:.2f}"},
                )
        created.append({
            "invoice_id": inv["id"],
            "company_id": c["id"],
            "company_name": c.get("name", ""),
            "amount": amount,
            "currency": currency,
        })
    return created


@router.post("/superadmin/saas-auto-invoice/run")
async def run_saas_auto_invoice(user: dict = Depends(_superadmin)):
    """Handmatige trigger voor de SaaS auto-invoice cyclus."""
    created = await saas_auto_invoice_tick()
    return {"ok": True, "created": len(created), "invoices": created}


# =====================================================================
# SaaS Kasregister — companies overview voor de superadmin-kiosk
# =====================================================================


@router.get("/superadmin/kasregister")
async def superadmin_kasregister(user: dict = Depends(_superadmin)):
    """Kasregister view: per bedrijf de totale schuld, openstaande facturen,
    laatste betaling en betaalstatus. Optimaal voor het SaaS-kasregister
    (superadmin kiosk) waar de eigenaar snel per bedrijf kan zien wie moet
    betalen."""
    db = _deps.db
    companies = await db.companies.find({}, {"_id": 0}).to_list(1000)
    # Aggregeer facturen per company
    invoices_by_cid: dict[str, list[dict]] = {}
    async for inv in db.subscription_invoices.find(
        {"merged_into_invoice_id": {"$exists": False}}, {"_id": 0},
    ).sort("created_at", -1):
        invoices_by_cid.setdefault(inv["company_id"], []).append(inv)
    payments_by_cid: dict[str, list[dict]] = {}
    async for pmt in db.subscription_payments.find({}, {"_id": 0}).sort("paid_at", -1):
        if pmt.get("company_id"):
            payments_by_cid.setdefault(pmt["company_id"], []).append(pmt)

    now = _deps.now_utc()
    rows = []
    for c in companies:
        cid = c["id"]
        invs = invoices_by_cid.get(cid, [])
        pmts = payments_by_cid.get(cid, [])
        open_invs = [i for i in invs if i.get("status") in {"open", "overdue"}]
        overdue = 0
        outstanding_by_cur: dict[str, float] = {}
        for i in open_invs:
            cur = (i.get("currency") or "SRD").upper()
            balance_due = float(i.get("balance_due", float(i.get("amount") or 0) - float(i.get("paid_amount") or 0)))
            outstanding_by_cur[cur] = outstanding_by_cur.get(cur, 0.0) + balance_due
            try:
                overdue_at = saas_invoice_overdue_at(i)
                if overdue_at and overdue_at <= now:
                    overdue += 1
            except (TypeError, ValueError) as exc:
                print(f"[saas-invoice] invalid due date for {i.get('id')}: {exc}")
        last_pmt = pmts[0] if pmts else None
        summary = await _deps.billing_summary(c)
        # Bepaal status voor kasregister
        if overdue > 0:
            status = "overdue"
        elif len(open_invs) > 0:
            status = "open"
        elif summary["billing_status"] == "trial":
            status = "trial"
        elif summary["billing_status"] in {"expired", "past_due"} and not (
            c.get("trial_requires_consent") and not c.get("subscription_started_at")
        ):
            status = "overdue"
        elif not invs:
            status = "unbilled"
        else:
            status = "paid"
        rows.append({
            "id": cid,
            "name": c.get("name", ""),
            "slug": c.get("slug"),
            "plan": c.get("plan"),
            "billing_status": summary["billing_status"],
            "monthly_amount": summary.get("monthly_amount"),
            "currency": summary.get("currency") or "SRD",
            "plan_interval": summary.get("plan_interval") or "month",
            "open_count": len(open_invs),
            "overdue_count": overdue,
            "outstanding_by_currency": outstanding_by_cur,
            "paid_count": sum(1 for i in invs if i.get("status") == "paid"),
            "total_invoices": len(invs),
            "last_payment": last_pmt,
            "status": status,
            "subscription_renews_at": c.get("subscription_renews_at"),
        })
    # Sorteer: achterstand > open > betaald
    order = {"overdue": 0, "open": 1, "paid": 2}
    rows.sort(key=lambda r: (order.get(r["status"], 3), r["name"].lower()))
    return {
        "companies": rows,
        "checked_at": _deps.iso(now),
        "totals": {
            "overdue": sum(1 for r in rows if r["status"] == "overdue"),
            "open": sum(1 for r in rows if r["status"] == "open"),
            "paid": sum(1 for r in rows if r["status"] == "paid"),
            "trial": sum(1 for r in rows if r["status"] == "trial"),
            "unbilled": sum(1 for r in rows if r["status"] == "unbilled"),
        },
    }


# =====================================================================
# SaaS Betalingsregelingen (Payment Plans op SaaS-invoice niveau)
# =====================================================================


class SaasPlanIn(BaseModel):
    company_id: str
    invoice_id: Optional[str] = None    # optionele bron-factuur; zo niet -> vrij
    total_amount: float = Field(..., gt=0)
    currency: Literal["SRD", "USD", "EUR"] = "SRD"
    installments: int = Field(..., ge=2, le=24)
    interval_days: int = Field(30, ge=1, le=90)
    start_date: Optional[str] = None    # ISO; default = today
    note: Optional[str] = ""


@router.post("/superadmin/saas-payment-plans")
async def create_saas_payment_plan(body: SaasPlanIn,
                                    user: dict = Depends(_superadmin)):
    """Add a payment schedule to the selected invoice without merging other invoices."""
    db = _deps.db
    c = await db.companies.find_one({"id": body.company_id}, {"_id": 0})
    if not c:
        raise HTTPException(status_code=404, detail="Bedrijf niet gevonden")
    if c.get("trial_requires_consent") and not c.get("subscription_started_at") and not c.get("trial_consent"):
        raise HTTPException(status_code=409, detail="De klant moet eerst bevestigen dat het abonnement gewenst is.")
    if c.get("trial_requires_consent") and not c.get("subscription_started_at") and not body.invoice_id:
        raise HTTPException(status_code=409, detail="Kies de bevestigde abonnementsfactuur voor deze betalingsregeling.")
    source_invoice = None
    if body.invoice_id:
        source_invoice = await db.subscription_invoices.find_one(
            {"id": body.invoice_id, "company_id": body.company_id}, {"_id": 0},
        )
        if source_invoice and source_invoice.get("merged_into_invoice_id"):
            source_invoice = await db.subscription_invoices.find_one(
                {"id": source_invoice["merged_into_invoice_id"], "company_id": body.company_id},
                {"_id": 0},
            )
        if not source_invoice:
            raise HTTPException(status_code=404, detail="Bronfactuur niet gevonden voor dit bedrijf")
        if source_invoice.get("status") not in {"open", "overdue"}:
            raise HTTPException(status_code=409, detail="Alleen een open factuur kan worden omgezet naar een betalingsregeling")
        balance_due = float(source_invoice.get(
            "balance_due",
            float(source_invoice.get("amount") or 0) - float(source_invoice.get("paid_amount") or 0),
        ))
        if abs(balance_due - body.total_amount) > 0.005:
            raise HTTPException(status_code=400, detail=f"Het regelingbedrag moet overeenkomen met het openstaande saldo: {balance_due:.2f}")
        if (source_invoice.get("currency") or "SRD").upper() != body.currency:
            raise HTTPException(status_code=400, detail="De valuta van de regeling moet overeenkomen met de factuur")
        active_plans = await db.saas_payment_plans.find(
            {"invoice_id": source_invoice["id"]}, {"_id": 0, "schedule": 1},
        ).to_list(1000)
        if any(
            term.get("status") != "paid"
            and float(term.get("paid_amount") or 0) < float(term.get("amount") or 0)
            for plan in active_plans for term in (plan.get("schedule") or [])
        ):
            raise HTTPException(status_code=409, detail="Er staat al een open betalingsregeling op deze factuur")
    now = _deps.now_utc()
    start = datetime.fromisoformat(body.start_date) if body.start_date else now
    plan_id = _deps.new_id()
    per_amount = round(body.total_amount / body.installments, 2)
    if per_amount <= 0:
        raise HTTPException(status_code=400, detail="Het totaalbedrag is te laag om over termijnen te verdelen")
    # Correctie op laatste termijn zodat som = totaal
    amounts = [per_amount] * (body.installments - 1)
    amounts.append(round(body.total_amount - per_amount * (body.installments - 1), 2))

    schedule = []
    for i, amt in enumerate(amounts):
        due = start + timedelta(days=body.interval_days * i)
        schedule.append({
            "seq": i + 1,
            "amount": amt,
            "status": "open",
            "paid_amount": 0,
            "due_date": due.date().isoformat(),
            "period_end": _deps.iso(due + timedelta(days=body.interval_days)),
        })
    if source_invoice:
        invoice = source_invoice
    else:
        try:
            invoice, _ = await append_company_invoice_charge(db, {
                "id": _deps.new_id(),
                "company_id": body.company_id,
                "company_name": c.get("name", ""),
                "plan": c.get("plan"),
                "amount": body.total_amount,
                "currency": body.currency,
                "status": "open",
                "kind": "payment_plan",
                "period_start": _deps.iso(start),
                "period_end": _deps.iso(start + timedelta(days=body.interval_days * body.installments)),
                "due_date": schedule[0]["due_date"],
                "created_at": _deps.iso(now),
                "created_by": user.get("email", "superadmin"),
                "note": body.note or "",
            }, f"payment-plan:{plan_id}")
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc))

    plan_doc = {
        "id": plan_id,
        "company_id": body.company_id,
        "company_name": c.get("name", ""),
        "total_amount": body.total_amount,
        "currency": body.currency,
        "installments": body.installments,
        "interval_days": body.interval_days,
        "start_date": _deps.iso(start),
        "created_at": _deps.iso(now),
        "created_by": user.get("email", "superadmin"),
        "note": body.note or "",
        "source_invoice_id": invoice["id"] if source_invoice else None,
        "invoice_id": invoice["id"],
        "schedule": schedule,
    }
    try:
        async with invoice_financial_operation(db, [invoice["id"]]):
            await register_invoice_financial_activity(db, [invoice["id"]])
            await db.saas_payment_plans.insert_one(plan_doc)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    plan_doc.pop("_id", None)
    return {"plan": plan_doc, "invoices": schedule}


@router.get("/superadmin/saas-payment-plans")
async def list_saas_payment_plans(user: dict = Depends(_superadmin)):
    """Combineert echte plans + bedrijven met 2+ open facturen (implicit plans)."""
    db = _deps.db
    plans = await db.saas_payment_plans.find({}, {"_id": 0}).sort("created_at", -1).to_list(500)
    plan_ids = [p["id"] for p in plans]
    # Legacy term invoices are migrated into the schedule during startup consolidation.
    plan_map: dict[str, dict] = {p["id"]: {**p, "invoices": [], "paid": 0} for p in plans}
    for plan in plans:
        schedule = plan.get("schedule") or []
        plan_map[plan["id"]]["invoices"] = [
            {
                **term,
                "id": f"{plan['id']}:{term.get('seq')}",
                "installment_seq": term.get("seq"),
                "installment_total": plan.get("installments"),
                "currency": plan.get("currency"),
                "invoice_id": plan.get("invoice_id"),
            }
            for term in schedule
        ]
        plan_map[plan["id"]]["paid"] = sum(
            float(term.get("paid_amount") or 0) for term in schedule
        )
    return list(plan_map.values())


# Silence unused-import warnings (timedelta reserved voor toekomstige endpoints).
_ = timedelta
_ = Response
_ = io


# =====================================================================
# Kasregister — Detail per bedrijf (facturen + betaalhistorie)
# =====================================================================


@router.get("/superadmin/kasregister/{company_id}")
async def kasregister_detail(company_id: str, user: dict = Depends(_superadmin)):
    db = _deps.db
    c = await db.companies.find_one({"id": company_id}, {"_id": 0})
    if not c:
        raise HTTPException(status_code=404, detail="Bedrijf niet gevonden")
    invoices = await db.subscription_invoices.find(
        {"company_id": company_id, "merged_into_invoice_id": {"$exists": False},
         "status": {"$nin": ["merged", "superseded"]}}, {"_id": 0},
    ).sort("created_at", -1).to_list(500)
    payments = await db.subscription_payments.find(
        {"company_id": company_id, "merged_into_invoice_id": {"$exists": False}}, {"_id": 0},
    ).sort("paid_at", -1).to_list(500)
    plans = await db.saas_payment_plans.find(
        {"company_id": company_id}, {"_id": 0},
    ).sort("created_at", -1).to_list(100)
    summary = await _deps.billing_summary(c)

    outstanding: dict[str, float] = {}
    for iv in invoices:
        if iv.get("status") in {"paid", "superseded", "merged"}:
            continue
        cur = (iv.get("currency") or "SRD").upper()
        balance_due = float(iv.get("balance_due", float(iv.get("amount") or 0) - float(iv.get("paid_amount") or 0)))
        outstanding[cur] = outstanding.get(cur, 0.0) + balance_due
    return {
        "company": {
            "id": c["id"], "name": c.get("name"), "slug": c.get("slug"),
            "plan": c.get("plan"), "owner_email": c.get("owner_email"),
            "owner_name": c.get("owner_name"), "country": c.get("country"),
            "billing_status": summary["billing_status"],
            "monthly_amount": summary.get("monthly_amount"),
            "currency": summary.get("currency") or "SRD",
            "plan_interval": summary.get("plan_interval") or "month",
            "trial_ends_at": c.get("trial_ends_at"),
            "subscription_renews_at": c.get("subscription_renews_at"),
        },
        "invoices": invoices,
        "payments": payments,
        "plans": plans,
        "outstanding_by_currency": outstanding,
    }


# =====================================================================
# PDF factuur — download + versturen per e-mail
# =====================================================================


@router.get("/superadmin/subscription-invoices/{inv_id}/pdf")
async def download_invoice_pdf(inv_id: str, user: dict = Depends(_superadmin)):
    db = _deps.db
    inv = await db.subscription_invoices.find_one({"id": inv_id}, {"_id": 0})
    if not inv:
        raise HTTPException(status_code=404, detail="Factuur niet gevonden")
    c = await db.companies.find_one({"id": inv["company_id"]}, {"_id": 0}) or {}
    saas = await db.saas_settings.find_one({"id": "_saas_settings"}, {"_id": 0}) or {}
    from pdf_gen import saas_invoice_pdf
    pdf_bytes = saas_invoice_pdf(inv, c, saas.get("company_info") if saas else None)
    filename = f"factuur-{inv['id'][:8].upper()}.pdf"
    return StreamingResponse(
        io.BytesIO(pdf_bytes),
        media_type="application/pdf",
        headers={"Content-Disposition": f"inline; filename={filename}"},
    )


class EmailInvoiceIn(BaseModel):
    to_email: Optional[str] = None    # override; default = company.owner_email
    subject: Optional[str] = None
    body_html: Optional[str] = None


def _invoice_payment_button(invoice_id: str, company_id: str) -> str:
    payment_url = escape(invoice_payment_url(invoice_id, company_id), quote=True)
    return (
        f'<p style="margin:24px 0 10px;"><a href="{payment_url}" '
        'style="display:inline-block;background:#f75d19;color:#fff;padding:14px 23px;'
        'border-radius:10px;text-decoration:none;font-size:14px;font-weight:bold;">'
        "Betaal uw factuur &rarr;</a></p>"
        "<p>U kunt veilig betalen zonder in te loggen.</p>"
    )


@router.post("/superadmin/subscription-invoices/{inv_id}/email")
async def email_invoice(inv_id: str, body: EmailInvoiceIn,
                         user: dict = Depends(_superadmin)):
    db = _deps.db
    inv = await db.subscription_invoices.find_one({"id": inv_id}, {"_id": 0})
    if not inv:
        raise HTTPException(status_code=404, detail="Factuur niet gevonden")
    c = await db.companies.find_one({"id": inv["company_id"]}, {"_id": 0}) or {}
    to = body.to_email or c.get("owner_email")
    if not to:
        raise HTTPException(status_code=400, detail="Geen e-mailadres beschikbaar voor dit bedrijf")

    saas = await db.saas_settings.find_one({"id": "_saas_settings"}, {"_id": 0}) or {}
    from pdf_gen import saas_invoice_pdf
    pdf_bytes = saas_invoice_pdf(inv, c, saas.get("company_info") if saas else None)
    filename = f"factuur-{inv['id'][:8].upper()}.pdf"

    balance = inv.get("balance_due")
    if balance is None:
        balance = float(inv.get("amount") or 0) - float(inv.get("paid_amount") or 0)
    payable = (inv.get("status") not in {"paid", "superseded", "cancelled", "void", "merged", "archived"}
               and not inv.get("merged_into_invoice_id") and float(balance) > 0)
    subject = body.subject or f"SaaS Factuur {inv['id'][:8].upper()} — {c.get('name', '')}"
    body_html = body.body_html or (
        f"<p>Beste {c.get('owner_name') or 'beheerder'},</p>"
        f"<p>Bijgevoegd vindt u de factuur voor uw abonnement "
        f"<strong>{inv.get('plan', '')}</strong> ({inv.get('currency', 'SRD')} "
        f"{float(inv.get('amount') or 0):.2f}).</p>"
        + (f"<p>Gelieve dit bedrag uiterlijk op {inv.get('due_date') or 'de vermelde betaaldeadline'} te voldoen.</p>"
           if payable else "")
    )
    if payable:
        body_html += _invoice_payment_button(inv["id"], inv["company_id"])
    if not body.body_html:
        body_html += "<p>Met vriendelijke groet,<br/>Het SuriRent team</p>"

    ok = await _deps.saas_email(
        to_email=to, subject=subject, body_html=body_html,
        attachments=[(filename, pdf_bytes, "application/pdf")],
        customer=True,
    )
    # Registreer in email-log op de factuur
    await db.subscription_invoices.update_one(
        {"id": inv_id},
        {"$push": {"email_log": {
            "sent_to": to, "sent_at": _deps.iso(_deps.now_utc()),
            "ok": bool(ok), "sent_by": user.get("email", "superadmin"),
        }}},
    )
    if not ok:
        raise HTTPException(status_code=502, detail="E-mail kon niet verstuurd worden (SMTP faalde)")
    return {"ok": True, "sent_to": to}


# =====================================================================
# Betaal-herinneringen — 3 dagen na vervaldatum
# =====================================================================


async def check_invoice_reminders() -> list[dict]:
    """Stuur herinnering naar bedrijven van wie een factuur >=3 dagen
    vervallen is. Idempotent via `sent_invoice_reminders` collectie (dedup
    per factuur; mislukte verzendingen worden opnieuw geprobeerd."""
    db = _deps.db
    if db is None:
        return []
    now = _deps.now_utc()
    threshold = now - timedelta(days=3)
    sent: list[dict] = []

    cursor = db.subscription_invoices.find({
        "status": {"$in": ["open", "overdue"]},
    }, {"_id": 0})
    async for inv in cursor:
        due_raw = inv.get("due_date")
        due_display = None
        try:
            pe = saas_invoice_overdue_at(inv)
            if pe is None:
                continue
            if due_raw:
                due_display = datetime.fromisoformat(str(due_raw)[:10]).date()
            else:
                due_display = pe.date()
        except (TypeError, ValueError) as exc:
            print(f"[saas-invoice] invalid due date for {inv.get('id')}: {exc}")
            continue
        if pe <= now and inv.get("status") == "open":
            await db.subscription_invoices.update_one(
                {"id": inv["id"], "status": "open"},
                {"$set": {"status": "overdue"}},
            )
            inv["status"] = "overdue"
        if _deps.saas_email is None:
            continue
        if pe > threshold:
            continue  # nog niet vervallen genoeg

        # Alleen 1 herinnering per factuur (voor nu)
        marker = await db.sent_invoice_reminders.find_one({"invoice_id": inv["id"]}, {"_id": 0})
        if marker and marker.get("sent_ok"):
            continue

        c = await db.companies.find_one({"id": inv["company_id"]}, {"_id": 0})
        if not c or not c.get("owner_email"):
            continue

        balance = inv.get("balance_due")
        if balance is None:
            balance = float(inv.get("amount") or 0) - float(inv.get("paid_amount") or 0)
        balance = max(0, float(balance))
        if balance <= 0.005:
            continue
        try:
            payment_button = _invoice_payment_button(str(inv.get("id") or ""), c["id"])
        except (ValueError, RuntimeError):
            logger.exception("Betaallink voor factuur %s kon niet worden aangemaakt", inv.get("id"))
            continue
        days_overdue = max(1, int((now - pe).total_seconds() // 86400))
        subject = f"Herinnering: factuur {days_overdue} dagen vervallen"
        body_html = (
            f"<p>Beste {c.get('owner_name') or 'beheerder'},</p>"
            f"<p>Uw SaaS-factuur voor <strong>{c.get('name', '')}</strong> is "
            f"<strong>{days_overdue} dagen vervallen</strong>.</p>"
            f"<p>Openstaand bedrag: <strong>{inv.get('currency', 'SRD')} "
            f"{balance:.2f}</strong><br/>"
            f"Vervaldatum: {(due_display or pe.date()).strftime('%d-%m-%Y')}</p>"
            f"<p>Gelieve dit bedrag zo spoedig mogelijk te voldoen om onderbreking "
            f"te voorkomen.</p>"
            f"{payment_button}"
            f"<p>Met vriendelijke groet,<br/>Het SuriRent team</p>"
        )
        # Attach PDF factuur automatisch mee.
        try:
            saas = await db.saas_settings.find_one({"id": "_saas_settings"}, {"_id": 0}) or {}
            from pdf_gen import saas_invoice_pdf
            pdf_bytes = saas_invoice_pdf(inv, c, saas.get("company_info") if saas else None)
            attachments = [(f"factuur-{inv['id'][:8].upper()}.pdf", pdf_bytes, "application/pdf")]
        except Exception:
            attachments = None

        if _deps.send_platform_sms:
            await _deps.send_platform_sms(
                f"invoice-reminder:{inv['id']}", c["owner_email"], "Factuurherinnering",
                f"SuriRent: uw abonnementsfactuur is vervallen. "
                f"Openstaand: {inv.get('currency', 'SRD')} {balance:.2f}.",
                company=c, invoice=inv, template_key="invoice_reminder",
                template_values={"bedrag": f"{inv.get('currency', 'SRD')} {balance:.2f}"},
            )
        ok = await _deps.saas_email(
            to_email=c["owner_email"], subject=subject, body_html=body_html,
            attachments=attachments, customer=True,
        )
        reminder = {
            "invoice_id": inv["id"],
            "company_id": c["id"],
            "company_name": c.get("name", ""),
            "owner_email": c["owner_email"],
            "days_overdue": days_overdue,
            "sent_at": _deps.iso(now),
            "sent_ok": bool(ok),
        }
        if marker:
            await db.sent_invoice_reminders.update_one({"invoice_id": inv["id"]}, {"$set": reminder})
        else:
            await db.sent_invoice_reminders.insert_one(reminder)
        # Markeer factuur als overdue (voor UI)
        if inv.get("status") == "open":
            await db.subscription_invoices.update_one(
                {"id": inv["id"]},
                {"$set": {"status": "overdue"}},
            )
        sent.append({
            "invoice_id": inv["id"], "company_name": c.get("name", ""),
            "owner_email": c["owner_email"], "days_overdue": days_overdue,
            "sent_ok": bool(ok),
        })
    return sent


@router.post("/superadmin/invoice-reminders/run")
async def run_invoice_reminders(user: dict = Depends(_superadmin)):
    sent = await check_invoice_reminders()
    return {"ok": True, "count": len(sent), "sent": sent}
