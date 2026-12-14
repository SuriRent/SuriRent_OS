import { act, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../../lib/api';
import { LinkTenantModal, PaySelect, TenantBarIcon, TenantInfoModal, TenantOverview, usePaymentPlansPrefetch } from './KioskLayout';

jest.mock('react-router-dom', () => ({
  useNavigate: () => jest.fn(), useLocation: () => ({ pathname: '/kiosk' }),
  useParams: () => ({}), Link: ({ children }) => children,
}));
jest.mock('../../lib/kiosk-cache', () => ({
  prefetchKioskSelect: jest.fn(), readKioskSelectCache: jest.fn(), fetchKioskSelect: jest.fn(),
  clearKioskSelectCache: jest.fn(), invalidateKioskSelect: jest.fn(),
}));

const invoice = { id: 'invoice-1', outstanding: 100, period_month: 10, period_year: 2026 };
const overview = {
  tenant: { id: 'tenant-1', name: 'Huurder' },
  apartment: { id: 'apt-1', number: '1', currency: 'SRD' },
  balance: { currency: 'SRD' }, total_due: 100,
  open_invoices: [invoice], open_invoices_total: 100,
};

function PaymentHarness({ data = overview }) {
  const [request, setRequest] = useState(false);
  const [planReady, setPlanReady] = useState(false);
  return <>
    <button data-testid="toolbar-plan" onClick={() => setRequest(true)}>
      <TenantBarIcon Icon={() => <svg />} planReady={planReady} size="h-4 w-4" />Regeling afspreken
    </button>
    <PaySelect overview={data} onBack={() => {}} onConfirm={() => {}} planRequest={request}
      onPlanRequestHandled={() => setRequest(false)} onArrangeAvailabilityChange={setPlanReady} />
  </>;
}

function PrefetchHarness({ posLayout = false }) {
  const [pay, setPay] = useState(false);
  const prefetchedPlansRef = usePaymentPlansPrefetch(overview.tenant.id, !pay);
  return pay
    ? <PaySelect overview={overview} onBack={() => {}} onConfirm={() => {}} posLayout={posLayout} prefetchedPlansRef={prefetchedPlansRef} />
    : <button data-testid="start-payment" onClick={() => setPay(true)}>Volgende</button>;
}

let host, root, get, post, previous, matchMedia;
const el = (id) => document.querySelector(`[data-testid="${id}"]`);
const click = async (id) => act(async () => el(id).click());

beforeEach(() => {
  previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  matchMedia = window.matchMedia;
  window.matchMedia = () => ({ matches: false, addListener: jest.fn(), removeListener: jest.fn() });
  get = jest.spyOn(api, 'get').mockImplementation(async (url) => {
    if (url.includes('/payment-plans')) return { data: [] };
    return { data: { tenant: { name: 'Huurder', phone: '1234567' }, apartment: { number: '1' } } };
  });
  post = jest.spyOn(api, 'post').mockResolvedValue({
    data: { id: 'plan-1', total_amount: 100, num_installments: 3 },
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  get.mockRestore();
  post.mockRestore();
  window.matchMedia = matchMedia;
  globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
});

test('regeling in de menubalk vraagt eerst om een factuur en gebruikt de selectie', async () => {
  await act(async () => root.render(<PaymentHarness />));
  expect(el('payment-plan-arrange-btn')).toBeNull();
  await click('toolbar-plan');
  expect(host.textContent).toContain('Selecteer eerst één of meer facturen');
  expect(el('arrange-plan-modal')).toBeNull();
  await click('pay-inv-invoice-1');
  await click('toolbar-plan');
  expect(el('arrange-plan-modal').textContent).toContain('oktober 2026');
  expect(el('arrange-plan-modal').textContent).toContain('100,00');
  await click('arrange-plan-confirm');
  expect(post).toHaveBeenCalledWith('/kiosk/payment-plans/quick', expect.objectContaining({
    tenant_id: 'tenant-1', invoice_ids: ['invoice-1'], total_amount: 100,
  }));
  expect(el('plan-arranged-receipt')).not.toBeNull();
});

test('handmatig bedrag en vooruitbetaling openen geen factuurregeling', async () => {
  await act(async () => root.render(<PaymentHarness />));
  await click('pay-inv-invoice-1');
  await click('mobile-key-1');
  await click('toolbar-plan');
  expect(el('arrange-plan-modal')).toBeNull();
  expect(host.textContent).toContain('Selecteer eerst één of meer facturen');
  await act(async () => root.render(<PaymentHarness data={{ ...overview, isAdvance: true }} />));
  await click('pay-inv-invoice-1');
  await click('toolbar-plan');
  expect(el('arrange-plan-modal')).toBeNull();
  expect(host.textContent).toContain('Voor een vooruitbetaling kunt u geen regeling afspreken');
});

test('geschiedenis blijft aangevraagd terwijl het huurderoverzicht langzaam laadt', async () => {
  let resolveOverview;
  get.mockImplementation((url) => {
    if (url.endsWith('/overview')) return new Promise((resolve) => { resolveOverview = resolve; });
    if (url.endsWith('/payments')) return Promise.resolve({ data: [{
      id: 'payment-1', amount: 25, currency: 'SRD', category: 'huur',
      method: 'UNI5PAY_LINK', paid_at: '2026-10-01', receipt_number: '123',
    }] });
    return Promise.resolve({ data: [] });
  });
  const handled = jest.fn();
  await act(async () => root.render(<TenantOverview apartment={{ id: 'apt-1', tenant_id: 'tenant-1' }}
    openHistory onHistoryOpened={handled} onBack={() => {}} onPay={() => {}} />));
  expect(handled).toHaveBeenCalledTimes(1);
  expect(el('kiosk-history-modal')).toBeNull();
  await act(async () => resolveOverview({ data: {
    tenant: overview.tenant, apartment: overview.apartment, balance: overview.balance,
    open_invoices: [], current_invoices: [], future_invoices: [],
  } }));
  expect(el('kiosk-history-modal').textContent).toContain('Uni5Pay-betaallink');
  expect(el('kiosk-history-modal').textContent).not.toContain('UNI5PAY_LINK');
});

test('lege factuurlijst geeft duidelijke instructies voor de juiste betaalstroom', async () => {
  const empty = { ...overview, open_invoices: [], open_invoices_total: 0 };
  await act(async () => root.render(<PaySelect overview={empty} onBack={() => {}} onConfirm={() => {}} />));
  expect(el('pay-invoice-list').textContent).toContain('Dit wordt als huurbetaling geregistreerd.');
  expect(el('pay-invoice-list').textContent).not.toContain('hieronder');
  expect(el('payment-next-btn').textContent).toContain('Voer een bedrag in om verder te gaan');
  await click('mobile-key-1');
  expect(el('payment-next-btn').textContent).toContain('Verder naar betaalmethode');
  await act(async () => root.render(<PaySelect overview={{ ...empty, isAdvance: true }} onBack={() => {}} onConfirm={() => {}} />));
  expect(el('pay-invoice-list').textContent).toContain('bedrag in voor de vooruitbetaling');
});

test('factuurselectie en handmatig bedrag blijven bewaard bij terugkeer uit de betaalmethode', async () => {
  function DraftHarness() {
    const [method, setMethod] = useState(false);
    const draft = useRef(null);
    return method ? <button data-testid="edit-payment" onClick={() => setMethod(false)}>Wijzigen</button>
      : <PaySelect overview={overview} draftRef={draft} onBack={() => {}} onConfirm={() => setMethod(true)} />;
  }
  await act(async () => root.render(<DraftHarness />));
  await click('pay-inv-invoice-1');
  await click('payment-next-btn');
  await click('edit-payment');
  expect(el('pay-inv-invoice-1').className).toContain('border-red-400');
  await click('mobile-key-1');
  await click('payment-next-btn');
  await click('edit-payment');
  expect(el('payment-next-btn').textContent).toContain('1,00');
});

test('betaling blijft geblokkeerd als betalingsregelingen niet kunnen worden geladen', async () => {
  get.mockRejectedValueOnce(new Error('Netwerkfout'));
  await act(async () => root.render(<PaySelect overview={overview} onBack={() => {}} onConfirm={() => {}} />));
  expect(host.textContent).toContain('Betalingsregelingen konden niet worden gecontroleerd');
  await click('pay-inv-invoice-1');
  expect(el('payment-next-btn').disabled).toBe(true);
  const retry = [...host.querySelectorAll('button')].find((button) => button.textContent === 'Opnieuw proberen');
  await act(async () => retry.click());
  expect(el('payment-next-btn').disabled).toBe(false);
});

test('controleert regelingen op het overzicht en hergebruikt de uitkomst bij betalen', async () => {
  get.mockResolvedValue({ data: [{
    id: 'plan-1', status: 'active', invoice_ids: ['invoice-1'],
    installments: [{ sequence: 1, status: 'pending', amount: 50, due_date: '2026-12-01' }],
  }] });
  await act(async () => root.render(<PrefetchHarness />));
  expect(get).toHaveBeenCalledTimes(1);
  await click('start-payment');
  expect(get).toHaveBeenCalledTimes(1);
  expect(el('pay-inv-invoice-1')).toBeNull();
  expect(el('pay-plan-plan-1-1')).not.toBeNull();
});

test.each([false, true])('een onzichtbare achtergrondcontrole blokkeert betaling tot de gegevens binnen zijn (desktop: %s)', async (posLayout) => {
  let resolvePlans;
  get.mockReturnValue(new Promise((resolve) => { resolvePlans = resolve; }));
  await act(async () => root.render(<PrefetchHarness posLayout={posLayout} />));
  await click('start-payment');
  await click('pay-inv-invoice-1');
  expect(el('payment-next-btn').disabled).toBe(true);
  expect(host.querySelector('[role="status"]').className).toContain('sr-only');
  expect(el('pay-invoice-list').getAttribute('aria-busy')).toBe('true');
  expect(el('payment-next-btn').textContent).not.toContain('controleren');
  expect(get).toHaveBeenCalledTimes(1);
  await act(async () => resolvePlans({ data: [] }));
  expect(el('payment-next-btn').disabled).toBe(false);
});

test('een gewijzigde regeling op het overzicht vervangt de eerder opgehaalde gegevens', async () => {
  get.mockResolvedValueOnce({ data: [] }).mockResolvedValueOnce({ data: [{
    id: 'plan-2', status: 'active', invoice_ids: ['invoice-1'],
    installments: [{ sequence: 1, status: 'pending', amount: 50, due_date: '2026-12-01' }],
  }] });
  await act(async () => root.render(<PrefetchHarness />));
  await act(async () => window.dispatchEvent(new Event('surirent:live-change')));
  await click('start-payment');
  expect(get).toHaveBeenCalledTimes(2);
  expect(el('pay-inv-invoice-1')).toBeNull();
  expect(el('pay-plan-plan-2-1')).not.toBeNull();
});

test.each([
  ['verouderd', { tenantId: 'tenant-1', startedAt: 0 }],
  ['van een andere huurder', { tenantId: 'other-tenant', startedAt: Date.now() }],
])('gebruikt geen voorcontrole die %s is', async (_label, cached) => {
  const prefetchedPlansRef = { current: { ...cached, promise: Promise.resolve({ data: [{
    id: 'old-plan', status: 'active', invoice_ids: ['invoice-1'], installments: [],
  }] }) } };
  await act(async () => root.render(<PaySelect overview={overview} onBack={() => {}} onConfirm={() => {}}
    prefetchedPlansRef={prefetchedPlansRef} />));
  expect(get).toHaveBeenCalledTimes(1);
  expect(el('pay-inv-invoice-1')).not.toBeNull();
});

test('een mislukte voorcontrole wordt opnieuw geprobeerd en blokkeert bij een blijvende fout', async () => {
  get.mockRejectedValue(new Error('Netwerkfout'));
  await act(async () => root.render(<PrefetchHarness />));
  await click('start-payment');
  expect(get).toHaveBeenCalledTimes(2);
  expect(host.textContent).toContain('Betalingsregelingen konden niet worden gecontroleerd');
  await click('pay-inv-invoice-1');
  expect(el('payment-next-btn').disabled).toBe(true);
});

test('een tijdelijke fout bij de voorcontrole wordt bij het openen opnieuw geprobeerd', async () => {
  get.mockRejectedValueOnce(new Error('Netwerkfout')).mockResolvedValueOnce({ data: [] });
  await act(async () => root.render(<PrefetchHarness />));
  await click('start-payment');
  await click('pay-inv-invoice-1');
  expect(get).toHaveBeenCalledTimes(2);
  expect(el('payment-next-btn').disabled).toBe(false);
  expect(host.textContent).not.toContain('Betalingsregelingen konden niet worden gecontroleerd');
});

test('ongeldige gegevens uit de voorcontrole blokkeren betaling', async () => {
  get.mockResolvedValue({ data: null });
  await act(async () => root.render(<PrefetchHarness />));
  await click('start-payment');
  await click('pay-inv-invoice-1');
  expect(host.textContent).toContain('Ongeldige gegevens voor betalingsregelingen');
  expect(el('payment-next-btn').disabled).toBe(true);
});

test('het rode lampje brandt alleen bij geselecteerde facturen voor een regeling', async () => {
  await act(async () => root.render(<PaymentHarness />));
  expect(el('plan-selection-indicator')).toBeNull();
  await click('pay-inv-invoice-1');
  expect(el('plan-selection-indicator')).not.toBeNull();
  await click('pay-inv-invoice-1');
  expect(el('plan-selection-indicator')).toBeNull();
  await click('pay-inv-invoice-1');
  await click('mobile-key-1');
  expect(el('plan-selection-indicator')).toBeNull();
  await act(async () => root.render(<PaymentHarness data={{ ...overview, isAdvance: true }} />));
  await click('pay-inv-invoice-1');
  expect(el('plan-selection-indicator')).toBeNull();
});

test('contact biedt de SMS-actie aan ook als telefoonnummer ontbreekt', async () => {
  const onSms = jest.fn();
  get.mockResolvedValue({ data: {
    tenant: { name: 'Huurder', phone: '', email: 'tenant@example.test' },
    apartment: { number: '1' },
  } });
  await act(async () => root.render(<TenantInfoModal
    apartment={{ tenant_id: 'tenant-1', number: '1' }} mode="contact" onClose={() => {}} onSms={onSms} />));
  expect(document.body.textContent).toContain('Geen telefoonnummer bekend');
  await click('tenant-contact-sms');
  expect(onSms).toHaveBeenCalledTimes(1);
});

test('een vrije woning koppelen opent direct het formulier voor een nieuwe huurder', async () => {
  const onLinked = jest.fn();
  post.mockResolvedValue({ data: { tenant_id: 'tenant-2' } });
  await act(async () => root.render(<LinkTenantModal
    apartment={{ id: 'apt-1', number: '1' }} onClose={() => {}} onLinked={onLinked} />));
  expect(host.textContent).not.toContain('Bestaande huurder');
  expect(el('link-tenant-scan')).not.toBeNull();
  expect(el('link-tenant-save').disabled).toBe(true);
  expect(get).not.toHaveBeenCalledWith('/kiosk/tenants/unassigned');
  const input = el('link-tenant-name');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Nieuwe huurder');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('link-tenant-save');
  expect(post).toHaveBeenCalledWith('/kiosk/apartments/apt-1/link-tenant', {
    new_tenant: { name: 'Nieuwe huurder', phone: '', email: '', id_number: '', birth_date: '' },
  });
  expect(onLinked).toHaveBeenCalledWith({ tenant_id: 'tenant-2' });
});
