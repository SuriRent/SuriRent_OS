"""Overdue installment selection and reservation for personal checkouts."""
from __future__ import annotations

import logging
from collections import defaultdict
from datetime import datetime, timezone

from fastapi import HTTPException

from . import _deps, company_mope as mope

log = logging.getLogger("uvicorn.error")


async def current_installments(link: dict):
    from .rent_checkout import _invoices

    ids = link["installment_ids"]
    installments = await _deps.db.payment_plan_installments.find(
        {"id": {"$in": ids}}, {"_id": 0},
    ).to_list(None)
    plans = await _deps.db.payment_plans.find({
        "id": {"$in": list({item["plan_id"] for item in installments})},
        "company_id": link["company_id"], "tenant_id": link["tenant_id"], "status": "active",
    }, {"_id": 0}).to_list(None)
    plans_by_id = {plan["id"]: plan for plan in plans
                   if (plan.get("currency") or "SRD") == link["currency"]}
    today = datetime.now(timezone.utc).date().isoformat()
    rows = []
    for item in installments:
        if (item.get("plan_id") not in plans_by_id or item.get("status") != "pending"
                or not item.get("due_date") or item["due_date"] >= today):
            continue
        cents = mope._amount_to_cents(item["amount"])
        if cents <= 0:
            raise HTTPException(409, "Een termijn heeft een ongeldig bedrag. Neem contact op met uw verhuurder.")
        rows.append({"id": item["id"], "plan_id": item["plan_id"], "sequence": item["sequence"],
                     "due_date": item["due_date"], "amount": cents / 100})
    rows.sort(key=lambda item: (item["due_date"], item["plan_id"], item["sequence"]))
    grouped = defaultdict(list)
    for row in rows:
        grouped[row["plan_id"]].append(row)
    if grouped and await _deps.db.payment_plan_installments.count_documents({
        "plan_id": {"$in": list(grouped)}, "status": "pending_payment",
    }):
        raise HTTPException(409, "Een betaling voor deze regeling wordt nog gecontroleerd door uw verhuurder.")
    seen_invoice_ids = set()
    for plan_id, items in grouped.items():
        invoice_ids = list(dict.fromkeys(plans_by_id[plan_id].get("invoice_ids") or []))
        if seen_invoice_ids.intersection(invoice_ids):
            raise HTTPException(409, "Deze regelingen delen een factuur en vereisen controle door uw verhuurder.")
        seen_invoice_ids.update(invoice_ids)
        if invoice_ids:
            raw = await _deps.db.invoices.find({
                "id": {"$in": invoice_ids}, "company_id": link["company_id"], "tenant_id": link["tenant_id"],
            }, {"_id": 0}).to_list(None)
            if len(raw) != len(invoice_ids) or any(row.get("paid_amount") is None for row in raw):
                raise HTTPException(409, "Het factuursaldo van deze regeling vereist controle door uw verhuurder.")
            invoices = await _invoices(invoice_ids, link["company_id"], link["tenant_id"])
            if any((row.get("currency") or "SRD") != link["currency"] for row in invoices):
                raise HTTPException(409, "De factuurvaluta van deze regeling vereist controle door uw verhuurder.")
            outstanding = sum(mope._amount_to_cents(row["remaining_amount"]) for row in invoices)
            if outstanding < sum(mope._amount_to_cents(row["amount"]) for row in items):
                raise HTTPException(409, "Het factuursaldo van deze regeling is gewijzigd. Neem contact op met uw verhuurder.")
    return rows, [plans_by_id[plan_id] for plan_id in sorted(grouped)]


async def send_automatic_installment_checkout(tenant: dict, company_id: str, currency: str,
                                              installment_ids: list[str], whatsapp_fallback: dict):
    from .rent_checkout import _deliver_checkout_sms, _methods

    if not await _methods(company_id, currency):
        return None
    if not installment_ids or len(installment_ids) > 60:
        log.warning("Geen automatische termijn-betaallink: controleer het aantal termijnen voor bedrijf %s", company_id)
        return None
    link = {"kind": "termijnen", "company_id": company_id, "tenant_id": tenant["id"],
            "currency": currency, "installment_ids": installment_ids, "invoice_ids": [],
            "invoice_snapshot": []}
    try:
        rows, _ = await current_installments(link)
    except HTTPException as error:
        log.warning("Geen automatische termijn-betaallink voor bedrijf %s: %s", company_id, error.detail)
        return None
    if not rows:
        return None
    link["amount_cents"] = sum(mope._amount_to_cents(row["amount"]) for row in rows)
    link["installment_snapshot"] = rows
    return await _deliver_checkout_sms(
        link, tenant, label="Achterstallige termijnen", purpose="Betalingsherinnering",
        max_segments=2, whatsapp_fallback=whatsapp_fallback,
    )


async def invoice_balances(link: dict, plans: list[dict]):
    ids = sorted({invoice_id for plan in plans for invoice_id in plan.get("invoice_ids") or []})
    if not ids:
        return []
    rows = await _deps.db.invoices.find({
        "id": {"$in": ids}, "company_id": link["company_id"], "tenant_id": link["tenant_id"],
    }, {"_id": 0}).to_list(None)
    if len(rows) != len(ids):
        raise HTTPException(409, "Een gekoppelde factuur is gewijzigd; controleer de betaling.")
    return sorted(
        [{key: row.get(key) for key in ("id", "amount", "amount_due", "paid_amount", "currency", "status", "archived")}
         for row in rows], key=lambda row: row["id"],
    )


async def cash_adjusted_invoice_ids(link: dict):
    plan_ids = {row["plan_id"] for row in link.get("installment_snapshot") or []}
    snapshots = link.get("installment_invoice_snapshot") or []
    invoice_ids = {row["id"] for row in snapshots}
    if not plan_ids or not invoice_ids:
        raise HTTPException(409, "Deze regeling heeft geen gekoppelde facturen en vereist controle voor handmatige registratie.")
    plans = await _deps.db.payment_plans.find({
        "id": {"$in": list(plan_ids)}, "company_id": link["company_id"], "tenant_id": link["tenant_id"],
        "payment_claim_id": link["id"],
    }, {"_id": 0}).to_list(None)
    original_plan_invoices = link.get("installment_plan_invoice_snapshot")
    if original_plan_invoices is None:
        raise HTTPException(
            409,
            "Dit oudere online termijnverzoek kan niet veilig met een handmatige betaling worden gecombineerd. "
            "Controleer eerst de online betaalstatus of annuleer het verzoek bij de provider.",
        )
    if len(plans) != len(plan_ids) or any(
        plan.get("payment_claim_state") == "review" or not plan.get("invoice_ids") for plan in plans
    ) or {invoice for plan in plans for invoice in plan["invoice_ids"]} != invoice_ids or (
        original_plan_invoices != [
            {"plan_id": plan["id"], "invoice_ids": sorted(plan["invoice_ids"])}
            for plan in sorted(plans, key=lambda row: row["id"])
        ]
    ):
        raise HTTPException(409, "De regeling is gewijzigd; de betaling vereist controle.")
    invoices = await _deps.db.invoices.find({
        "id": {"$in": list(invoice_ids)}, "company_id": link["company_id"], "tenant_id": link["tenant_id"],
        "rent_checkout_reservation": link["id"],
    }, {"_id": 0}).to_list(None)
    by_id = {row["id"]: row for row in invoices}
    if len(by_id) != len(invoice_ids) or any(
        any(by_id[row["id"]].get(key) != row.get(key) for key in ("amount", "amount_due", "currency", "archived"))
        or by_id[row["id"]].get("status") in {"archived", "cancelled", "void"}
        or by_id[row["id"]].get("paid_amount") is None
        for row in snapshots
    ):
        raise HTTPException(409, "De gekoppelde facturen zijn gewijzigd; de betaling vereist controle.")
    return sorted(invoice_ids)


async def reserve(link: dict, plans: list[dict]):
    core = _deps.plan_payment_core
    reserved_plans = []
    try:
        for plan in plans:
            await core["claim_payment"](plan, claim_id=link["id"])
            reserved_plans.append(plan)
        for plan in plans:
            for invoice_id in plan.get("invoice_ids") or []:
                reserved = await _deps.db.invoices.find_one_and_update({
                    "id": invoice_id, "company_id": link["company_id"], "tenant_id": link["tenant_id"],
                    "$or": [{"rent_checkout_reservation": {"$exists": False}},
                            {"rent_checkout_reservation": link["id"]}],
                }, {"$set": {"rent_checkout_reservation": link["id"]}})
                if not reserved:
                    raise HTTPException(409, "Er loopt al een betaling voor deze regeling. Betaal niet opnieuw.")
    except Exception:
        try:
            await _deps.db.invoices.update_many(
                {"company_id": link["company_id"], "rent_checkout_reservation": link["id"]},
                {"$unset": {"rent_checkout_reservation": ""}},
            )
            for plan in reserved_plans:
                await core["release_checkout_claim"](plan, link["id"])
        except Exception as error:
            log.exception("Vrijgeven termijnreservering mislukt: checkout %s", link["id"])
            raise HTTPException(502, "De betaling vereist controle. Betaal niet opnieuw.") from error
        raise


async def release(link: dict):
    plans = await _deps.db.payment_plans.find({
        "company_id": link["company_id"], "tenant_id": link["tenant_id"],
        "payment_claim_id": link["id"],
    }, {"_id": 0}).to_list(None)
    for plan in plans:
        await _deps.plan_payment_core["release_checkout_claim"](plan, link["id"])
    await _deps.db.invoices.update_many(
        {"company_id": link["company_id"], "rent_checkout_reservation": link["id"]},
        {"$unset": {"rent_checkout_reservation": ""}},
    )


async def book(link: dict, rows: list[dict], plans: list[dict]):
    grouped = defaultdict(list)
    for row in rows:
        grouped[row["plan_id"]].append(row)
    receipts = []
    for plan in plans:
        receipts.extend(await _deps.plan_payment_core["pay_claimed_installments"](
            plan, link["id"], grouped[plan["id"]], link["method"], link["provider_id"],
        ))
    if not receipts:
        raise HTTPException(409, "Geen termijnen geboekt; controleer de ontvangen betaling.")
    return {**receipts[0], "receipt_numbers": [receipt["receipt_number"] for receipt in receipts]}
