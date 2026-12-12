/** @jest-environment node */
import { createRentCheckoutReceipt } from './rentCheckoutReceipt';

const paid = {
  status: 'paid',
  company_name: 'Voorbeeld verhuurder',
  amount: 125,
  currency: 'SRD',
  receipt_number: 'BON-123',
  paid_at: '2026-12-12T10:00:00Z',
  invoices: [{ invoice_number: 'F001', period_month: 12, period_year: 2026 }],
  previous_payments: [{ receipt_number: 'OUDE-BON', amount_cents: 5000 }],
};

test('PDF contains the confirmed payment and selected invoice, not earlier payments', () => {
  const contents = createRentCheckoutReceipt(paid).output();
  expect(contents).toContain('Betaalbewijs');
  expect(contents).toContain('Voorbeeld verhuurder');
  expect(contents).toContain('SRD 125,00');
  expect(contents).toContain('BON-123');
  expect(contents).toContain('F001 - december 2026');
  expect(contents).not.toContain('OUDE-BON');
});

test('PDF includes installment details and every receipt number', () => {
  const pdf = createRentCheckoutReceipt({
    ...paid, kind: 'termijnen', invoices: [], receipt_numbers: ['BON-123', 'BON-124'],
    installments: [{ sequence: 2, due_date: '2026-12-01', amount: 125 }],
  });
  expect(pdf.output()).toContain('BON-123, BON-124');
  expect(pdf.output()).toContain('Termijn 2 - vervaldatum 2026-12-01 - SRD 125,00');
});

test('PDF adds pages instead of dropping a long list of invoices', () => {
  const invoices = Array.from({ length: 60 }, (_, index) => ({
    invoice_number: `F${index + 1}`, period_month: 1, period_year: 2026,
  }));
  const pdf = createRentCheckoutReceipt({ ...paid, invoices });
  expect(pdf.getNumberOfPages()).toBeGreaterThan(1);
  expect(pdf.output()).toContain('F60 - januari 2026');
});
