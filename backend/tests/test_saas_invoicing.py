import asyncio
import copy
import sys
import unittest
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from pymongo.errors import DuplicateKeyError

from saas_invoicing import (
    activate_company_after_saas_payment,
    append_company_invoice_charge,
    apply_saas_plan_payment,
    find_company_invoice_for_period,
    find_open_company_invoice,
    remove_unpaid_invoice_charge,
    update_invoice_paid_amount,
)
from saas_billing_calendar import (
    fixed_monthly_billing_period, fixed_monthly_invoice_date,
    saas_invoice_cycle_fields, saas_invoice_due_date,
)


def _matches(document, query):
    for key, expected in query.items():
        if key == "$or":
            if not any(_matches(document, clause) for clause in expected):
                return False
            continue
        value = document.get(key)
        if isinstance(expected, dict):
            for operator, operand in expected.items():
                if operator == "$exists" and (key in document) != operand:
                    return False
                if operator == "$ne" and value == operand:
                    return False
                if operator == "$nin" and value in operand:
                    return False
                if operator == "$in":
                    if isinstance(value, list):
                        if not any(item in operand for item in value):
                            return False
                    elif value not in operand:
                        return False
        elif value != expected:
            return False
    return True


class _Cursor:
    def __init__(self, documents):
        self.documents = documents

    def sort(self, key, direction=1):
        if isinstance(key, list):
            key, direction = key[0]
        self.documents.sort(key=lambda doc: doc.get(key) or "", reverse=direction < 0)
        return self

    async def to_list(self, length):
        return copy.deepcopy(self.documents[:length] if length is not None else self.documents)

    def __aiter__(self):
        self._iterator = iter(copy.deepcopy(self.documents))
        return self

    async def __anext__(self):
        try:
            return next(self._iterator)
        except StopIteration:
            raise StopAsyncIteration


class _Collection:
    def __init__(self):
        self.documents = []

    def find(self, query=None, projection=None):
        return _Cursor([doc for doc in self.documents if _matches(doc, query or {})])

    async def find_one(self, query, projection=None, sort=None):
        matches = [doc for doc in self.documents if _matches(doc, query)]
        if sort and matches:
            key, direction = sort[0]
            matches.sort(key=lambda doc: doc.get(key) or "", reverse=direction < 0)
        return copy.deepcopy(matches[0]) if matches else None

    async def insert_one(self, document):
        if document.get("charge_key") and any(
            doc.get("invoice_schema") == "period"
            and doc.get("company_id") == document["company_id"]
            and doc.get("charge_key") == document["charge_key"]
            for doc in self.documents
        ):
            raise DuplicateKeyError("duplicate invoice charge")
        self.documents.append(copy.deepcopy(document))

    async def update_one(self, query, update):
        for document in self.documents:
            if not _matches(document, query):
                continue
            for operator, values in update.items():
                for key, value in values.items():
                    if operator == "$set":
                        document[key] = copy.deepcopy(value)
                    elif operator == "$unset":
                        document.pop(key, None)
                    elif operator == "$inc":
                        document[key] = document.get(key, 0) + value
                    elif operator == "$push":
                        document.setdefault(key, []).append(copy.deepcopy(value))
                    elif operator == "$addToSet":
                        values_list = document.setdefault(key, [])
                        if value not in values_list:
                            values_list.append(copy.deepcopy(value))
                    elif operator == "$pull":
                        document[key] = [item for item in document.get(key, []) if item != value]
            return type("UpdateResult", (), {"modified_count": 1})()
        return type("UpdateResult", (), {"modified_count": 0})()

    async def update_many(self, query, update):
        count = 0
        for document in self.documents:
            if _matches(document, query):
                for key, value in update.get("$set", {}).items():
                    document[key] = copy.deepcopy(value)
                count += 1
        return type("UpdateResult", (), {"modified_count": count})()

    async def find_one_and_update(self, query, pipeline, projection=None, return_document=None):
        for document in self.documents:
            if not _matches(document, query):
                continue
            added = pipeline[0]["$set"]["paid_amount"]["$round"][0]["$add"][1]
            document["paid_amount"] = round(document.get("paid_amount", 0) + added, 2)
            document["balance_due"] = max(document["amount"] - document["paid_amount"], 0)
            if document["paid_amount"] >= document["amount"]:
                document["status"] = "paid"
            elif document.get("status") != "overdue":
                document["status"] = "open"
            return copy.deepcopy(document)
        return None


class _Database:
    def __init__(self):
        self.collections = {}

    def __getattr__(self, name):
        return self.collections.setdefault(name, _Collection())


class SaaSInvoicingTests(unittest.TestCase):
    def test_new_month_has_its_own_invoice_and_does_not_reopen_paid_month(self):
        async def scenario():
            db = _Database()
            first = {
                "id": "invoice-stable",
                "company_id": "company-a",
                "company_name": "Company A",
                "amount": 100,
                "currency": "SRD",
                "status": "open",
                "kind": "subscription",
                "period_start": "2026-01-01",
                "period_end": "2026-01-31",
                "due_date": "2026-01-15",
                "created_at": "2026-01-01",
            }
            invoice, created = await append_company_invoice_charge(db, first, "subscription:2026-01-01")
            self.assertTrue(created)
            original_id = invoice["id"]

            paid = await update_invoice_paid_amount(db, original_id, 100)
            self.assertEqual(paid["status"], "paid")
            self.assertEqual(paid["balance_due"], 0)

            second = {
                **first,
                "id": "invoice-duplicate",
                "amount": 75,
                "period_start": "2026-02-01",
                "period_end": "2026-02-28",
                "due_date": "2026-02-15",
                "created_at": "2026-02-01",
            }
            invoice, created = await append_company_invoice_charge(db, second, "subscription:2026-02-01")
            self.assertTrue(created)
            self.assertNotEqual(invoice["id"], original_id)
            self.assertEqual(invoice["amount"], 75)
            self.assertEqual(invoice["paid_amount"], 0)
            self.assertEqual(invoice["balance_due"], 75)
            self.assertEqual(invoice["status"], "open")

            duplicate, created = await append_company_invoice_charge(
                db, {**second, "id": "manual-retry", "period_start": "2026-02-02"}, "manual:2026-02-02",
            )
            self.assertFalse(created)
            self.assertEqual(duplicate["id"], invoice["id"])
            self.assertEqual(duplicate["amount"], 75)
            self.assertEqual(len(db.subscription_invoices.documents), 2)

            paid = await update_invoice_paid_amount(db, invoice["id"], 25)
            self.assertEqual(paid["balance_due"], 50)
            paid = await update_invoice_paid_amount(db, invoice["id"], 50)
            self.assertEqual(paid["status"], "paid")
            self.assertEqual(paid["paid_amount"], 75)
            self.assertEqual(paid["balance_due"], 0)
            january = await db.subscription_invoices.find_one({"id": original_id})
            self.assertEqual(january["status"], "paid")
            self.assertEqual(january["amount"], 100)
            self.assertEqual(january["paid_amount"], 100)
            self.assertEqual(january["period_end"], "2026-01-31")

        asyncio.run(scenario())

    def test_legacy_cumulative_invoice_and_payment_links_are_preserved(self):
        async def scenario():
            db = _Database()
            legacy = {
                "id": "historical", "company_id": "company-b", "master_invoice": True,
                "amount": 7720.97, "paid_amount": 2903.23, "balance_due": 4817.74,
                "currency": "SRD", "status": "open", "created_at": "2026-12-02",
                "charge_keys": ["legacy:old", "plan-change:pro:2026-12-02"],
                "charge_history": [
                    {"kind": "subscription", "amount": 2903.23, "period_start": "2026-12-02", "period_end": "2026-12-31"},
                    {"kind": "plan_change", "amount": 4817.74, "period_start": "2026-12-02", "period_end": "2026-12-31"},
                ],
            }
            db.subscription_invoices.documents.append(copy.deepcopy(legacy))
            db.subscription_payments.documents.append({"invoice_id": "historical", "amount": 2903.23})
            payments_before = copy.deepcopy(db.subscription_payments.documents)
            january = {
                "id": "january", "company_id": "company-b", "amount": 3000,
                "kind": "subscription", "currency": "SRD", "status": "open",
                "period_start": "2027-01-01", "period_end": "2027-01-31", "created_at": "2027-01-28",
            }
            new, created = await append_company_invoice_charge(db, january, "subscription:2027-01-01")
            self.assertTrue(created)
            self.assertEqual(new["id"], "january")
            self.assertEqual(new["amount"], 3000)
            self.assertEqual(await db.subscription_invoices.find_one({"id": "historical"}), legacy)
            self.assertEqual(db.subscription_payments.documents, payments_before)
            oldest = await find_open_company_invoice(db, "company-b")
            self.assertEqual(oldest["id"], "historical")

            repeated, created = await append_company_invoice_charge(
                db, {**january, "id": "december-again", "period_start": "2026-12-01", "period_end": "2026-12-31"},
                "subscription:2026-12-01",
            )
            self.assertFalse(created)
            self.assertEqual(repeated, legacy)
            self.assertEqual(await db.subscription_invoices.find_one({"id": "historical"}), legacy)
            with self.assertRaisesRegex(ValueError, "historische factuur"):
                await remove_unpaid_invoice_charge(db, "historical", "plan-change:pro:2026-12-02")
            self.assertEqual(await db.subscription_invoices.find_one({"id": "historical"}), legacy)

        asyncio.run(scenario())

    def test_period_lookup_checks_all_invoices_without_merging_or_changing_them(self):
        async def scenario():
            db = _Database()
            december = {
                "id": "december", "company_id": "company-b", "kind": "subscription", "status": "paid",
                "period_start": "2026-12-01", "period_end": "2026-12-31", "created_at": "2026-12-01",
            }
            january = {
                **december, "id": "january", "period_start": "2027-01-01", "period_end": "2027-01-31",
                "created_at": "2027-01-01",
            }
            db.subscription_invoices.documents.extend([december, january])
            before = copy.deepcopy(db.subscription_invoices.documents)
            found = await find_company_invoice_for_period(
                db, "company-b", datetime(2026, 12, 1, tzinfo=timezone.utc),
                datetime(2026, 12, 31, tzinfo=timezone.utc), fully=True,
            )
            self.assertEqual(found["id"], "december")
            self.assertIsNone(await find_open_company_invoice(db, "company-b"))
            self.assertEqual(db.subscription_invoices.documents, before)

        asyncio.run(scenario())

    def test_plan_changes_stay_separate_and_cancel_without_erasing_the_invoice(self):
        async def scenario():
            db = _Database()
            charge = {
                "id": "monthly", "company_id": "company-a", "kind": "subscription", "amount": 100,
                "status": "open", "currency": "SRD", "period_start": "2026-12-01", "period_end": "2026-12-31",
            }
            monthly, _ = await append_company_invoice_charge(db, charge, "subscription:2026-12-01")
            key = "plan-change:pro:2026-12-04"
            change, _ = await append_company_invoice_charge(db, {**charge, "id": "change", "kind": "plan_change"}, key)
            self.assertNotEqual(monthly["id"], change["id"])
            cancelled = await remove_unpaid_invoice_charge(db, change["id"], key)
            self.assertEqual(cancelled["status"], "cancelled")
            self.assertEqual(cancelled["amount"], 100)
            self.assertEqual(cancelled["charge_history"], change["charge_history"])
            retried, created = await append_company_invoice_charge(db, {**charge, "id": "retry", "kind": "plan_change"}, key)
            self.assertTrue(created)
            await update_invoice_paid_amount(db, retried["id"], 25)
            with self.assertRaisesRegex(ValueError, "al op is betaald"):
                await remove_unpaid_invoice_charge(db, retried["id"], key)
            self.assertEqual(await db.subscription_invoices.find_one({"id": "monthly"}), monthly)

        asyncio.run(scenario())

    def test_concurrent_invoice_creation_returns_the_winner_without_an_extra_charge(self):
        async def scenario():
            db = _Database()
            invoice = {
                "id": "request", "company_id": "company-a", "amount": 100, "kind": "subscription",
                "status": "open", "period_start": "2026-12-01", "period_end": "2026-12-31",
            }
            async def concurrent_insert(document):
                db.subscription_invoices.documents.append({**document, "id": "winner"})
                raise DuplicateKeyError("race")
            with patch.object(db.subscription_invoices, "insert_one", side_effect=concurrent_insert):
                result, created = await append_company_invoice_charge(db, invoice, "subscription:2026-12-01")
            self.assertFalse(created)
            self.assertEqual(result["id"], "winner")
            self.assertEqual(len(db.subscription_invoices.documents), 1)
            self.assertEqual(result["amount"], 100)

        asyncio.run(scenario())

    def test_installment_payments_only_update_the_selected_invoice_schedule(self):
        async def scenario():
            db = _Database()
            db.saas_payment_plans.documents.append({
                "id": "plan-b",
                "company_id": "company-b",
                "invoice_id": "historical",
                "total_amount": 100,
                "installments": 2,
                "schedule": [
                    {"seq": 1, "amount": 50, "paid_amount": 50, "status": "paid"},
                    {"seq": 2, "amount": 50, "paid_amount": 0, "status": "open"},
                ],
            })
            other = {
                "id": "plan-c", "invoice_id": "january",
                "schedule": [{"seq": 1, "amount": 100, "paid_amount": 0, "status": "open"}],
            }
            db.saas_payment_plans.documents.append(copy.deepcopy(other))
            await apply_saas_plan_payment(db, "historical", 50, "plan-b", 2)
            plan = db.saas_payment_plans.documents[0]
            self.assertEqual([term["status"] for term in plan["schedule"]], ["paid", "paid"])
            self.assertEqual(db.saas_payment_plans.documents[1], other)

        asyncio.run(scenario())

    def test_auto_billing_creates_separate_months_even_when_the_previous_month_is_unpaid(self):
        from routes import _deps, superadmin

        async def scenario():
            db = _Database()
            db.companies.documents.append({
                "id": "company-a", "name": "Company A", "plan": "starter",
                "billing_status": "active", "subscription_renews_at": "2026-12-28",
            })
            historical = {
                "id": "historical", "company_id": "company-a", "master_invoice": True,
                "kind": "subscription", "amount": 100, "paid_amount": 100, "status": "paid",
                "period_start": "2026-11-01", "period_end": "2026-11-30",
            }
            db.subscription_invoices.documents.append(copy.deepcopy(historical))
            clock = [datetime(2026, 12, 28, 12, tzinfo=timezone.utc)]
            identifiers = iter(["december", "january"])
            hook = AsyncMock(return_value="disabled")
            with patch.multiple(
                _deps, create=True, db=db, now_utc=lambda: clock[0],
                get_plan=AsyncMock(return_value={"interval": "month"}),
                billing_summary=AsyncMock(return_value={"monthly_amount": 100, "currency": "SRD"}),
                fixed_monthly_billing_period=fixed_monthly_billing_period,
                fixed_monthly_invoice_date=fixed_monthly_invoice_date,
                saas_invoice_cycle_fields=saas_invoice_cycle_fields,
                saas_due_date=saas_invoice_due_date, iso=lambda date: date.isoformat(),
                new_id=lambda: next(identifiers),
            ), patch.dict(sys.modules, {"routes.saas_stripe": SimpleNamespace(on_new_saas_invoice=hook)}):
                first = await superadmin.saas_auto_invoice_tick()
                self.assertEqual([row["invoice_id"] for row in first], ["december"])
                self.assertEqual(await superadmin.saas_auto_invoice_tick(), [])
                clock[0] = datetime(2027, 1, 28, 12, tzinfo=timezone.utc)
                second = await superadmin.saas_auto_invoice_tick()
                self.assertEqual([row["invoice_id"] for row in second], ["january"])
                self.assertEqual(await superadmin.saas_auto_invoice_tick(), [])
            self.assertEqual(len(db.subscription_invoices.documents), 3)
            self.assertEqual(db.subscription_invoices.documents[0], historical)
            december = await db.subscription_invoices.find_one({"id": "december"})
            january = await db.subscription_invoices.find_one({"id": "january"})
            self.assertEqual(december["amount"], 100)
            self.assertEqual(january["amount"], 100)
            self.assertEqual(december["period_start"][:10], "2026-12-01")
            self.assertEqual(january["period_start"][:10], "2027-01-01")
            self.assertEqual(december["due_date"], "2027-01-10")
            self.assertEqual(january["due_date"], "2027-02-10")
            self.assertEqual(hook.await_count, 2)

        asyncio.run(scenario())

    def test_payment_plan_can_target_one_month_without_merging_another_month(self):
        from routes import _deps, superadmin

        async def scenario():
            db = _Database()
            db.companies.documents.append({"id": "company-a", "name": "Company A"})
            invoices = [
                {"id": "december", "company_id": "company-a", "amount": 100, "balance_due": 100, "status": "open", "currency": "SRD"},
                {"id": "january", "company_id": "company-a", "amount": 150, "balance_due": 150, "status": "open", "currency": "SRD"},
            ]
            db.subscription_invoices.documents.extend(copy.deepcopy(invoices))
            db.saas_payment_plans.documents.append({
                "id": "existing", "invoice_id": "december",
                "schedule": [{"seq": 1, "amount": 100, "status": "open"}],
            })
            with patch.multiple(
                _deps, db=db, now_utc=lambda: datetime(2027, 1, 28, tzinfo=timezone.utc),
                iso=lambda date: date.isoformat(), new_id=lambda: "january-plan",
            ):
                result = await superadmin.create_saas_payment_plan(
                    superadmin.SaasPlanIn(company_id="company-a", invoice_id="january", total_amount=150, installments=3),
                    {"email": "operator@example.test"},
                )
            self.assertEqual(result["plan"]["invoice_id"], "january")
            self.assertEqual(sum(term["amount"] for term in result["invoices"]), 150)
            self.assertEqual(db.subscription_invoices.documents, invoices)
            self.assertEqual(db.saas_payment_plans.documents[0]["invoice_id"], "december")

        asyncio.run(scenario())

    def test_paying_an_old_month_cannot_revert_the_current_plan_renewal_or_pending_change(self):
        async def scenario():
            db = _Database()
            company = {
                "id": "company-a", "plan": "professional", "billing_status": "active",
                "subscription_started_at": "2026-01-01", "subscription_renews_at": "2027-02-28",
                "pending_plan": "enterprise", "pending_invoice_id": "pending", "pending_charge_key": "change",
            }
            db.companies.documents.append(copy.deepcopy(company))
            invoice = {
                "id": "old", "company_id": "company-a", "plan": "starter", "status": "paid",
                "period_end": "2026-11-30", "next_invoice_at": "2026-12-28",
            }
            await activate_company_after_saas_payment(
                db, "company-a", datetime(2026, 12, 4, tzinfo=timezone.utc),
                AsyncMock(return_value={"interval": "month"}), invoice=invoice, plan_in_payment="starter",
            )
            updated = db.companies.documents[0]
            for key in ("plan", "subscription_renews_at", "pending_plan", "pending_invoice_id", "pending_charge_key"):
                self.assertEqual(updated[key], company[key])

        asyncio.run(scenario())

    def test_only_the_linked_paid_invoice_applies_a_pending_plan(self):
        async def scenario():
            db = _Database()
            db.companies.documents.append({
                "id": "company-a", "plan": "starter", "pending_plan": "professional",
                "pending_invoice_id": "change", "subscription_renews_at": "2027-01-28",
            })
            invoice = {
                "id": "different", "status": "paid", "plan": "professional", "period_end": "2026-12-31",
            }
            get_plan = AsyncMock(return_value={"interval": "month"})
            now = datetime(2026, 12, 4, tzinfo=timezone.utc)
            await activate_company_after_saas_payment(
                db, "company-a", now, get_plan, invoice=invoice, plan_in_payment="professional",
            )
            self.assertEqual(db.companies.documents[0]["plan"], "starter")
            self.assertEqual(db.companies.documents[0]["pending_invoice_id"], "change")
            await activate_company_after_saas_payment(
                db, "company-a", now, get_plan, invoice={**invoice, "id": "change"}, plan_in_payment="professional",
            )
            self.assertEqual(db.companies.documents[0]["plan"], "professional")
            self.assertIsNone(db.companies.documents[0]["pending_invoice_id"])

        asyncio.run(scenario())

    def test_another_overdue_invoice_prevents_reactivation_until_it_is_settled(self):
        async def scenario():
            db = _Database()
            db.companies.documents.append({
                "id": "company-a", "plan": "starter", "billing_status": "expired",
                "expired_at": "2026-12-11", "subscription_renews_at": "2027-01-28",
            })
            db.subscription_invoices.documents.append({
                "id": "unpaid", "company_id": "company-a", "amount": 100, "balance_due": 100,
                "status": "open", "due_date": "2026-12-10",
            })
            invoice = {"id": "old", "status": "paid", "period_end": "2026-11-30"}
            get_plan = AsyncMock(return_value={"interval": "month"})
            now = datetime(2026, 12, 20, tzinfo=timezone.utc)
            await activate_company_after_saas_payment(db, "company-a", now, get_plan, invoice=invoice)
            self.assertEqual(db.companies.documents[0]["billing_status"], "expired")
            self.assertEqual(db.companies.documents[0]["expired_at"], "2026-12-11")
            await update_invoice_paid_amount(db, "unpaid", 100)
            await activate_company_after_saas_payment(db, "company-a", now, get_plan, invoice=invoice)
            self.assertEqual(db.companies.documents[0]["billing_status"], "active")
            self.assertNotIn("expired_at", db.companies.documents[0])

        asyncio.run(scenario())
