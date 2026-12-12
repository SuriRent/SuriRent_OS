/** @jest-environment node */
import { createRentCheckoutReceipt } from './rentCheckoutReceipt';

const paid = {
  status: 'paid',
  company_name: 'Voorbeeld verhuurder',
  amount: 125,
  currency: 'SRD',
  receipt_number: 'BON-123',
  paid_at: '2026-12-12T10:00:00Z',
  receipt_details: { tenant_name: 'Sam Voorbeeld', apartment_number: 'A-101', method: 'Uni5Pay+' },
  invoices: [{ invoice_number: 'F001', period_month: 12, period_year: 2026, paid_amount: 75 }],
  previous_payments: [{ receipt_number: 'OUDE-BON', amount_cents: 5000 }],
};

test('PDF contains the confirmed payment and selected invoice, not earlier payments', () => {
  const contents = createRentCheckoutReceipt(paid).output();
  expect(contents).toContain('BETAALBEWIJS');
  expect(contents).toContain('Voorbeeld verhuurder');
  expect(contents).toContain('SRD 125,00');
  expect(contents).toContain('SRD 75,00');
  expect(contents).toContain('BON-123');
  expect(contents).toContain('F001');
  expect(contents).toContain('december 2026');
  expect(contents).toContain('Sam Voorbeeld');
  expect(contents).toContain('A-101');
  expect(contents).toContain('Uni5Pay+');
  expect(contents).not.toContain('OUDE-BON');
});

test('PDF includes installment details and every receipt number', () => {
  const pdf = createRentCheckoutReceipt({
    ...paid, kind: 'termijnen', invoices: [], receipt_numbers: ['BON-123', 'BON-124'],
    installments: [{ sequence: 2, due_date: '2026-12-01', amount: 125 }],
  });
  expect(pdf.output()).toContain('BON-123, BON-124');
  expect(pdf.output()).toContain('Termijn 2');
  expect(pdf.output()).toContain('Vervaldatum 2026-12-01');
});

test('PDF adds pages instead of dropping a long list of invoices', () => {
  const invoices = Array.from({ length: 60 }, (_, index) => ({
    invoice_number: `F${index + 1}`, period_month: 1, period_year: 2026,
  }));
  const pdf = createRentCheckoutReceipt({ ...paid, invoices });
  expect(pdf.getNumberOfPages()).toBeGreaterThan(1);
  expect(pdf.output()).toContain('F60');
});

test('PDF does not mistake an invoice balance for an allocated payment', () => {
  const pdf = createRentCheckoutReceipt({
    ...paid, invoices: [{ invoice_number: 'F002', remaining_amount: 80 }],
  });
  expect(pdf.output()).not.toContain('SRD 80,00');
  expect(pdf.output()).toContain('Het bedrag per factuur is niet beschikbaar.');
});

test('an unconfirmed payment cannot produce a receipt', () => {
  expect(() => createRentCheckoutReceipt({ ...paid, status: 'pending' })).toThrow();
});
