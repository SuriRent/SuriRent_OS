import { billingNextInvoiceDate, billingInvoicePeriod, billingInvoiceTitle, billingInvoiceReference, billingInvoiceOverdue, billingOpenInvoiceTotals } from './billing-invoices';

test.each(['open', 'paid'])('skips an already invoiced December even when its partial-month invoice is %s', (status) => {
  const billing = { plan: { interval: 'month' }, renews_at: '2026-12-28T00:00:00Z' };
  const invoice = {
    invoice_schema: 'period', kind: 'subscription', charge_key: 'subscription:2026-12',
    period_start: '2026-12-04', period_end: '2026-12-31', status,
  };
  expect(billingNextInvoiceDate(billing, [invoice])).toBe('2027-01-28T00:00:00.000Z');
  expect(billing.renews_at).toBe('2026-12-28T00:00:00Z');
});

test('upgrade difference invoices do not skip the base month and non-monthly schedules stay unchanged', () => {
  const billing = { plan: { interval: 'month' }, renews_at: '2026-12-28T00:00:00Z' };
  const invoice = { invoice_schema: 'period', kind: 'plan_change', charge_key: 'plan-change-difference:starter:professional:2026-12-04' };
  expect(billingNextInvoiceDate(billing, [invoice])).toBe('2026-12-28T00:00:00.000Z');
  expect(billingNextInvoiceDate({ ...billing, plan: { interval: 'year' } }, [
    { invoice_schema: 'period', kind: 'subscription', charge_key: 'subscription:2026-12' },
  ])).toBe(billing.renews_at);
});

test('labels service months rather than creation dates and distinguishes historical and plan-change invoices', () => {
  const invoice = { id: 'abcdef12-0000', period_start: '2026-12-02T00:00:00Z', period_end: '2026-12-31T00:00:00Z', created_at: '2027-01-01' };
  expect(billingInvoiceTitle(invoice)).toBe('Factuur december 2026');
  expect(billingInvoiceReference(invoice)).toBe('INV-ABCDEF12');
  expect(billingInvoiceTitle({ ...invoice, kind: 'plan_change' })).toBe('Pakketwijziging december 2026');
  expect(billingInvoiceTitle({ ...invoice, master_invoice: true })).toBe('Historische verzamelfactuur');
  expect(billingInvoicePeriod({ ...invoice, period_end: '2027-01-31' })).toBe('december 2026 t/m januari 2027');
  expect(billingInvoicePeriod({ created_at: '2027-01-01' })).toBe('Periode niet vermeld');
});

test('becomes overdue only after the due day ends in Suriname, not after the service month starts', () => {
  const invoice = { amount: 100, status: 'open', period_start: '2026-12-01', due_date: '2027-01-10' };
  expect(billingInvoiceOverdue(invoice, Date.parse('2026-12-28T12:00:00Z'))).toBe(false);
  expect(billingInvoiceOverdue(invoice, Date.parse('2027-01-11T02:59:59Z'))).toBe(false);
  expect(billingInvoiceOverdue(invoice, Date.parse('2027-01-11T03:00:00Z'))).toBe(true);
  expect(billingInvoiceOverdue({ ...invoice, status: 'paid' }, Date.parse('2027-02-01'))).toBe(false);
});

test('sums only open balances and keeps currencies separate without double counting historical paid amounts', () => {
  expect(billingOpenInvoiceTotals([
    { master_invoice: true, amount: 7720.97, paid_amount: 2903.23, balance_due: 4817.74, currency: 'SRD', status: 'open' },
    { amount: 3000, currency: 'SRD', status: 'open' },
    { amount: 75, paid_amount: 25, currency: 'EUR', status: 'overdue' },
    { amount: 100, currency: 'SRD', status: 'paid' },
    { amount: 100, currency: 'SRD', status: 'cancelled' },
    { amount: 100, currency: 'SRD', status: 'merged' },
  ])).toEqual([{ currency: 'SRD', balance: 7817.74 }, { currency: 'EUR', balance: 50 }]);
});
