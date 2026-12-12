import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../../lib/api';
import { LinkTenantModal, PaySelect, TenantBarIcon, TenantInfoModal } from './KioskLayout';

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
