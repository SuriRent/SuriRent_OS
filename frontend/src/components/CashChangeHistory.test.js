import { act } from 'react';
import { createRoot } from 'react-dom/client';
import CashChangeHistory from './CashChangeHistory';
import { api } from '../lib/api';

test('shows who changed a manual cash entry and the old and new values', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { has_more: false, items: [{
    entry_id: 'created-manual', source: 'manual', action: 'create', at: '2026-12-14T12:30:00Z',
    by_name: 'Beheerder',
    after: { type: 'in', amount: 1, currency: 'SRD', description: 'Testinleg', category: 'overig' },
  }, {
    entry_id: 'entry', action: 'update', at: '2026-12-14T12:00:00Z', by_name: 'Beheerder',
    before: { type: 'out', amount: 10, currency: 'SRD', description: 'Oud' },
    after: { type: 'out', amount: 12, currency: 'SRD', description: 'Nieuw' },
  }, {
    entry_id: 'salary', source: 'salary', action: 'salary_reversal', at: '2026-12-14T11:00:00Z',
    by_name: 'Admin', employee_name: 'Medewerker', period_month: 12, period_year: 2026,
    amount: 150, currency: 'SRD',
  }, {
    entry_id: 'deposit', source: 'deposit', action: 'deposit_excluded', at: '2026-12-14T10:00:00Z',
    by_name: 'Admin', amount: null,
  }, {
    entry_id: 'deposit-created', source: 'deposit', action: 'deposit_created', at: '2026-12-14T09:30:00Z',
    by_name: 'Kioskmedewerker', amount: 17000, currency: 'SRD', reference: 'BB001',
  }, {
    entry_id: 'deposit-settled', source: 'deposit', action: 'deposit_settled', at: '2026-12-14T09:15:00Z',
    by_name: 'Beheerder', amount: 17000, currency: 'SRD',
    before: { status: 'held' }, after: { status: 'partial' },
    details: { refund_amount: 12000, deduction: 5000 },
  }, {
    entry_id: 'payment', source: 'payment', action: 'payment_deleted', at: '2026-12-14T09:00:00Z',
    by_name: 'Admin', before: { amount: 125, currency: 'SRD', method: 'contant', receipt_number: 'B001' },
  }, {
    entry_id: 'pending', source: 'payment', action: 'payment_deletion_review', at: '2026-12-14T08:00:00Z',
    by_name: 'Admin', before: {},
  }, {
    entry_id: 'moved', source: 'payment', action: 'payment_reassigned', at: '2026-12-14T07:00:00Z',
    by_name: 'Admin', before: { amount: 125, invoice_number: 'F1' }, after: { invoice_number: 'F2' },
  }, {
    entry_id: 'created', source: 'payment', action: 'payment_created', at: '2026-12-14T06:00:00Z',
    by_name: 'Kasmedewerker', after: { amount: 55, currency: 'SRD', method: 'contant', status: 'pending_approval' },
  }, {
    entry_id: 'approved', source: 'payment', action: 'payment_approved', at: '2026-12-14T05:00:00Z',
    by_name: 'Beheerder', before: { amount: 55, currency: 'SRD', method: 'contant', status: 'pending_approval' },
    after: { amount: 55, currency: 'SRD', method: 'contant', status: 'approved' },
  }, {
    entry_id: 'rejected', source: 'payment', action: 'payment_rejected', at: '2026-12-14T04:00:00Z',
    by_name: 'Beheerder', before: { amount: 60, status: 'pending_approval' },
    after: { amount: 60, status: 'rejected' }, details: { reason: 'Bewijs ontbreekt' },
  }, {
    entry_id: 'allocation-review', source: 'payment', action: 'payment_allocation_review',
    at: '2026-12-14T03:00:00Z', by_name: 'Systeem',
    before: { amount: 70, status: 'approved' }, after: { amount: 70, status: 'allocation_review' },
  }, {
    entry_id: 'created-review', source: 'payment', action: 'payment_created',
    at: '2026-12-14T02:00:00Z', by_name: 'Beheerder',
    after: { amount: 70, status: 'allocation_review' },
  }, {
    entry_id: 'allocated', source: 'payment', action: 'payment_allocated',
    at: '2026-12-14T01:00:00Z', by_name: 'Systeem',
    before: { amount: 100, currency: 'SRD', status: 'approved' },
    after: { amount: 100, currency: 'SRD', status: 'approved' },
    details: { invoice_id: 'invoice-a', invoice_number: 'F2026-001', applied: 75 },
  }, {
    entry_id: 'credit-started', source: 'payment', action: 'payment_credit_application_started',
    at: '2026-12-14T00:55:00Z', by_name: 'Systeem',
    before: { amount: 100, currency: 'SRD', status: 'approved' },
    after: { amount: 100, currency: 'SRD', status: 'approved' },
    details: { invoice_id: 'invoice-a', amount: 25 },
  }, {
    entry_id: 'credit-applied', source: 'payment', action: 'payment_credit_applied',
    at: '2026-12-14T00:50:00Z', by_name: 'Systeem',
    before: { amount: 100, currency: 'SRD', status: 'approved' },
    after: { amount: 100, currency: 'SRD', status: 'approved', credit_remaining: 25 },
    details: { applied: 25, remaining_before: 50, remaining_after: 25 },
  }, {
    entry_id: 'credit-adjusted', source: 'payment', action: 'payment_credit_adjusted',
    at: '2026-12-14T00:40:00Z', by_name: 'Systeem',
    before: { amount: 100, currency: 'SRD', status: 'approved', credit_remaining: 5 },
    after: { amount: 100, currency: 'SRD', status: 'approved', credit_remaining: 25 },
    details: { adjustment: 20, reason: 'overpayment_repair' },
  }, {
    entry_id: 'credit-review', source: 'payment', action: 'payment_credit_application_review',
    at: '2026-12-14T00:30:00Z', by_name: 'Systeem',
    before: { amount: 100, currency: 'SRD', status: 'approved' },
    after: { amount: 100, currency: 'SRD', status: 'approved' },
    details: { invoice_id: 'invoice-a', amount: 20 },
  }] } });
  try {
    await act(async () => root.render(<CashChangeHistory />));
    await act(async () => host.querySelector('button').click());
    expect(get).toHaveBeenCalledWith('/kasgeld/audit');
    expect(host.textContent).toContain('Beheerder');
    expect(host.textContent).toContain('Kasmutatie geboekt');
    expect(host.textContent).toContain('Boeking: Inkomst · SRD 1,00 · Testinleg');
    expect(host.textContent).toContain('Oud');
    expect(host.textContent).toContain('Nieuw');
    expect(host.textContent).toContain('Salarisuitbetaling teruggedraaid');
    expect(host.textContent).toContain('Medewerker');
    expect(host.textContent).toContain('Borg uitgesloten van kasgeld');
    expect(host.textContent).toContain('Borg ontvangen');
    expect(host.textContent).toContain('BB001');
    expect(host.textContent).toContain('Borg afgerekend');
    expect(host.textContent).toContain('held → partial');
    expect(host.textContent).toContain('Terugbetaald: SRD 12.000,00');
    expect(host.textContent).toContain('Verrekend: SRD 5.000,00');
    expect(host.textContent).toContain('Bedrag bij wijziging niet vastgelegd');
    expect(host.textContent).toContain('Betaling verwijderd');
    expect(host.textContent).toContain('SRD 125,00');
    expect(host.textContent).toContain('B001');
    expect(host.textContent).toContain('verwerking is mogelijk niet afgerond');
    expect(host.textContent).toContain('Bedrag niet vastgelegd');
    expect(host.textContent).toContain('Betaling aan andere factuur gekoppeld');
    expect(host.textContent).toContain('F1 → F2');
    expect(host.textContent).toContain('Betaling geregistreerd');
    expect(host.textContent).toContain('Betaling goedgekeurd');
    expect(host.textContent).toContain('pending_approval → approved');
    expect(host.textContent).toContain('Betaling afgewezen');
    expect(host.textContent).toContain('Reden: Bewijs ontbreekt');
    expect(host.textContent).toContain('Factuurtoewijzing vereist controle');
    expect(host.textContent).toContain('Status: Nieuw → allocation_review');
    expect(host.textContent).toContain('Betaling aan factuur toegewezen');
    expect(host.textContent).toContain('F2026-001');
    expect(host.textContent).toContain('Tegoedverrekening gestart');
    expect(host.textContent).toContain('Betalingstegoed verrekend');
    expect(host.textContent).toContain('Betalingstegoed aangepast');
    expect(host.textContent).toContain('Tegoed aangepast met');
    expect(host.textContent).toContain('Herstel van een overbetaling');
    expect(host.textContent).toContain('Tegoedverrekening vereist controle');
    expect(host.textContent).toContain('andere financiële wijzigingen kunnen ontbreken');
    get.mockResolvedValueOnce({ data: { items: [], has_more: false } });
    await act(async () => root.render(<CashChangeHistory revision={1} />));
    expect(host.textContent).not.toContain('Oud');
    expect(host.textContent).toContain('Geen vastgelegde wijzigingen.');
  } finally {
    get.mockRestore();
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('kan de geschiedenis inline tonen zonder een tweede trigger', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { has_more: false, items: [] } });
  try {
    await act(async () => root.render(<CashChangeHistory compact open hideTrigger />));
    expect(get).toHaveBeenCalledWith('/kasgeld/audit');
    expect(host.querySelector('button')).toBeNull();
    expect(host.textContent).toContain('Geen vastgelegde wijzigingen.');
  } finally {
    get.mockRestore();
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
