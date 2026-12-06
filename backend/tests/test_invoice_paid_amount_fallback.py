import asyncio

from invoice_payments import invoice_fine_amount, paid_amounts_by_invoice, payment_invoice_ids, receipt_numbers_for_invoices, with_invoice_fine_label


def test_legacy_paid_amount_uses_allocated_shares_and_single_invoice_links():
    payments = [
        {
            "invoice_id": "invoice-a",
            "amount": 1000,
            "allocations": [
                {"invoice_id": "invoice-a", "amount": 600},
                {"invoice_id": "invoice-b", "amount": 400},
            ],
        },
        {"invoice_id": "invoice-a", "amount": 250},
        {"invoice_ids": ["invoice-b"], "amount": 75},
    ]

    assert paid_amounts_by_invoice(["invoice-a", "invoice-b"], payments) == {
        "invoice-a": 850.0,
        "invoice-b": 475.0,
    }


def test_legacy_multi_invoice_payment_without_allocations_is_not_duplicated():
    payments = [{"invoice_ids": ["invoice-a", "invoice-b"], "amount": 1000}]

    assert paid_amounts_by_invoice(["invoice-a", "invoice-b"], payments) == {
        "invoice-a": 0.0,
        "invoice-b": 0.0,
    }


def test_receipt_fines_exclude_later_charges_and_include_amount_with_currency():
    invoice = {"charges": [
        {"kind": "boete", "amount": 1250.5, "created_at": "2026-11-18T12:00:00+00:00"},
        {"kind": "boete", "amount": 200, "created_at": "2026-11-19T12:00:00Z"},
        {"kind": "servicekosten", "amount": 100},
    ]}
    assert invoice_fine_amount(invoice) == 1450.5
    amount = invoice_fine_amount(invoice, as_of="2026-11-18T10:00:00-03:00")
    assert with_invoice_fine_label("Huur", {"invoice_fine_amount": amount, "currency": "USD"}) == (
        "Huur · Factuurboete: USD 1.250,50"
    )
    assert with_invoice_fine_label("Huur", {"invoice_fine_amount": 0}) == "Huur"


def test_receipt_fines_use_actual_allocations_and_unambiguous_legacy_links():
    assert payment_invoice_ids({
        "invoice_ids": ["a", "b", "c"],
        "allocations": [{"invoice_id": "a", "amount": 50}, {"invoice_id": "b", "amount": 0}],
    }) == {"a"}
    assert payment_invoice_ids({"invoice_id": "a", "invoice_ids": ["a"]}) == {"a"}
    assert not payment_invoice_ids({"invoice_id": "a", "invoice_ids": ["a", "b"]})


def test_invoice_receipt_lookup_uses_allocations_and_rejects_ambiguous_or_cross_tenant_links():
    invoices = [
        {"id": "a", "tenant_id": "tenant", "company_id": "company"},
        {"id": "b", "tenant_id": "tenant", "company_id": "company"},
        {"id": "c", "tenant_id": "other", "company_id": "company"},
    ]
    payments = [
        {"company_id": "company", "tenant_id": "tenant", "receipt_number": "KW1",
         "allocations": [{"invoice_id": "a", "amount": 20}, {"invoice_id": "b", "amount": 30},
                         {"invoice_id": "c", "amount": 10}]},
        {"company_id": "company", "tenant_id": "tenant", "receipt_number": "KW2", "invoice_id": "a"},
        {"company_id": "company", "tenant_id": "tenant", "receipt_number": "KW3", "invoice_ids": ["a", "b"]},
        {"company_id": "other", "tenant_id": "tenant", "receipt_number": "KW4", "invoice_id": "a"},
        {"company_id": "company", "tenant_id": "tenant", "receipt_number": "KW5",
         "allocations": [{"invoice_id": "b", "amount": 0}]},
    ]

    class Collection:
        def find(self, query, projection):
            assert query["company_id"] == "company"
            assert query["status"] == {"$in": ["approved", None]}
            assert query["$or"] == [
                {"invoice_id": {"$in": ["a", "b", "c"]}},
                {"invoice_ids": {"$in": ["a", "b", "c"]}},
                {"allocations.invoice_id": {"$in": ["a", "b", "c"]}},
            ]
            return self

        async def to_list(self, length):
            return payments

    class Database:
        payments = Collection()

    receipts, ambiguous = asyncio.run(receipt_numbers_for_invoices(Database(), invoices, {"company_id": "company"}))
    assert receipts == {"a": ["KW1", "KW2"], "b": ["KW1"]}
    assert ambiguous == ["KW3"]
