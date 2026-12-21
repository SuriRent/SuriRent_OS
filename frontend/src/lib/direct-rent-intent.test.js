import { directRentIntent } from './direct-rent-intent';

test('preserves selected invoices and installments for a kiosk payment', () => {
  expect(directRentIntent({
    amount: 125, plain_amount: 75, category: 'huur', invoice_ids: ['invoice-1'],
    period_month: 3, period_year: 2026,
    plan_items: [{ plan_id: 'plan-1', seq: 2, amount: 50 }],
  })).toEqual({
    plain_amount_cents: 7500, category: 'huur', invoice_ids: ['invoice-1'],
    period_month: 3, period_year: 2026,
    plan_items: [{ plan_id: 'plan-1', seq: 2, amount_cents: 5000 }],
  });
});

test('preserves tenant invoice selection without changing unrelated payment flows', () => {
  expect(directRentIntent({
    amount: 75, category: 'huur', plain_items: [{ amount: 75, category: 'huur', invoice_ids: ['invoice-1'] }],
    plan_items: [],
  })).toEqual({
    plain_amount_cents: 7500, category: 'huur', invoice_ids: ['invoice-1'], plan_items: [],
    period_month: null, period_year: null,
  });
  expect(directRentIntent({ amount: 75, tenant_id: 'tenant' })).toBeUndefined();
});
