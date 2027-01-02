"""Payment Plans (Betalingsregelingen) — admin creates a multi-installment
plan for a tenant who has overdue invoices, tenant pays per termijn via
operator kiosk or huurder kiosk. We register this as a separate FastAPI
router and mount it from server.py.

Data model:
  payment_plans:
    id, company_id, tenant_id, tenant_name (snapshot),
    invoice_ids[], total_amount, currency,
    notes, status: 'active'|'completed'|'cancelled',
    created_by, created_at, completed_at, cancelled_at

  payment_plan_installments:
    id, plan_id, sequence (1-based), due_date (yyyy-mm-dd), amount,
    status: 'pending'|'paid'|'cancelled', paid_at, payment_id

Termijn-betaling registreert een normale Payment doc met category=
'betalingsregeling' + metadata.plan_id + metadata.installment_seq.
"""
import asyncio
import logging
import math
import payment_audit
from typing import List, Optional, Literal
from datetime import datetime, date as date_t, timedelta
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from pymongo.errors import DuplicateKeyError

log = logging.getLogger(__name__)


def _invoice_total(invoice: dict) -> float:
    total = invoice.get("amount_due")
    return float(total if total is not None else invoice.get("amount") or 0)


def make_router(db, helpers):
    """Return APIRouter wired to a Motor DB + helper functions imported
    from server.py. We pass helpers as a dict so we don't depend on
    circular imports.
    """
    new_id = helpers["new_id"]
    iso = helpers["iso"]
    now_utc = helpers["now_utc"]
    scope = helpers["scope"]
    company_id_of = helpers["company_id_of"]
    get_current_user = helpers["get_current_user"]
    require_role = helpers["require_role"]
    create_payment_plan_with_deposit_guard = helpers["create_payment_plan_with_deposit_guard"]

    router = APIRouter(prefix="/payment-plans", tags=["payment-plans"])

    # ---------- Pydantic schemas ----------
    class InstallmentIn(BaseModel):
        sequence: int = Field(ge=1)
        due_date: str  # yyyy-mm-dd
        amount: float = Field(gt=0)

    class PlanCreateIn(BaseModel):
        tenant_id: str
        invoice_ids: List[str] = Field(default_factory=list)
        total_amount: float = Field(gt=0)
        currency: str
        notes: Optional[str] = ""
        # Generator: óf installments expliciet meegeven (custom dates) óf
        # num_installments + start_date + frequency='monthly' (automatisch).
        installments: Optional[List[InstallmentIn]] = None
        num_installments: Optional[int] = None
        start_date: Optional[str] = None  # yyyy-mm-dd
        frequency: Optional[Literal["monthly", "custom"]] = "monthly"

    class InstallmentOut(BaseModel):
        sequence: int
        due_date: str
        amount: float
        status: str
        paid_at: Optional[str] = None
        payment_id: Optional[str] = None

    class PlanOut(BaseModel):
        id: str
        tenant_id: str
        tenant_name: Optional[str] = ""
        apartment_number: Optional[str] = ""
        invoice_ids: List[str] = []
        total_amount: float
        paid_amount: float = 0
        remaining_amount: float = 0
        currency: str
        status: str
        notes: Optional[str] = ""
        created_at: str
        completed_at: Optional[str] = None
        cancelled_at: Optional[str] = None
        installments: List[InstallmentOut] = []
        # Quick computed flags
        next_due_date: Optional[str] = None
        next_due_amount: Optional[float] = None
        overdue_count: int = 0
        # True wanneer de linked invoice minder open heeft dan de som van
        # openstaande termijnen — dan is remaining_amount al bijgesteld en
        # is next_due_amount evt. lager dan het geplande termijnbedrag.
        overpayment_adjustment: bool = False
        linked_invoice_open: Optional[float] = None

    class PaidIn(BaseModel):
        method: Literal["contant", "bank"] = "contant"
        note: Optional[str] = ""
        # Bedrag is optioneel — als leeg gebruiken we het installment-bedrag.
        amount: Optional[float] = None
        acknowledge_online_payment_risk: bool = False
        cash_request_id: Optional[str] = Field(default=None, min_length=16, max_length=128)

    # ---------- Helpers ----------
    def _add_months(d: date_t, months: int) -> date_t:
        # Eenvoudige maand-optelling met clip naar 28/29/30 wanneer doel
        # maand minder dagen heeft.
        y = d.year + (d.month - 1 + months) // 12
        m = (d.month - 1 + months) % 12 + 1
        last_day = [31, 29 if (y % 4 == 0 and (y % 100 != 0 or y % 400 == 0)) else 28,
                    31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]
        day = min(d.day, last_day)
        return date_t(y, m, day)

    def _round2(x: float) -> float:
        return round(float(x) + 1e-9, 2)

    async def _linked_invoice_open_sum(invoice_ids: list) -> float:
        """Som van openstaande (nog niet betaalde) bedragen op de gekoppelde
        facturen. Wordt gebruikt om plan.remaining_amount + next_due te
        cappen zodat de regeling nooit meer laat betalen dan er nog echt
        openstaat op de factuur (bv. wanneer buiten de regeling om al een
        extra deelbetaling is geregistreerd).
        """
        if not invoice_ids:
            return 0.0
        total = 0.0
        async for inv in db.invoices.find(
            {"id": {"$in": list(invoice_ids)}},
            {"_id": 0, "amount": 1, "amount_due": 1, "paid_amount": 1},
        ):
            amt = _invoice_total(inv)
            paid = float(inv.get("paid_amount") or 0)
            total += max(0.0, amt - paid)
        return round(total + 1e-9, 2)

    async def _prefetch_plans(plans: list) -> dict:
        """Batch-data voor _enrich_plan zodat een lijst geen N+1 queries doet."""
        tids = list({p["tenant_id"] for p in plans if p.get("tenant_id")})
        pids = [p["id"] for p in plans]
        iids = list({i for p in plans for i in (p.get("invoice_ids") or [])})
        tenants, insts, invs = await asyncio.gather(
            db.tenants.find({"id": {"$in": tids}}, {"_id": 0, "id": 1, "name": 1, "apartment_id": 1}).to_list(None),
            db.payment_plan_installments.find({"plan_id": {"$in": pids}}, {"_id": 0}).sort("sequence", 1).to_list(None),
            db.invoices.find({"id": {"$in": iids}}, {"_id": 0, "id": 1, "amount": 1, "amount_due": 1, "paid_amount": 1}).to_list(None),
        )
        aids = list({t["apartment_id"] for t in tenants if t.get("apartment_id")})
        apts = await db.apartments.find({"id": {"$in": aids}}, {"_id": 0, "id": 1, "number": 1}).to_list(None)
        by_plan: dict = {}
        for it in insts:
            by_plan.setdefault(it["plan_id"], []).append(it)
        return {"t": {t["id"]: t for t in tenants}, "a": {a["id"]: a for a in apts},
                "inst": by_plan, "inv": {i["id"]: i for i in invs}}

    async def _enrich_plan(plan: dict, pre: Optional[dict] = None) -> dict:
        # tenant + apartment naam ophalen voor UI gemak.
        tenant_name = plan.get("tenant_name") or ""
        apt_number = plan.get("apartment_number") or ""
        if plan.get("tenant_id") and not tenant_name:
            if pre is not None:
                t = pre["t"].get(plan["tenant_id"])
            else:
                t = await db.tenants.find_one({"id": plan["tenant_id"]}, {"_id": 0, "name": 1, "apartment_id": 1})
            if t:
                tenant_name = t.get("name") or ""
                if t.get("apartment_id"):
                    if pre is not None:
                        a = pre["a"].get(t["apartment_id"])
                    else:
                        a = await db.apartments.find_one({"id": t["apartment_id"]}, {"_id": 0, "number": 1})
                    if a:
                        apt_number = a.get("number") or ""
        installments = []
        if pre is not None:
            raw_insts = pre["inst"].get(plan["id"], [])
        else:
            raw_insts = await db.payment_plan_installments.find(
                {"plan_id": plan["id"]}, {"_id": 0}).sort("sequence", 1).to_list(None)
        for inst in raw_insts:
            installments.append({
                "sequence": inst.get("sequence"),
                "due_date": inst.get("due_date"),
                "amount": _round2(inst.get("amount", 0)),
                "status": inst.get("status", "pending"),
                "paid_at": inst.get("paid_at"),
                "payment_id": inst.get("payment_id"),
            })
        paid_amount = sum(i["amount"] for i in installments if i["status"] == "paid")
        installments_remaining = _round2(plan.get("total_amount", 0) - paid_amount)
        # Cap tegen wat er ECHT nog open staat op de gekoppelde factuur.
        if pre is not None:
            invoice_open = round(sum(max(0.0, _invoice_total(i) - float(i.get("paid_amount") or 0))
                                     for i in (pre["inv"].get(x) for x in set(plan.get("invoice_ids") or [])) if i) + 1e-9, 2)
        else:
            invoice_open = await _linked_invoice_open_sum(plan.get("invoice_ids") or [])
        # Als de plan-restant groter is dan wat er nog openstaat op de
        # factuur (bijv. omdat er buiten de regeling om al een deelbetaling
        # is gedaan), dan is de "echte" restant het factuur-openstaande.
        if plan.get("invoice_ids"):
            remaining = min(installments_remaining, invoice_open)
        else:
            remaining = installments_remaining
        remaining = _round2(remaining)
        overpayment_adjustment = _round2(installments_remaining - remaining) > 0.01
        # Next due + overdue count
        today = now_utc().date().isoformat()
        next_due = None
        next_due_amt = None
        overdue_count = 0
        for i in installments:
            if i["status"] != "pending":
                continue
            if i["due_date"] < today:
                overdue_count += 1
            if next_due is None:
                next_due = i["due_date"]
                # Cap volgende termijn-bedrag ook aan wat er nog echt open
                # staat op de factuur — zodat de UI en Markeer-betaald-flow
                # niet meer suggereren dan werkelijk verschuldigd is.
                if plan.get("invoice_ids"):
                    next_due_amt = _round2(min(i["amount"], max(0.0, remaining)))
                else:
                    next_due_amt = i["amount"]
        return {
            "id": plan["id"],
            "tenant_id": plan["tenant_id"],
            "tenant_name": tenant_name,
            "apartment_number": apt_number,
            "invoice_ids": plan.get("invoice_ids") or [],
            "total_amount": _round2(plan.get("total_amount", 0)),
            "paid_amount": _round2(paid_amount),
            "remaining_amount": remaining,
            "currency": plan.get("currency", "SRD"),
            "status": plan.get("status", "active"),
            "notes": plan.get("notes") or "",
            "created_at": plan.get("created_at"),
            "completed_at": plan.get("completed_at"),
            "cancelled_at": plan.get("cancelled_at"),
            "installments": installments,
            "next_due_date": next_due,
            "next_due_amount": next_due_amt,
            "overdue_count": overdue_count,
            "overpayment_adjustment": overpayment_adjustment,
            "linked_invoice_open": invoice_open,
        }

    # ---------- Endpoints ----------
    @router.post("", response_model=PlanOut)
    async def create_plan(body: PlanCreateIn, user=Depends(require_role("admin"))):
        cid = company_id_of(user)
        if not cid:
            raise HTTPException(status_code=400, detail="Geen bedrijfscontext")

        # Tenant validate
        tenant = await db.tenants.find_one({"id": body.tenant_id, "company_id": cid}, {"_id": 0})
        if not tenant:
            raise HTTPException(status_code=404, detail="Huurder niet gevonden")

        # Build installments
        installments: list = []
        if body.installments:
            # Custom — gebruiker bepaalt zelf data + bedragen
            for it in sorted(body.installments, key=lambda x: x.sequence):
                installments.append({
                    "sequence": it.sequence,
                    "due_date": it.due_date,
                    "amount": _round2(it.amount),
                    "status": "pending",
                })
        else:
            n = int(body.num_installments or 0)
            if n < 2:
                raise HTTPException(status_code=400, detail="Minimaal 2 termijnen of geef installments mee")
            start = body.start_date or now_utc().date().isoformat()
            try:
                start_d = date_t.fromisoformat(start)
            except ValueError:
                raise HTTPException(status_code=400, detail="Ongeldige startdatum (yyyy-mm-dd)")
            per = _round2(body.total_amount / n)
            # Laatste termijn vangt eventueel afrondingsverschil op
            running = 0.0
            for i in range(n):
                due = _add_months(start_d, i) if body.frequency == "monthly" else start_d + timedelta(days=30 * i)
                amt = per if i < n - 1 else _round2(body.total_amount - running)
                running += per
                installments.append({
                    "sequence": i + 1,
                    "due_date": due.isoformat(),
                    "amount": amt,
                    "status": "pending",
                })

        # Bedragen-totaal validate
        total_inst = _round2(sum(i["amount"] for i in installments))
        if abs(total_inst - _round2(body.total_amount)) > 0.05:
            raise HTTPException(status_code=400, detail=f"Som van termijnen ({total_inst}) komt niet overeen met totaal ({body.total_amount})")

        plan_id = new_id()
        now_iso = iso(now_utc())
        plan_doc = {
            "id": plan_id,
            "company_id": cid,
            "tenant_id": body.tenant_id,
            "tenant_name": tenant.get("name") or "",
            "invoice_ids": body.invoice_ids,
            "total_amount": _round2(body.total_amount),
            "currency": body.currency,
            "notes": body.notes or "",
            "status": "active",
            "created_by": user.get("id"),
            "created_at": now_iso,
        }
        installment_docs = [{
            "id": new_id(), "plan_id": plan_id, "company_id": cid, **it,
        } for it in installments]
        await create_payment_plan_with_deposit_guard(plan_doc, installment_docs)
        try:
            from routes import _deps as _pd
            await _pd.notify_kiosk_employees(
                cid, "Nieuwe betalingsregeling",
                f"{plan_doc['tenant_name'] or 'Huurder'} — {plan_doc['currency']} {plan_doc['total_amount']:,.2f}",
                {"kind": "payment_plan"}, "plans")
        except Exception as e:  # noqa: BLE001
            print(f"[push] plan employee notify failed: {e}")
        return await _enrich_plan(plan_doc)

    @router.get("", response_model=List[PlanOut])
    async def list_plans(status: Optional[str] = None, tenant_id: Optional[str] = None,
                         user=Depends(get_current_user)):
        q = {**scope(user)}
        if status:
            q["status"] = status
        if tenant_id:
            q["tenant_id"] = tenant_id
        plans = await db.payment_plans.find(q, {"_id": 0}).sort("created_at", -1).to_list(None if tenant_id else 2000)
        pre = await _prefetch_plans(plans)
        return [await _enrich_plan(p, pre) for p in plans]

    @router.get("/{plan_id}", response_model=PlanOut)
    async def get_plan(plan_id: str, user=Depends(get_current_user)):
        p = await db.payment_plans.find_one({"id": plan_id, **scope(user)}, {"_id": 0})
        if not p:
            raise HTTPException(status_code=404, detail="Regeling niet gevonden")
        return await _enrich_plan(p)

    @router.post("/{plan_id}/cancel", response_model=PlanOut)
    async def cancel_plan(plan_id: str, user=Depends(require_role("admin"))):
        p = await db.payment_plans.find_one({"id": plan_id, **scope(user)}, {"_id": 0})
        if not p:
            raise HTTPException(status_code=404, detail="Regeling niet gevonden")
        if p.get("status") != "active":
            raise HTTPException(status_code=400, detail="Regeling is niet actief")
        cancelled = await db.payment_plans.find_one_and_update(
            {"id": plan_id, **scope(user), "status": "active",
             "payment_claim_id": {"$exists": False}},
            {"$set": {"status": "cancelled", "cancelled_at": iso(now_utc())}}
        )
        if not cancelled:
            raise HTTPException(status_code=409, detail="Deze regeling wordt momenteel verwerkt. Probeer niet opnieuw te betalen.")
        # Bestaande PENDING termijnen markeren als cancelled
        await db.payment_plan_installments.update_many(
            {"plan_id": plan_id, "status": "pending"},
            {"$set": {"status": "cancelled"}},
        )
        p = await db.payment_plans.find_one({"id": plan_id}, {"_id": 0})
        return await _enrich_plan(p)

    # Stand-alone core (gedeeld met tenant-portal & kiosk via server.py)
    core = _build_pay_core(db, helpers)
    _enrich_plan = core["enrich_plan"]  # noqa: F811 — vervangt lokaal _enrich_plan

    @router.post("/{plan_id}/installments/{seq}/pay", response_model=PlanOut)
    async def pay_installment(plan_id: str, seq: int, body: PaidIn,
                              user=Depends(require_role("admin"))):
        plan = await db.payment_plans.find_one({"id": plan_id, **scope(user)}, {"_id": 0})
        if not plan:
            raise HTTPException(status_code=404, detail="Regeling niet gevonden")
        from routes.rent_checkout import cash_installment_checkout_claim
        async with cash_installment_checkout_claim(body, plan, user.get("id") or user.get("sub")) as link:
            if link:
                return await core["pay_checkout_cash"](
                    plan, seq, link["id"], body.cash_request_id if body.method == "contant" else None,
                    method=body.method, amount=body.amount, note=body.note or "",
                    received_by=user.get("name") or "", approved_by_label=user.get("name") or "",
                )
            return await core["pay_installment_for"](
                plan, seq,
                method=body.method, amount=body.amount, note=body.note or "",
                received_by=user.get("name") or "",
                approved_by_label=user.get("name") or "",
                status="approved",
                cash_request_id=body.cash_request_id if body.method == "contant" else None,
            )

    return router


def _build_pay_core(db, helpers):
    """Stand-alone helper builder — returned by `make_payment_plan_helpers`
    zodat server.py een gedeelde core kan hergebruiken voor tenant-portal en
    kiosk endpoints zonder dat we de admin-route deps verstoren.
    """
    new_id = helpers["new_id"]
    iso = helpers["iso"]
    now_utc = helpers["now_utc"]
    next_receipt_number = helpers["next_receipt_number"]
    # Optioneel: allocator-callback om termijnbetaling op de gelinkte
    # facturen toe te passen. Server.py geeft `_allocate_payment_to_invoices`
    # door bij init zodat partial-betalingen ook hier de factuur bijwerken.
    allocate_to_invoices = helpers.get("allocate_to_invoices")
    notify_tenant_paid = helpers.get("notify_tenant_paid")
    sync_invoice = helpers.get("sync_plan_invoice")

    def _round2(x): return round(float(x) + 1e-9, 2)

    async def _linked_invoice_open_sum(invoice_ids: list) -> float:
        if not invoice_ids:
            return 0.0
        total = 0.0
        async for inv in db.invoices.find(
            {"id": {"$in": list(invoice_ids)}},
            {"_id": 0, "amount": 1, "amount_due": 1, "paid_amount": 1},
        ):
            amt = _invoice_total(inv)
            paid = float(inv.get("paid_amount") or 0)
            total += max(0.0, amt - paid)
        return round(total + 1e-9, 2)

    async def enrich_plan(plan: dict, pre: Optional[dict] = None) -> dict:
        # `pre` = batch-data uit _prefetch_plans (lijst-endpoint, geen N+1).
        tenant_name = plan.get("tenant_name") or ""
        apt_number = ""
        if pre is not None:
            t = pre["t"].get(plan.get("tenant_id"))
        else:
            t = await db.tenants.find_one(
                {"id": plan.get("tenant_id")}, {"_id": 0, "name": 1, "apartment_id": 1}
            ) if plan.get("tenant_id") else None
        if t:
            tenant_name = tenant_name or (t.get("name") or "")
            if t.get("apartment_id"):
                if pre is not None:
                    a = pre["a"].get(t["apartment_id"])
                else:
                    a = await db.apartments.find_one({"id": t["apartment_id"]}, {"_id": 0, "number": 1})
                if a:
                    apt_number = a.get("number") or ""
        installments = []
        if pre is not None:
            raw_insts = pre["inst"].get(plan["id"], [])
        else:
            raw_insts = await db.payment_plan_installments.find(
                {"plan_id": plan["id"]}, {"_id": 0}).sort("sequence", 1).to_list(None)
        for inst in raw_insts:
            installments.append({
                "sequence": inst.get("sequence"),
                "due_date": inst.get("due_date"),
                "amount": _round2(inst.get("amount", 0)),
                "status": inst.get("status", "pending"),
                "paid_at": inst.get("paid_at"),
                "payment_id": inst.get("payment_id"),
            })
        paid_amount = sum(i["amount"] for i in installments if i["status"] == "paid")
        installments_remaining = _round2(plan.get("total_amount", 0) - paid_amount)
        if pre is not None:
            invoice_open = round(sum(max(0.0, _invoice_total(i) - float(i.get("paid_amount") or 0))
                                     for i in (pre["inv"].get(x) for x in set(plan.get("invoice_ids") or [])) if i) + 1e-9, 2)
        else:
            invoice_open = await _linked_invoice_open_sum(plan.get("invoice_ids") or [])
        if plan.get("invoice_ids"):
            remaining = _round2(min(installments_remaining, invoice_open))
        else:
            remaining = installments_remaining
        overpayment_adjustment = _round2(installments_remaining - remaining) > 0.01
        today = now_utc().date().isoformat()
        next_due, next_due_amt, overdue_count = None, None, 0
        for i in installments:
            if i["status"] != "pending":
                continue
            if i["due_date"] < today:
                overdue_count += 1
            if next_due is None:
                next_due = i["due_date"]
                if plan.get("invoice_ids"):
                    next_due_amt = _round2(min(i["amount"], max(0.0, remaining)))
                else:
                    next_due_amt = i["amount"]
        return {
            "id": plan["id"],
            "tenant_id": plan["tenant_id"],
            "tenant_name": tenant_name,
            "apartment_number": apt_number,
            "invoice_ids": plan.get("invoice_ids") or [],
            "total_amount": _round2(plan.get("total_amount", 0)),
            "paid_amount": _round2(paid_amount),
            "remaining_amount": remaining,
            "currency": plan.get("currency", "SRD"),
            "status": plan.get("status", "active"),
            "notes": plan.get("notes") or "",
            "created_at": plan.get("created_at"),
            "completed_at": plan.get("completed_at"),
            "cancelled_at": plan.get("cancelled_at"),
            "installments": installments,
            "next_due_date": next_due,
            "next_due_amount": next_due_amt,
            "overdue_count": overdue_count,
            "overpayment_adjustment": overpayment_adjustment,
            "linked_invoice_open": invoice_open,
        }

    async def _pay_installment_claimed(
        plan: dict, seq: int,
        *, method: str = "contant", amount=None, note: str = "",
        mope_payment_request_id: Optional[str] = None,
        uni5pay_transaction_id: Optional[str] = None,
        stripe_payment_intent_id: Optional[str] = None,
        received_by: str = "", approved_by_label: str = "",
        status: str = "approved", kiosk_employee_id=None, kiosk_employee_name=None,
        claim_id: str, expected_amount: Optional[float] = None, cash_request_id: Optional[str] = None,
    ) -> dict:
        if plan.get("status") != "active":
            from fastapi import HTTPException
            raise HTTPException(status_code=400, detail="Regeling is niet actief")
        inst = await db.payment_plan_installments.find_one(
            {"plan_id": plan["id"], "sequence": seq}, {"_id": 0}
        )
        if not inst:
            from fastapi import HTTPException
            raise HTTPException(status_code=404, detail="Termijn niet gevonden")
        if inst.get("status") != "pending":
            from fastapi import HTTPException
            raise HTTPException(status_code=409, detail="Termijn is al betaald of wordt verwerkt")

        # Cap het bedrag aan wat er nog ECHT openstaat op de gekoppelde
        # facturen. Voorkomt over-betaling wanneer buiten de regeling om al
        # een deelbetaling is gedaan.
        raw_amt = _round2(amount if amount is not None else inst["amount"])
        if expected_amount is not None and _round2(inst.get("amount") or 0) != _round2(expected_amount):
            from fastapi import HTTPException
            raise HTTPException(status_code=409, detail="Het termijnbedrag is gewijzigd; controleer de betaling.")
        invoice_open = 0.0
        if plan.get("invoice_ids"):
            if not allocate_to_invoices and status == "approved":
                from fastapi import HTTPException
                raise HTTPException(status_code=503, detail="Factuurtoewijzing is niet beschikbaar.")
            invoice_open = await _linked_invoice_open_sum(plan.get("invoice_ids") or [])
            if invoice_open <= 0.01:
                from fastapi import HTTPException
                raise HTTPException(
                    status_code=400,
                    detail="Gekoppelde factuur is al volledig betaald — regeling wordt afgesloten.",
                )
            amt = _round2(min(raw_amt, invoice_open))
        else:
            amt = raw_amt
        if expected_amount is not None and amt != _round2(expected_amount):
            from fastapi import HTTPException
            raise HTTPException(status_code=409, detail="Het openstaande factuurbedrag is gewijzigd; controleer de betaling.")
        receipt = await next_receipt_number()
        cid = plan.get("company_id")
        company = await db.companies.find_one({"id": cid}, {"_id": 0, "name": 1}) or {}
        tenant = await db.tenants.find_one(
            {"id": plan["tenant_id"]}, {"_id": 0, "name": 1, "apartment_id": 1}
        ) or {}
        now_iso = iso(now_utc())
        payment_doc = {
            "id": new_id(),
            "company_id": cid,
            "tenant_id": plan["tenant_id"],
            "apartment_id": tenant.get("apartment_id"),
            "amount": amt,
            "currency": plan.get("currency", "SRD"),
            "category": "betalingsregeling",
            "method": method,
            "mope_payment_request_id": mope_payment_request_id,
            "uni5pay_transaction_id": uni5pay_transaction_id,
            "stripe_payment_intent_id": stripe_payment_intent_id,
            "status": "allocation_review" if status == "approved" else status,
            "paid_at": now_iso,
            "receipt_number": receipt,
            "note": (note or "") + f" — Betalingsregeling termijn {seq}/{plan['id'][:8]}",
            "approved_by": approved_by_label or company.get("name") or "Beheerder",
            "received_by": received_by or tenant.get("name") or "",
            "kiosk_employee_id": kiosk_employee_id,
            "kiosk_employee_name": kiosk_employee_name,
            "metadata": {
                "plan_id": plan["id"],
                "installment_seq": seq,
            },
            "payment_claim_id": claim_id,
            "plan_items": [{"plan_id": plan["id"], "sequence": seq}],
        }
        if cash_request_id:
            payment_doc["cash_request_id"] = cash_request_id
        claim = await db.payment_plans.find_one_and_update(
            {"id": plan["id"], "payment_claim_id": claim_id, "status": "active"},
            {"$set": {"payment_claim_state": "writing_payment"}},
        )
        if not claim:
            from fastapi import HTTPException
            raise HTTPException(status_code=409, detail="De betalingsregeling is gewijzigd; controleer de betaling.")
        payment_audit.record_creation(
            payment_doc, kiosk_employee_id,
            approved_by_label or kiosk_employee_name or "Kiosk",
        )
        try:
            await db.payments.insert_one({**payment_doc})
        except DuplicateKeyError as exc:
            if cash_request_id and await db.payments.find_one({
                "company_id": cid, "cash_request_id": cash_request_id,
            }, {"_id": 0, "id": 1}):
                raise HTTPException(409, "Deze contante betaling is al geregistreerd of vereist controle. Registreer niet opnieuw.") from exc
            raise

        # Keep the installment pending until the payment is fully allocated.
        inst_update = {
            "status": "pending_payment",
            "paid_at": now_iso,
            "payment_id": payment_doc["id"],
        }
        # Als het termijnbedrag naar beneden bijgesteld is (want factuur
        # heeft minder open dan gepland), leggen we dat vast zodat de UI
        # en historie correct blijven. Overschrijf `original_amount` niet
        # als redistributie dat al gezet heeft.
        if _round2(amt) != _round2(inst.get("amount") or 0):
            inst_update["amount"] = amt
            if inst.get("original_amount") is None:
                inst_update["original_amount"] = _round2(inst.get("amount") or 0)
        changed = await db.payment_plan_installments.update_one(
            {"plan_id": plan["id"], "sequence": seq, "status": "pending", "amount": inst["amount"]},
            {"$set": inst_update},
        )
        if not changed.modified_count:
            from fastapi import HTTPException
            raise HTTPException(status_code=409, detail="De termijn is gewijzigd; de betaling vereist controle.")

        if status == "approved":
            # Termijnbetaling alloceren op de gelinkte facturen (FIFO).
            if allocate_to_invoices and plan.get("invoice_ids"):
                allocated = await allocate_to_invoices(
                    plan.get("invoice_ids") or [], amt,
                    payment_id=payment_doc["id"], paid_at=now_iso,
                    method=method, receipt_number=receipt, reservation_id=claim_id,
                )
                if abs(allocated - amt) >= 0.005:
                    from fastapi import HTTPException
                    raise HTTPException(status_code=502, detail="Termijnbetaling vereist controle: factuurtoewijzing is onvolledig.")
                stored = await db.payments.find_one({"id": payment_doc["id"]}, {"_id": 0, "allocations": 1})
                tracked = sum(float(item.get("amount") or 0) for item in (stored or {}).get("allocations") or [])
                if abs(tracked - amt) >= 0.005:
                    from fastapi import HTTPException
                    raise HTTPException(status_code=502, detail="Termijnbetaling vereist controle: factuurtoewijzing ontbreekt.")
            approved = await db.payments.update_one(
                {"id": payment_doc["id"], "status": "allocation_review"},
                {"$set": {"status": "approved"}, "$push": {"payment_audit": payment_audit.status_event(
                    payment_doc, "payment_approved", kiosk_employee_id,
                    approved_by_label or kiosk_employee_name or "Kiosk", "approved",
                )}},
            )
            if not approved.modified_count:
                from fastapi import HTTPException
                raise HTTPException(status_code=502, detail="Termijnbetaling vereist controle voordat opnieuw wordt betaald.")
            settled = await db.payment_plan_installments.update_one(
                {"plan_id": plan["id"], "sequence": seq, "status": "pending_payment",
                 "payment_id": payment_doc["id"]}, {"$set": {"status": "paid"}},
            )
            if not settled.modified_count:
                from fastapi import HTTPException
                raise HTTPException(status_code=502, detail="Termijnbetaling vereist controle voordat opnieuw wordt betaald.")
            # Als de factuur na deze betaling volledig gedekt is, cancel
            # eventuele nog openstaande termijnen — anders blijft de UI
            # "Markeer betaald" tonen terwijl er niets meer verschuldigd is.
            new_invoice_open = 0.0
            if plan.get("invoice_ids"):
                new_invoice_open = await _linked_invoice_open_sum(
                    plan.get("invoice_ids") or [],
                )
            if new_invoice_open <= 0.01 and plan.get("invoice_ids"):
                await db.payment_plan_installments.update_many(
                    {"plan_id": plan["id"], "status": "pending"},
                    {"$set": {"status": "cancelled", "cancelled_at": now_iso,
                              "cancelled_reason": "invoice_fully_paid"}},
                )
            remaining_pending = await db.payment_plan_installments.count_documents(
                {"plan_id": plan["id"], "status": {"$in": ["pending", "pending_payment"]}}
            )
            if remaining_pending == 0:
                await db.payment_plans.update_one(
                    {"id": plan["id"]},
                    {"$set": {"status": "completed", "completed_at": now_iso}},
                )
            # WhatsApp/SMS bevestiging naar huurder (alleen approved).
            # FIRE-AND-FORGET — Messente + SMTP + PDF render kunnen meerdere
            # seconden duren; de operator/huurder UI mag daar niet op wachten.
            if notify_tenant_paid:
                import asyncio
                asyncio.create_task(notify_tenant_paid(plan["id"], seq))

        p = await db.payment_plans.find_one({"id": plan["id"]}, {"_id": 0})
        return await enrich_plan(p)

    async def claim_payment(plan: dict, claim_id: Optional[str] = None) -> str:
        from fastapi import HTTPException
        claim_id = claim_id or new_id()
        claimed = await db.payment_plans.find_one_and_update(
            {"id": plan["id"], "company_id": plan.get("company_id"), "status": "active",
             "payment_claim_id": {"$exists": False}},
            {"$set": {"payment_claim_id": claim_id, "payment_claim_state": "preparing",
                      "payment_claim_started_at": iso(now_utc())}},
        )
        if not claimed:
            raise HTTPException(status_code=409, detail="Deze regeling wordt al verwerkt of is niet meer actief.")
        return claim_id

    async def mark_external_payment(plan: dict, claim_id: str) -> None:
        from fastapi import HTTPException
        claimed = await db.payment_plans.update_one(
            {"id": plan["id"], "payment_claim_id": claim_id, "payment_claim_state": "preparing"},
            {"$set": {"payment_claim_state": "external_payment"}},
        )
        if not claimed.modified_count:
            raise HTTPException(status_code=409, detail="De betalingsregeling is gewijzigd; controleer de betaling.")

    async def abort_payment(plan: dict, claim_id: str) -> None:
        current = await db.payment_plans.find_one(
            {"id": plan["id"], "payment_claim_id": claim_id}, {"_id": 0, "payment_claim_state": 1},
        )
        if current and current.get("payment_claim_state") == "preparing":
            await db.payment_plans.update_one(
                {"id": plan["id"], "payment_claim_id": claim_id},
                {"$unset": {"payment_claim_id": "", "payment_claim_state": "", "payment_claim_started_at": ""}},
            )
        elif current:
            await db.payment_plans.update_one(
                {"id": plan["id"], "payment_claim_id": claim_id},
                {"$set": {"payment_claim_state": "review"}},
            )
            log.error("Termijnbetaling vereist controle voor regeling %s", plan["id"])

    async def pay_installment_for(plan: dict, seq: int, *, claim_id: Optional[str] = None, **kwargs) -> dict:
        from fastapi import HTTPException
        claim_id = claim_id or await claim_payment(plan)
        try:
            claimed = await db.payment_plans.find_one(
                {"id": plan["id"], "company_id": plan.get("company_id"), "payment_claim_id": claim_id,
                 "status": "active"}, {"_id": 0},
            )
            if not claimed:
                raise HTTPException(status_code=409, detail="De betalingsregeling is gewijzigd; controleer de betaling.")
            result = await _pay_installment_claimed(claimed, seq, claim_id=claim_id, **kwargs)
            if sync_invoice and kwargs.get("status", "approved") == "approved":
                for invoice_id in claimed.get("invoice_ids") or []:
                    await sync_invoice(invoice_id, payment_claim_id=claim_id)
                updated = await db.payment_plans.find_one({"id": plan["id"]}, {"_id": 0})
                result = await enrich_plan(updated)
        except Exception:
            await abort_payment(plan, claim_id)
            raise
        await db.payment_plans.update_one(
            {"id": plan["id"], "payment_claim_id": claim_id},
            {"$unset": {"payment_claim_id": "", "payment_claim_state": "", "payment_claim_started_at": ""}},
        )
        return result

    async def pay_claimed_installments(plan: dict, claim_id: str, installments: list,
                                       method: str, provider_id: str) -> list:
        from fastapi import HTTPException
        receipts = []
        for item in installments:
            current = await db.payment_plans.find_one(
                {"id": plan["id"], "company_id": plan["company_id"], "tenant_id": plan["tenant_id"],
                 "status": "active", "payment_claim_id": claim_id}, {"_id": 0},
            )
            if not current:
                raise HTTPException(status_code=409, detail="De betalingsregeling is gewijzigd; controleer de betaling.")
            await _pay_installment_claimed(
                current, item["sequence"], claim_id=claim_id, method=method,
                amount=item["amount"], expected_amount=item["amount"],
                mope_payment_request_id=provider_id if method == "mope" else None,
                uni5pay_transaction_id=provider_id if method == "uni5pay_link" else None,
                stripe_payment_intent_id=provider_id if method in {"creditcard", "ideal"} else None,
                received_by="Online betaallink", approved_by_label="Online betaallink",
            )
            installment = await db.payment_plan_installments.find_one(
                {"plan_id": plan["id"], "sequence": item["sequence"]}, {"_id": 0},
            )
            payment = await db.payments.find_one({"id": installment["payment_id"]}, {"_id": 0})
            receipts.append(payment)
        return receipts

    async def pay_checkout_cash(plan: dict, seq: int, claim_id: str, cash_request_id: Optional[str],
                                *, method: str = "contant", **kwargs) -> dict:
        if method not in {"contant", "bank"} or (method == "contant" and not cash_request_id):
            raise HTTPException(400, "De handmatige termijnbetaling is ongeldig.")
        claimed = await db.payment_plans.find_one({
            "id": plan["id"], "company_id": plan["company_id"], "tenant_id": plan["tenant_id"],
            "payment_claim_id": claim_id, "status": "active",
        }, {"_id": 0})
        inst = await db.payment_plan_installments.find_one(
            {"plan_id": plan["id"], "sequence": seq, "status": "pending"}, {"_id": 0},
        )
        if not claimed or not inst or claimed.get("payment_claim_state") == "review":
            raise HTTPException(409, "Deze termijn is gewijzigd of vereist controle.")
        amount = kwargs.get("amount")
        if amount is None:
            amount = inst.get("amount")
        if (not isinstance(amount, (int, float)) or not math.isfinite(amount) or _round2(amount) <= 0
                or _round2(amount) > _round2(inst.get("amount") or 0)
                or _round2(amount) > _round2(await _linked_invoice_open_sum(claimed.get("invoice_ids") or []))):
            raise HTTPException(409, "Het termijnbedrag is gewijzigd; controleer de betaling.")
        try:
            await _pay_installment_claimed(
                claimed, seq, claim_id=claim_id, cash_request_id=cash_request_id,
                method=method, **kwargs,
            )
            if sync_invoice:
                for invoice_id in claimed.get("invoice_ids") or []:
                    await sync_invoice(invoice_id, payment_claim_id=claim_id)
            reset = await db.payment_plans.update_one(
                {"id": plan["id"], "company_id": plan["company_id"], "payment_claim_id": claim_id,
                 "payment_claim_state": "writing_payment"},
                {"$set": {"payment_claim_state": "preparing"}},
            )
            if not reset.matched_count:
                raise HTTPException(409, "De regeling vereist controle voordat opnieuw wordt betaald.")
            current = await db.payment_plans.find_one({"id": plan["id"]}, {"_id": 0})
            return await enrich_plan(current)
        except Exception:
            await db.payment_plans.update_one(
                {"id": plan["id"], "company_id": plan["company_id"], "payment_claim_id": claim_id},
                {"$set": {"payment_claim_state": "review"}},
            )
            raise

    async def sync_checkout_invoices(claim_id: str, invoice_ids: list[str]) -> None:
        if not sync_invoice:
            raise HTTPException(503, "Synchronisatie van de betalingsregeling is niet beschikbaar.")
        for invoice_id in invoice_ids:
            await sync_invoice(invoice_id, payment_claim_id=claim_id)

    async def release_checkout_claim(plan: dict, claim_id: str) -> None:
        from fastapi import HTTPException
        current = await db.payment_plans.find_one(
            {"id": plan["id"], "company_id": plan["company_id"], "payment_claim_id": claim_id}, {"_id": 0},
        )
        if not current:
            raise HTTPException(status_code=409, detail="De betalingsregeling vereist controle.")
        if sync_invoice:
            for invoice_id in current.get("invoice_ids") or []:
                await sync_invoice(invoice_id, payment_claim_id=claim_id)
        released = await db.payment_plans.update_one(
            {"id": plan["id"], "company_id": plan["company_id"], "payment_claim_id": claim_id},
            {"$unset": {"payment_claim_id": "", "payment_claim_state": "", "payment_claim_started_at": ""}},
        )
        if not released.modified_count:
            raise HTTPException(status_code=409, detail="De betalingsregeling vereist controle.")

    async def list_plans_for_tenant(tenant_id: str, company_id: str, status: str = "active"):
        q = {"tenant_id": tenant_id, "company_id": company_id}
        if status and status != "all":
            q["status"] = status
        out = []
        async for p in db.payment_plans.find(q, {"_id": 0}).sort("created_at", -1):
            out.append(await enrich_plan(p))
        return out

    return {
        "enrich_plan": enrich_plan,
        "pay_installment_for": pay_installment_for,
        "list_plans_for_tenant": list_plans_for_tenant,
        "claim_payment": claim_payment,
        "mark_external_payment": mark_external_payment,
        "abort_payment": abort_payment,
        "pay_claimed_installments": pay_claimed_installments,
        "release_checkout_claim": release_checkout_claim,
        "sync_checkout_invoices": sync_checkout_invoices,
        "pay_checkout_cash": pay_checkout_cash,
    }
