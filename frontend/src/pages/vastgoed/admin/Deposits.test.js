import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../../../lib/api';
import { ModalHostContext } from '../../../components/KeyboardSafeModal';
import { KioskAdminPopup } from '../../../components/KioskAdminPopup';
import Deposits from './Deposits';

const mockRefetch = jest.fn().mockResolvedValue(undefined);
let mockDeposits;
let mockError;
let mockUser;
const mockTenants = [{ id: 'tenant-a', name: 'Ada', apartment_number: 'A1' }];

jest.mock('../../../lib/swr', () => ({
  useApiSWR: (url) => ({ data: url === '/deposits' ? mockDeposits : mockTenants, error: url === '/deposits' ? mockError : null, mutate: mockRefetch }),
}));
jest.mock('../../../lib/auth', () => ({ useAuth: () => ({ user: mockUser }) }));
jest.mock('../../../lib/use-visual-viewport-position', () => () => {});
jest.mock('../../../components/TenantMoveOut', () => ({
  TenantMoveOutModal: ({ tenant, onClose, portalToBody }) => <button data-testid="moveout-mock" data-portal={String(!!portalToBody)} onClick={onClose}>Restitutie {tenant.name}</button>,
}));
jest.mock('../../../components/KasgeldReceipt', () => ({
  DepositReceiptScreen: ({ onDone }) => <button onClick={onDone}>Bon sluiten</button>,
}));

beforeEach(() => {
  mockRefetch.mockClear();
  mockError = null;
  mockUser = { role: 'admin' };
  mockDeposits = [
    { id: 'one', tenant_id: 'tenant-a', tenant_name: 'Ada', apartment_number: 'A1', amount: 100, currency: 'SRD', status: 'held', receipt_no: 'BB-123', created_at: '2026-01-01' },
    { id: 'two', tenant_id: 'tenant-a', tenant_name: 'Ada', apartment_number: 'A1', amount: 50, currency: 'SRD', status: 'held', created_at: '2026-01-02' },
    { id: 'three', tenant_id: 'tenant-b', tenant_name: 'Bo', apartment_number: 'B2', amount: 20, currency: 'USD', status: 'refunded', refund_amount: 15, created_at: '2026-01-03' },
    ...Array.from({ length: 7 }, (_, index) => ({
      id: `other-${index}`, tenant_id: `other-${index}`, tenant_name: `Persoon ${index}`, apartment_number: `C${index}`,
      amount: 10, currency: 'EUR', status: 'held', created_at: '2026-01-04',
    })),
  ];
});

test('beheer toont ook onbevestigde betaalpogingen zonder borgregistratie', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  mockDeposits = [];
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const get = jest.spyOn(api, 'get').mockImplementation((url, config) => {
    if (url === '/online-deposits/review-queue') {
      return Promise.resolve({ data: {
        offset: config.params.offset, has_more: config.params.offset === 0,
        items: config.params.offset === 0
          ? [{ tenant_id: 'tenant-a', tenant_name: 'Ada', checkout: { id: 'attempt', status: 'creating' } }]
          : [{ tenant_id: 'tenant-b', tenant_name: 'Bo', checkout: { id: 'other', status: 'pending' } }],
      } });
    }
    if (url === '/tenants/tenant-a/online-deposit/review') {
      return Promise.resolve({ data: {
        checkout: { id: 'attempt', status: 'creating', method: 'mope', amount_cents: 12525, currency: 'SRD' },
        provider_evidence: { provider: 'mope', lookup_supported: true, order_reference: 'prepared-order', records: [], truncated: false },
        deposit_status: 'pending',
        snapshot_warning: 'Momentopname.', payments: [],
      } });
    }
    return Promise.resolve({ data: [] });
  });
  const post = jest.spyOn(api, 'post');
  const click = async (id) => act(async () => host.querySelector(`[data-testid="${id}"]`).click());
  try {
    await act(async () => root.render(<Deposits embedded />));
    expect(get.mock.calls.some(([url]) => url === '/online-deposits/review-queue')).toBe(false);
    await click('online-deposit-queue-load');
    expect(host.textContent).toContain('Betaalverzoek in aanmaak of onbevestigd');
    await click('online-deposit-queue-select-tenant-a');
    await click('online-deposit-review-load');
    const report = host.querySelector('[data-testid="online-deposit-review-report"]');
    expect(report.textContent).toContain('geen betaalbevestiging');
    expect(report.textContent).toContain('125,25');
    expect(report.textContent).toContain('kan desondanks bij de provider bestaan');
    expect(report.textContent).toContain('Voorbereide orderreferentie: prepared-order');
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Volgende').click());
    expect(host.textContent).toContain('Bo');
    expect(host.querySelector('[data-testid="online-deposit-review-report"]')).toBeNull();
    expect(get).toHaveBeenCalledWith('/online-deposits/review-queue', { params: { offset: 25 } });
    expect(post).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    get.mockRestore();
    post.mockRestore();
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('controlelijst meldt fouten en is niet beschikbaar voor medewerkers', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const get = jest.spyOn(api, 'get').mockRejectedValue(new Error('Overzicht niet beschikbaar'));
  try {
    await act(async () => root.render(<Deposits embedded />));
    await act(async () => host.querySelector('[data-testid="online-deposit-queue-load"]').click());
    expect(host.querySelector('[role="alert"]').textContent).toContain('Overzicht niet beschikbaar');
    mockUser = { role: 'admin', staff: true };
    await act(async () => root.render(<Deposits embedded />));
    expect(host.querySelector('[data-testid="online-deposit-queue"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    get.mockRestore();
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('beheerder kan online borg controleren zonder betalingen of berichten opnieuw uit te voeren', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  mockDeposits[0].method = 'mope';
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: {
    checkout: { id: 'one', status: 'paid' }, deposit_status: 'paid',
    snapshot_warning: 'Momentopname; controleer het dossier.',
    invoice_followup: { state: 'credit_processing', sms_state: 'sending', invoice_id: 'inv-1' },
    invoice_lookup: 'single',
    notification_state: 'pending', notification_history_state: 'complete',
    invoice: { id: 'inv-1', amount: 100, paid_amount: 40, currency: 'SRD', status: 'partial', reserved: true },
    provider_evidence: { provider: 'mope', lookup_supported: true, truncated: true,
      records: [{ reference: 'provider-1', recorded_status: 'paid' }, { reference: 'provider-2', recorded_status: 'open' }] },
    payments: [{ id: 'credit', currency: 'SRD', credit_remaining: 0, credit_application_state: 'review',
      allocations: [{ amount: 40 }] }],
    payments_truncated: true,
  } });
  const post = jest.spyOn(api, 'post');
  const click = async (id) => act(async () => host.querySelector(`[data-testid="${id}"]`).click());
  try {
    await act(async () => root.render(<Deposits embedded />));
    await click('dep-row-one');
    expect(get.mock.calls.some(([url]) => url.includes('/online-deposit/review'))).toBe(false);
    await click('online-deposit-review-load');
    expect(get).toHaveBeenCalledWith('/tenants/tenant-a/online-deposit/review');
    const report = host.querySelector('[data-testid="online-deposit-review-report"]');
    expect(report.textContent).toContain('Tegoedverrekening bezig of onderbroken');
    expect(report.textContent).toContain('Verzending bezig of uitkomst onbekend');
    expect(report.textContent).toContain('Betaal niet opnieuw');
    expect(report.textContent).toContain('Betaling credit');
    expect(report.textContent).toContain('Reserveringsveld aanwezig: Ja');
    expect(report.textContent).toContain('bewijst niet dat de factuur-ID elders uniek is');
    expect(report.textContent).toContain('Niet alle betalingen');
    expect(report.textContent).toContain('provider-1');
    expect(report.textContent).toContain('geen actuele bevestiging');
    expect(report.textContent).toContain('Meerdere betaalverzoeken');
    expect(report.textContent).toContain('Niet alle betaalverzoeken');
    expect(host.querySelector('[data-testid="online-deposit-prepare-start"]')).toBeNull();
    expect(post).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    get.mockRestore();
    post.mockRestore();
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('controleoverzicht verduidelijkt een regelingblokkade zonder eerdere pogingen uit te sluiten', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  mockDeposits[0].method = 'mope';
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: {
    checkout: { id: 'one', status: 'paid' }, deposit_status: 'paid',
    invoice_followup: { state: 'review', reason: 'linked_plan_before_credit', invoice_id: 'inv-1' },
    linked_plans: [
      { id: 'plan-1', status: 'active', currency: 'SRD',
        installments_snapshot: { status: 'snapshot', records: [
          { sequence: 1, due_date: '2026-03-01', amount: 40, status: 'pending_payment' },
        ], truncated: true } },
      { id: 'plan-2', status: 'active',
        installments_snapshot: { status: 'ambiguous', records: [], truncated: false } },
      { id: 'plan-3', status: 'active',
        installments_snapshot: { status: 'snapshot', records: [], truncated: false } },
    ], linked_plans_truncated: true, payments: [],
    positive_credit_records: [
      { id: 'credit-1', currency: 'SRD', credit_remaining: 40, credit_application_state: 'review', credit_claim_present: true },
      { id: 'credit-2', currency: 'USD', credit_remaining: 15, credit_claim_present: false },
    ],
    positive_credit_records_truncated: true,
  } });
  const post = jest.spyOn(api, 'post');
  const click = async (id) => act(async () => host.querySelector(`[data-testid="${id}"]`).click());
  try {
    await act(async () => root.render(<Deposits embedded />));
    await click('dep-row-one');
    await click('online-deposit-review-load');
    const report = host.querySelector('[data-testid="online-deposit-review-report"]');
    expect(report.textContent).toContain('in deze poging is geen tegoed geboekt');
    expect(report.textContent).toContain('Controleer ook eerdere pogingen');
    const plans = host.querySelector('[data-testid="online-deposit-linked-plans"]');
    expect(plans.textContent).toContain('plan-1');
    expect(plans.textContent).toContain('Actief');
    expect(plans.textContent).toContain('Ontbrekende gegevens sluiten een afwijkende koppeling niet uit');
    expect(plans.textContent).toContain('Niet alle gekoppelde regelingen worden getoond');
    expect(plans.textContent).toContain('Termijn 1');
    expect(plans.textContent).toContain('2026-03-01');
    expect(plans.textContent).toContain('Betaling in behandeling');
    expect(plans.textContent).toContain('Niet alle termijnen worden getoond');
    expect(plans.textContent).toContain('regelingnummer ontbreekt of is niet uniek');
    expect(plans.textContent).toContain('Geen termijnen met dit regelingnummer en bedrijf gevonden');
    expect(plans.textContent).toContain('termijnen zonder bedrijfskenmerk ontbreken');
    const credits = host.querySelector('[data-testid="online-deposit-positive-credits"]');
    expect(credits.textContent).toContain('credit-1');
    expect(credits.textContent).toContain('credit-2');
    expect(credits.textContent).toContain('Reserveringsveld aanwezig: Ja');
    expect(credits.textContent).toContain('Reserveringsveld aanwezig: Nee');
    expect(credits.textContent).toContain('bevestigt niet dat ze beschikbaar zijn');
    expect(credits.textContent).toContain('Niet alle positieve tegoeden');
    expect(host.querySelector('[data-testid="online-deposit-prepare-start"]')).toBeNull();
    get.mockResolvedValue({ data: {
      checkout: { id: 'one', status: 'paid' }, deposit_status: 'paid',
      invoice_followup: { state: 'review', invoice_id: 'inv-1' },
      invoice_lookup: 'ambiguous', invoice: null,
      positive_credit_records: [], positive_credit_records_truncated: false, payments: [],
    } });
    await click('online-deposit-review-load');
    expect(host.querySelector('[data-testid="online-deposit-positive-credits"]').textContent)
      .toContain('Geen positief goedgekeurd tegoed gevonden');
    expect(host.querySelector('[data-testid="online-deposit-invoice-identity"]').textContent)
      .toContain('Meerdere facturen met deze ID');
    get.mockResolvedValue({ data: {
      checkout: { id: 'one', status: 'paid' }, deposit_status: 'paid',
      invoice_followup: { state: 'review', invoice_id: 'inv-1' },
      invoice_lookup: 'missing', invoice: null, payments: [],
    } });
    await click('online-deposit-review-load');
    expect(host.querySelector('[data-testid="online-deposit-invoice-identity"]').textContent)
      .toContain('Geen factuur met deze ID gevonden');
    expect(post).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    get.mockRestore();
    post.mockRestore();
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('beheerder kan alleen na bevestiging de wachtende factuur voorbereiden', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  mockDeposits[0].method = 'mope';
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  let state = 'pending';
  const get = jest.spyOn(api, 'get').mockImplementation((url) => Promise.resolve({ data:
    url.includes('/online-deposit/review') ? {
      checkout: { id: 'one', status: 'paid' }, deposit_status: 'paid',
      invoice_followup: { state }, snapshot_warning: 'Momentopname.', payments: [],
    } : [],
  }));
  const post = jest.spyOn(api, 'post').mockImplementation(() => {
    state = 'credit_pending';
    return Promise.resolve({ data: { state } });
  });
  const click = async (id) => act(async () => host.querySelector(`[data-testid="${id}"]`).click());
  try {
    await act(async () => root.render(<Deposits embedded />));
    await click('dep-row-one');
    await click('online-deposit-review-load');
    await click('online-deposit-prepare-start');
    expect(post).not.toHaveBeenCalled();
    expect(host.textContent).toContain('geen betaling gestart, tegoed verrekend of bericht verzonden');
    await act(async () => {
      const button = host.querySelector('[data-testid="online-deposit-prepare-confirm"]');
      button.click();
      button.click();
    });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith('/tenants/tenant-a/online-deposit/prepare-invoice', { checkout_id: 'one' });
    expect(host.textContent).toContain('Deze actie verrekent geen tegoed en verzendt geen bericht');
    expect(host.querySelector('[data-testid="online-deposit-prepare-start"]')).toBeNull();
    expect(get.mock.calls.filter(([url]) => url.includes('/online-deposit/review'))).toHaveLength(2);
  } finally {
    await act(async () => root.unmount());
    get.mockRestore();
    post.mockRestore();
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('een onzekere factuurvoorbereiding moet opnieuw gecontroleerd worden', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  mockDeposits[0].method = 'mope';
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const get = jest.spyOn(api, 'get').mockImplementation((url) => Promise.resolve({ data:
    url.includes('/online-deposit/review') ? {
      checkout: { id: 'one', status: 'paid' }, deposit_status: 'paid',
      invoice_followup: { state: 'pending' }, payments: [],
    } : [],
  }));
  const post = jest.spyOn(api, 'post').mockRejectedValue(new Error('Verbinding onderbroken'));
  const click = async (id) => act(async () => host.querySelector(`[data-testid="${id}"]`).click());
  try {
    await act(async () => root.render(<Deposits embedded />));
    await click('dep-row-one');
    await click('online-deposit-review-load');
    await click('online-deposit-prepare-start');
    await click('online-deposit-prepare-confirm');
    expect(host.querySelector('[role="alert"]').textContent).toContain('Controleer de actuele status');
    expect(host.querySelector('[data-testid="online-deposit-prepare-confirm"]')).toBeNull();
    expect(host.querySelector('[data-testid="online-deposit-review-report"]')).toBeNull();
    expect(post).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    get.mockRestore();
    post.mockRestore();
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('online borgcontrole toont geen gegevens van een andere borg en blijft verborgen voor medewerkers', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  mockDeposits[0].method = 'mope';
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { checkout: { id: 'other' } } });
  const click = async (id) => act(async () => host.querySelector(`[data-testid="${id}"]`).click());
  try {
    await act(async () => root.render(<Deposits embedded />));
    await click('dep-row-one');
    await click('online-deposit-review-load');
    expect(host.querySelector('[role="alert"]').textContent).toContain('hoort niet bij deze borg');
    expect(host.querySelector('[data-testid="online-deposit-review-report"]')).toBeNull();
    mockUser = { role: 'admin', staff: true };
    await act(async () => root.render(<Deposits embedded />));
    expect(host.querySelector('[data-testid="online-deposit-review"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    get.mockRestore();
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('online borgcontrole laat een laadfout zien en wist de oude momentopname', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  mockUser = { role: 'boekhouder' };
  mockDeposits[0].method = 'ideal';
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  let reviewCalls = 0;
  const get = jest.spyOn(api, 'get').mockImplementation((url) => {
    if (!url.includes('/online-deposit/review')) return Promise.resolve({ data: [] });
    reviewCalls += 1;
    return reviewCalls === 1
      ? Promise.resolve({ data: { checkout: { id: 'one', status: 'paid' }, payments: [] } })
      : Promise.reject(new Error('Geen toegang tot het controleoverzicht'));
  });
  const click = async (id) => act(async () => host.querySelector(`[data-testid="${id}"]`).click());
  try {
    await act(async () => root.render(<Deposits embedded />));
    await click('dep-row-one');
    await click('online-deposit-review-load');
    expect(host.querySelector('[data-testid="online-deposit-review-report"]')).not.toBeNull();
    await click('online-deposit-review-load');
    expect(host.querySelector('[data-testid="online-deposit-review-report"]')).toBeNull();
    expect(host.querySelector('[role="alert"]').textContent).toContain('Geen toegang');
  } finally {
    await act(async () => root.unmount());
    get.mockRestore();
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('beheerder kan een oude borg na bevestiging uitsluiten en weer meetellen', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const put = jest.spyOn(api, 'put')
    .mockResolvedValueOnce({ data: { ...mockDeposits[0], cash_excluded: true } })
    .mockResolvedValueOnce({ data: { ...mockDeposits[0], cash_excluded: false } });
  const click = async (id) => act(async () => host.querySelector(`[data-testid="${id}"]`).click());
  try {
    await act(async () => root.render(<ModalHostContext.Provider value={host}><Deposits embedded /></ModalHostContext.Provider>));
    await click('dep-row-one');
    expect(host.querySelector('[data-testid="deposit-cash-status"]').textContent).toContain('Telt mee');
    await click('deposit-cash-status-toggle');
    expect(put).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="embed-confirm"]').textContent).toContain('al in het saldo');
    await click('embed-confirm-cancel');
    expect(put).not.toHaveBeenCalled();
    await click('deposit-cash-status-toggle');
    await click('embed-confirm-ok');
    expect(put).toHaveBeenLastCalledWith('/deposits/one/cash-status', { excluded: true });
    expect(host.querySelector('[data-testid="deposit-cash-status"]').textContent).toContain('Niet in saldo');
    await click('deposit-cash-status-toggle');
    await click('embed-confirm-ok');
    expect(put).toHaveBeenLastCalledWith('/deposits/one/cash-status', { excluded: false });
    expect(host.querySelector('[data-testid="deposit-cash-status"]').textContent).toContain('Telt mee');
    expect(mockRefetch).toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    put.mockRestore();
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('wijziging toont fouten en is niet beschikbaar voor medewerkers', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const put = jest.spyOn(api, 'put').mockRejectedValue(new Error('Opslaan mislukt'));
  const click = async (id) => act(async () => host.querySelector(`[data-testid="${id}"]`).click());
  try {
    await act(async () => root.render(<ModalHostContext.Provider value={host}><Deposits embedded /></ModalHostContext.Provider>));
    await click('dep-row-one');
    await click('deposit-cash-status-toggle');
    await click('embed-confirm-ok');
    expect(host.querySelector('[role="alert"]').textContent).toContain('Opslaan mislukt');
    expect(host.querySelector('[data-testid="deposit-cash-status"]').textContent).toContain('Telt mee');
    mockUser = { role: 'admin', staff: true };
    await act(async () => root.render(<ModalHostContext.Provider value={host}><Deposits embedded /></ModalHostContext.Provider>));
    expect(host.querySelector('[data-testid="deposit-cash-status-toggle"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    put.mockRestore();
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('desktop toont borgtotalen, zoeken, filters en details in de kasgeldstijl', async () => {
  const width = window.innerWidth;
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const click = async (id) => act(async () => host.querySelector(`[data-testid="${id}"]`).click());
  try {
    await act(async () => root.render(<ModalHostContext.Provider value={host}><Deposits embedded /></ModalHostContext.Provider>));
    expect(host.querySelector('[data-testid="dep-total-SRD"]').textContent).toContain('150');
    expect(host.querySelector('[data-testid="dep-total-USD"]').textContent).toContain('0');
    expect(host.querySelector('[data-testid="dep-total-EUR"]').textContent).toContain('70');
    expect(host.querySelectorAll('[data-testid^="dep-row-"]')).toHaveLength(8);
    expect(host.querySelector('[data-testid="dep-row-one"] [data-testid="tenant-photo"]').textContent).toBe('A');
    await act(async () => host.querySelector('[aria-label="Pagina 2"]').click());
    expect(host.querySelectorAll('[data-testid^="dep-row-"]')).toHaveLength(1);
    await click('dep-filter-closed');
    expect(host.querySelectorAll('[data-testid^="dep-row-"]')).toHaveLength(1);
    expect(host.querySelector('[data-testid="dep-row-three"]').textContent).toContain('Gerestitueerd');
    await click('dep-filter-all');
    const search = host.querySelector('[data-testid="dep-search"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'BB-123');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelectorAll('[data-testid^="dep-row-"]')).toHaveLength(1);
    await click('dep-row-one');
    expect(host.querySelector('[data-testid="deposit-detail-page-one"]')).not.toBeNull();
    await click('dep-refund-one');
    expect(host.textContent).toContain('Restitutie Ada');
    expect(host.querySelector('[data-testid="moveout-mock"]').dataset.portal).toBe('true');
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Restitutie Ada').click());
    await click('deposit-detail-back');
    expect(host.querySelector('[data-testid="dep-table"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each([400, 1280])('afgehandelde borgen staan alleen onder Afgehandeld bij breedte %s', async (width) => {
  const originalWidth = window.innerWidth;
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  mockDeposits = [
    { id: 'active', tenant_name: 'Actief', amount: 100, currency: 'SRD', status: 'held' },
    { id: 'settled', tenant_name: 'Vertrokken', amount: 100, currency: 'SRD', status: 'partial' },
    { id: 'refunded', tenant_name: 'Terugbetaald', amount: 100, currency: 'SRD', status: 'refunded' },
  ];
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const click = async (id) => act(async () => host.querySelector(`[data-testid="${id}"]`).click());
  try {
    await act(async () => root.render(<Deposits embedded />));
    expect(host.querySelector('[data-testid="dep-row-active"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="dep-row-settled"]')).toBeNull();
    expect(host.querySelector('[data-testid="dep-row-refunded"]')).toBeNull();
    expect(host.querySelector('[data-testid="dep-filter-all"]').textContent).toMatch(/Alle\s*1/);
    expect(host.querySelector('[data-testid="dep-filter-closed"]').textContent).toMatch(/Afgehandeld\s*2/);
    await click('dep-filter-held');
    expect(host.querySelector('[data-testid="dep-row-active"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="dep-row-settled"]')).toBeNull();
    await click('dep-filter-closed');
    expect(host.querySelector('[data-testid="dep-row-active"]')).toBeNull();
    expect(host.querySelector('[data-testid="dep-row-settled"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="dep-row-refunded"]')).not.toBeNull();
    await click('dep-filter-all');
    expect(host.querySelector('[data-testid="dep-row-active"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="dep-row-settled"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('desktop opent nieuwe borg als popup en bewaart de registratie', async () => {
  const width = window.innerWidth;
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const post = jest.spyOn(api, 'post').mockResolvedValue({ data: { id: 'new-deposit' } });
  try {
    await act(async () => root.render(<ModalHostContext.Provider value={host}><Deposits embedded /></ModalHostContext.Provider>));
    await act(async () => host.querySelector('[data-testid="dep-new-btn"]').click());
    const modal = document.querySelector('[data-testid="deposit-modal"]');
    expect(modal.parentElement).toBe(document.body);
    expect(host.querySelector('[data-testid="dep-table"]')).not.toBeNull();
    expect(modal.querySelector('[data-testid="dep-save"]').disabled).toBe(true);
    await act(async () => {
      const tenant = modal.querySelector('[data-testid="dep-tenant"]');
      tenant.value = 'tenant-a';
      tenant.dispatchEvent(new Event('change', { bubbles: true }));
    });
    for (const value of ['0', '-10']) {
      await act(async () => {
        const amount = modal.querySelector('[data-testid="dep-amount"]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(amount, value);
        amount.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(modal.querySelector('[data-testid="dep-save"]').disabled).toBe(true);
    }
    await act(async () => {
      const amount = modal.querySelector('[data-testid="dep-amount"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(amount, '250');
      amount.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => modal.querySelector('[data-testid="dep-save"]').click());
    expect(post).toHaveBeenCalledWith('/deposits', expect.objectContaining({ tenant_id: 'tenant-a', amount: 250, currency: 'SRD' }));
    expect(document.querySelector('[data-testid="deposit-modal"]')).toBeNull();
    expect(mockRefetch).toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    post.mockRestore();
    host.remove();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('kioskpopup verbergt de dubbele toevoegknop op desktop', async () => {
  const width = window.innerWidth;
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const Shell = ({ children, footer, footerClassName }) => <div><main>{children}</main><footer className={footerClassName}>{footer}</footer></div>;
  try {
    await act(async () => root.render(<ModalHostContext.Provider value={host}><KioskAdminPopup id="borg" Shell={Shell} onClose={() => {}} /></ModalHostContext.Provider>));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(host.querySelector('footer').className).toContain('md:hidden');
    await act(async () => host.querySelector('[data-testid="dep-new-btn"]').click());
    expect(document.querySelector('[data-testid="deposit-modal"]').parentElement).toBe(document.body);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('mobiele borglijst en ingebedde formulier blijven behouden', async () => {
  const width = window.innerWidth;
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 400 });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: mockTenants });
  try {
    await act(async () => root.render(<ModalHostContext.Provider value={host}><Deposits embedded /></ModalHostContext.Provider>));
    expect(host.querySelector('[data-testid="dep-table"]')).toBeNull();
    expect(host.querySelector('[data-testid="dep-row-one"]')).not.toBeNull();
    await act(async () => host.querySelector('[data-testid="dep-row-one"]').click());
    await act(async () => host.querySelector('[data-testid="dep-refund-one"]').click());
    expect(host.querySelector('[data-testid="moveout-mock"]').dataset.portal).toBe('false');
    await act(async () => host.querySelector('[data-testid="moveout-mock"]').click());
    await act(async () => host.querySelector('[data-testid="deposit-detail-back"]').click());
    await act(async () => window.dispatchEvent(new Event('kiosk-dep-new')));
    expect(host.querySelector('[data-testid="deposit-modal"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    get.mockRestore();
    host.remove();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('desktop toont laadfouten in plaats van lege borgtotalen', async () => {
  const width = window.innerWidth;
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  mockDeposits = undefined;
  mockError = new Error('Laden mislukt');
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Deposits embedded />));
    expect(host.querySelector('[role="alert"]').textContent).toContain('Laden mislukt');
    expect(host.querySelector('[data-testid="dep-total-SRD"]').textContent).toBe('—');
    expect(host.querySelector('[data-testid="dep-table"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
