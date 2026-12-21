import { act } from 'react';
import { createRoot } from 'react-dom/client';
import TenantKioskLayout, { PaidView, TenantPayConfirm, TenantPayMethod, TenantPaySelect } from './TenantKioskLayout';
import QrLinkPage from './QrLinkPage';
import { api } from '../../lib/api';

jest.mock('../../lib/api', () => ({
  ...jest.requireActual('../../lib/api'),
  api: { get: jest.fn(), post: jest.fn() },
}));
jest.mock('../../lib/use-hide-pwa-splash', () => ({ useHidePwaSplash: jest.fn() }));
jest.mock('../../lib/use-keyboard-open', () => () => false);
jest.mock('../../lib/tenant-live', () => ({ startTenantLive: jest.fn(), stopTenantLive: jest.fn() }));
jest.mock('../../components/TenantPushToggle', () => () => null);
const mockNavigate = jest.fn();
jest.mock('react-router-dom', () => ({
  useNavigate: () => mockNavigate,
  useLocation: () => ({ pathname: globalThis.window.location.pathname }),
  useSearchParams: () => [new URLSearchParams(globalThis.window.location.search)],
  Link: ({ children }) => children,
}));
jest.mock('framer-motion', () => ({
  AnimatePresence: ({ children }) => children,
  motion: new Proxy({}, { get: (_, tag) => ({ children, initial, animate, exit, variants, transition, ...props }) => (
    require('react').createElement(tag, props, children)
  ) }),
}));

const company = { id: 'company-a', slug: 'bedrijf-a', name: 'Bedrijf A', primary_color: '#FF5C00' };
let host, root, previousAct;

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState({}, '', '/kiosk/huurder');
  previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  api.post.mockResolvedValue({ data: { token: 'temporary-token', expires_in: 300 } });
  api.get.mockImplementation((url) => {
    if (url === '/tenant-kiosk/pairing/temporary-token') return Promise.resolve({ data: { status: 'pending' } });
    if (url === '/public/companies/bedrijf-a/branding') return Promise.resolve({ data: company });
    if (url === '/tenant-portal/directory') return Promise.resolve({ data: { tenants: [] } });
    return Promise.reject(new Error(`Unexpected request: ${url}`));
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  jest.useRealTimers();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState({}, '', '/');
  globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
});

test('generic kiosk requires a QR even with cached branding and remembers the approved company', async () => {
  localStorage.setItem('pwa_company_slug', 'old-company');
  await act(async () => root.render(<TenantKioskLayout />));
  expect(host.querySelector('[data-testid="tk-pairing-qr"]')).not.toBeNull();
  expect(host.querySelector('input[placeholder="bedrijfscode"]')).toBeNull();
  expect(api.get).not.toHaveBeenCalledWith('/tenant-portal/directory', expect.anything());

  api.get.mockImplementation((url) => {
    if (url === '/tenant-kiosk/pairing/temporary-token') return Promise.resolve({ data: { status: 'claimed', slug: 'bedrijf-a' } });
    if (url === '/public/companies/bedrijf-a/branding') return Promise.resolve({ data: company });
    if (url === '/tenant-portal/directory') return Promise.resolve({ data: { tenants: [] } });
    return Promise.reject(new Error(`Unexpected request: ${url}`));
  });
  await act(async () => { jest.advanceTimersByTime(2000); });
  expect(localStorage.getItem('tenant_kiosk_company_slug')).toBe('bedrijf-a');
  expect(host.querySelector('[data-testid="tk-pairing-qr"]')).toBeNull();
  expect(host.textContent).toContain('Bedrijf A');
  await act(async () => root.unmount());
  root = createRoot(host);
  api.post.mockClear();
  await act(async () => root.render(<TenantKioskLayout />));
  expect(api.post).not.toHaveBeenCalledWith('/tenant-kiosk/pairing');
  expect(host.textContent).toContain('Bedrijf A');
});

test('expired QR is replaced and network errors can be retried', async () => {
  api.get.mockRejectedValueOnce({ response: { status: 404 } });
  await act(async () => root.render(<TenantKioskLayout />));
  await act(async () => { jest.advanceTimersByTime(2000); });
  expect(api.post).toHaveBeenCalledTimes(2);
  api.get.mockRejectedValueOnce(new Error('Netwerkfout'));
  await act(async () => { jest.advanceTimersByTime(2000); });
  expect(host.querySelector('[role="alert"]').textContent).toContain('Netwerkfout');
  await act(async () => host.querySelector('[role="alert"] button').click());
  expect(api.post).toHaveBeenCalledTimes(3);
});

test('personal tenant QR and existing branded links keep their company context', async () => {
  window.history.replaceState({}, '', '/kiosk/huurder?t=tenant-1');
  api.get.mockImplementation((url) => {
    if (url === '/tenant-portal/welcome/tenant-1') {
      return Promise.resolve({ data: { tenant_id: 'tenant-1', tenant_name: 'Huurder', company: { ...company, branding: company } } });
    }
    if (url === '/tenant-portal/directory') return Promise.resolve({ data: { tenants: [] } });
    return Promise.reject(new Error('Geen branding'));
  });
  await act(async () => root.render(<TenantKioskLayout />));
  expect(host.querySelector('[data-testid="tk-pairing-qr"]')).toBeNull();
  expect(host.textContent).toContain('Bedrijf A');
  expect(api.post).not.toHaveBeenCalledWith('/tenant-kiosk/pairing');

  await act(async () => root.unmount());
  root = createRoot(host);
  api.post.mockClear();
  window.history.replaceState({}, '', '/bedrijf-a/kiosk/huurder');
  api.get.mockImplementation((url) => {
    if (url === '/public/companies/bedrijf-a/branding') return Promise.resolve({ data: company });
    if (url === '/tenant-portal/directory') return Promise.resolve({ data: { tenants: [] } });
    return Promise.reject(new Error(`Unexpected request: ${url}`));
  });
  await act(async () => root.render(<TenantKioskLayout />));
  expect(host.textContent).toContain('Bedrijf A');
  expect(api.post).not.toHaveBeenCalledWith('/tenant-kiosk/pairing');
});

test('tenant photos are hidden on the apartment list and PIN dialog', async () => {
  localStorage.setItem('tenant_kiosk_company_slug', 'bedrijf-a');
  api.get.mockImplementation((url) => {
    if (url === '/public/companies/bedrijf-a/branding') return Promise.resolve({ data: company });
    if (url === '/tenant-portal/directory') {
      return Promise.resolve({ data: { tenants: [
        { id: 'tenant-1', name: 'Huurder', apartment: '1A', avatar_url: '/tenant-photo.jpg' },
      ] } });
    }
    return Promise.reject(new Error(`Unexpected request: ${url}`));
  });
  api.post.mockResolvedValue({ data: { token: 'tenant-token' } });
  await act(async () => root.render(<TenantKioskLayout />));
  const tile = host.querySelector('[data-testid="tk-tenant-tenant-1"]');
  expect(tile.textContent).toContain('1A');
  expect(tile.querySelector('img')).toBeNull();
  await act(async () => tile.click());
  const modal = host.querySelector('[data-testid="tk-pin-modal"]');
  expect(modal.textContent).toContain('1A');
  expect(modal.querySelector('img')).toBeNull();
  for (const digit of '1234') {
    await act(async () => host.querySelector(`[data-testid="tk-key-${digit}"]`).click());
  }
  expect(api.post).toHaveBeenCalledWith('/tenant-portal/pin-login', {
    pin: '1234', tenant_id: 'tenant-1', company_id: 'company-a',
  });
});

test('financial overview keeps the total and payment action without a per-invoice breakdown', async () => {
  localStorage.setItem('tenant_token', 'tenant-token');
  localStorage.setItem('tenant_kiosk_company_slug', 'bedrijf-a');
  api.get.mockImplementation((url) => {
    if (url === '/public/companies/bedrijf-a/branding') return Promise.resolve({ data: company });
    if (url === '/tenant-portal/overview') return Promise.resolve({ data: {
      tenant: { id: 'tenant-1', name: 'Huurder' },
      apartment: { number: '1A', rent_amount: 8500 },
      balance: { currency: 'SRD' },
      total_due: 26250,
      is_paid: false,
    } });
    if (url === '/tenant-portal/payment-plans') return Promise.resolve({ data: [] });
    return Promise.reject(new Error(`Unexpected request: ${url}`));
  });
  await act(async () => root.render(<TenantKioskLayout />));
  expect(host.querySelector('[data-testid="tk-total-due"]').textContent).toContain('26.250,00');
  expect(host.textContent).not.toContain('Per factuur');
  expect(api.get).not.toHaveBeenCalledWith('/tenant-portal/invoices');
  expect(api.get).not.toHaveBeenCalledWith('/tenant-portal/payment-plans');
  await act(async () => host.querySelector('[data-testid="tk-tile-pay"]').click());
  expect(api.get).toHaveBeenCalledWith('/tenant-portal/payment-plans');
});

const payOverview = {
  tenant: { id: 'tenant-1', name: 'Huurder' },
  apartment: { number: '1A', rent_amount: 8500 },
  balance: { currency: 'SRD' },
  total_due: 17750,
};
const openInvoices = [
  { id: 'aug', period_month: 8, period_year: 2026, amount: 8500, remaining_amount: 750, paid_amount: 7750, currency: 'SRD', status: 'partial' },
  { id: 'sep', period_month: 9, period_year: 2026, amount: 8500, remaining_amount: 8500, currency: 'SRD', status: 'open' },
  { id: 'oct', period_month: 10, period_year: 2026, amount: 8500, remaining_amount: 8500, currency: 'SRD', status: 'open' },
  { id: 'paid', period_month: 7, period_year: 2026, amount: 8500, remaining_amount: 0, currency: 'SRD', status: 'paid' },
];

test('open invoices can be selected individually or all together using their outstanding amounts', async () => {
  const onConfirm = jest.fn();
  api.get.mockImplementation((url) => Promise.resolve({ data: url.endsWith('/invoices') ? openInvoices : [] }));
  await act(async () => root.render(<TenantPaySelect overview={payOverview} onConfirm={onConfirm} />));
  expect(host.querySelector('[data-testid="tk-pay-invoice-paid"]')).toBeNull();
  expect(host.querySelector('[data-testid="tk-pay-invoice-aug"]').textContent).toContain('750,00');
  await act(async () => host.querySelector('[data-testid="tk-pay-invoice-sep"]').click());
  await act(async () => host.querySelector('[data-testid="tk-payment-next-btn"]').click());
  expect(onConfirm).toHaveBeenLastCalledWith(expect.objectContaining({
    amount: 8500, currency: 'SRD',
    plain_items: [{ category: 'huur', amount: 8500, invoice_ids: ['sep'] }],
  }));
  await act(async () => host.querySelector('[data-testid="tk-pay-select-all"]').click());
  await act(async () => host.querySelector('[data-testid="tk-payment-next-btn"]').click());
  expect(onConfirm).toHaveBeenLastCalledWith(expect.objectContaining({
    amount: 17750, plain_items: [{ category: 'huur', amount: 17750, invoice_ids: ['aug', 'sep', 'oct'] }],
  }));
});

test('invoice and linked plan installment cannot be selected twice and currencies stay separate', async () => {
  api.get.mockImplementation((url) => Promise.resolve({ data: url.endsWith('/invoices')
    ? [...openInvoices, { id: 'eur', period_month: 11, period_year: 2026, remaining_amount: 50, currency: 'EUR', status: 'open' }]
    : [{ id: 'plan-1', currency: 'SRD', invoice_ids: ['sep'], installments: [{ sequence: 1, status: 'pending', amount: 1000, due_date: '2027-01-01' }] }] }));
  await act(async () => root.render(<TenantPaySelect overview={payOverview} onConfirm={jest.fn()} />));
  const sep = host.querySelector('[data-testid="tk-pay-invoice-sep"]');
  const plan = host.querySelector('[data-testid="tk-pay-plan-plan-1-1"]');
  await act(async () => sep.click());
  await act(async () => plan.click());
  expect(sep.getAttribute('aria-pressed')).toBe('false');
  expect(plan.getAttribute('aria-pressed')).toBe('true');
  await act(async () => sep.click());
  expect(plan.getAttribute('aria-pressed')).toBe('false');
  await act(async () => host.querySelector('[data-testid="tk-pay-invoice-eur"]').click());
  expect(sep.getAttribute('aria-pressed')).toBe('false');
  expect(host.querySelector('[data-testid="tk-payment-next-btn"]').textContent).toContain('EUR');
  expect(host.querySelector('[data-testid="tk-pay-select-all"]').textContent).toContain('50,00');
});

test('a failed live refresh clears the selection and prevents payment until retry succeeds', async () => {
  api.get.mockImplementation((url) => Promise.resolve({ data: url.endsWith('/invoices') ? openInvoices : [] }));
  await act(async () => root.render(<TenantPaySelect overview={payOverview} onConfirm={jest.fn()} />));
  await act(async () => host.querySelector('[data-testid="tk-pay-invoice-sep"]').click());
  expect(host.querySelector('[data-testid="tk-payment-next-btn"]').disabled).toBe(false);
  api.get.mockRejectedValue(new Error('Netwerkfout'));
  await act(async () => window.dispatchEvent(new Event('surirent:tenant-live-change')));
  expect(host.querySelector('[role="alert"]').textContent).toContain('Netwerkfout');
  expect(host.querySelector('[data-testid="tk-payment-next-btn"]').disabled).toBe(true);
  api.get.mockImplementation((url) => Promise.resolve({ data: url.endsWith('/invoices') ? openInvoices : [] }));
  await act(async () => host.querySelector('[role="alert"] button').click());
  expect(host.querySelector('[data-testid="tk-pay-invoice-sep"]').getAttribute('aria-pressed')).toBe('false');
  expect(host.querySelector('[data-testid="tk-payment-next-btn"]').disabled).toBe(true);
});

test('selected invoices are submitted together as one payment', async () => {
  api.post.mockResolvedValue({ data: {} });
  const payload = {
    amount: 9250, currency: 'SRD', category: 'huur', method: 'pin', note: 'Huurder Kiosk',
    plain_items: [{ category: 'huur', amount: 9250, invoice_ids: ['aug', 'sep'] }], plan_items: [],
  };
  await act(async () => root.render(<TenantPayConfirm payload={payload} overview={payOverview} onPaid={jest.fn()} />));
  await act(async () => host.querySelector('[data-testid="tk-confirm-submit"]').click());
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(api.post).toHaveBeenCalledWith('/tenant-portal/payments', expect.objectContaining({
    amount: 9250, invoice_ids: ['aug', 'sep'], method: 'pin',
  }));
});

test('PIN selection describes a manual notification even if the server description is misleading', async () => {
  api.get.mockResolvedValue({ data: { methods: [{ id: 'pin', label: 'PIN', sub: 'Betaal met uw pinpas' }] } });
  const onConfirm = jest.fn();
  await act(async () => root.render(<TenantPayMethod payload={{ amount: 100, currency: 'SRD' }} onConfirm={onConfirm} />));
  const pin = host.querySelector('[data-testid="tk-method-pin"]');
  expect(pin.textContent).toContain('pinautomaat niet aangesloten');
  await act(async () => pin.click());
  expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ method: 'pin' }));
  expect(api.post).not.toHaveBeenCalled();
});

test('tenant PIN flow ends with a pending notification instead of payment success', async () => {
  localStorage.setItem('tenant_token', 'tenant-token');
  localStorage.setItem('tenant_kiosk_company_slug', 'bedrijf-a');
  api.get.mockImplementation((url) => {
    if (url === '/public/companies/bedrijf-a/branding') return Promise.resolve({ data: company });
    if (url === '/tenant-portal/overview') return Promise.resolve({ data: payOverview });
    if (url === '/tenant-portal/invoices') return Promise.resolve({ data: openInvoices });
    if (url === '/tenant-portal/payment-plans') return Promise.resolve({ data: [] });
    if (url === '/tenant-portal/payment-methods') {
      return Promise.resolve({ data: { methods: [{ id: 'pin', label: 'PIN' }] } });
    }
    return Promise.reject(new Error(`Unexpected request: ${url}`));
  });
  api.post.mockResolvedValue({ data: { status: 'pending_approval' } });
  await act(async () => root.render(<TenantKioskLayout />));
  await act(async () => host.querySelector('[data-testid="tk-tile-pay"]').click());
  await act(async () => host.querySelector('[data-testid="tk-pay-invoice-sep"]').click());
  await act(async () => host.querySelector('[data-testid="tk-payment-next-btn"]').click());
  await act(async () => host.querySelector('[data-testid="tk-method-pin"]').click());
  expect(host.querySelector('[data-testid="tk-pin-warning"]').textContent).toContain('pinautomaat wordt niet gestart');
  await act(async () => host.querySelector('[data-testid="tk-confirm-submit"]').click());
  expect(host.querySelector('[data-testid="tk-paid"]').textContent).toContain('Melding verstuurd');
  expect(host.querySelector('[data-testid="tk-paid"]').textContent).not.toContain('Betaling gelukt');
  expect(api.post).toHaveBeenCalledWith('/tenant-portal/payments', expect.objectContaining({ method: 'pin' }));
});

test('PIN confirmation reports a submitted notification rather than a successful payment', async () => {
  await act(async () => root.render(<PaidView method="pin" onContinue={jest.fn()} />));
  expect(host.textContent).toContain('Melding verstuurd');
  expect(host.textContent).toContain('geen betaling bevestigd');
  expect(host.textContent).not.toContain('Betaling gelukt');
});

test('uncertain PIN notification failure warns against resending and disables retry', async () => {
  api.post.mockRejectedValue(new Error('Netwerkfout'));
  const payload = { amount: 750, currency: 'SRD', category: 'huur', method: 'pin' };
  await act(async () => root.render(<TenantPayConfirm payload={payload} overview={payOverview} onPaid={jest.fn()} />));
  await act(async () => host.querySelector('[data-testid="tk-confirm-submit"]').click());
  expect(host.querySelector('[data-testid="tk-confirm-error"]').textContent).toContain('mogelijk verstuurd');
  expect(host.querySelector('[data-testid="tk-confirm-submit"]').disabled).toBe(true);
});

test('a received online payment with a booking error is not presented as an unpaid transaction', async () => {
  api.post.mockRejectedValue(new Error('Netwerkfout'));
  const payload = {
    amount: 750, currency: 'SRD', category: 'huur', method: 'mope', mope_paid: true,
    mope_payment_request_id: 'paid-1', plain_items: [{ category: 'huur', amount: 750, invoice_ids: ['aug'] }],
  };
  await act(async () => root.render(<TenantPayConfirm payload={payload} overview={payOverview} onPaid={jest.fn()} />));
  expect(host.querySelector('[data-testid="tk-confirm-error"]').textContent).toContain('betaal niet opnieuw');
  expect(host.querySelector('[data-testid="tk-confirm-submit"]').disabled).toBe(true);
});

test('scanning requires explicit administrator confirmation and sends no login token to the kiosk', async () => {
  api.get.mockResolvedValue({ data: { active_company: { name: 'Bedrijf A' } } });
  window.history.replaceState({}, '', '/qr-link?token=temporary-token&type=tenant-kiosk');
  await act(async () => root.render(<QrLinkPage />));
  expect(host.textContent).toContain('Bedrijf A');
  expect(api.post).not.toHaveBeenCalled();
  await act(async () => host.querySelector('[data-testid="qr-link-confirm"]').click());
  expect(api.post).toHaveBeenCalledWith('/tenant-kiosk/pairing/temporary-token/claim');
  expect(host.textContent).toContain('Huurderskiosk geactiveerd');
});

test('after administrator login the pairing still requires confirmation', async () => {
  api.get.mockRejectedValueOnce({ response: { status: 401 } });
  window.history.replaceState({}, '', '/qr-link?token=temporary-token&type=tenant-kiosk');
  await act(async () => root.render(<QrLinkPage />));
  expect(mockNavigate).toHaveBeenCalledWith('/login?view=admin', undefined);
  expect(sessionStorage.getItem('pending_qr_token')).toBe('temporary-token');
  await act(async () => root.unmount());
  root = createRoot(host);
  api.get.mockResolvedValue({ data: { active_company: { name: 'Bedrijf A' } } });
  window.history.replaceState({}, '', '/qr-link?token=temporary-token');
  await act(async () => root.render(<QrLinkPage />));
  expect(host.textContent).toContain('Bedrijf A');
  expect(api.post).not.toHaveBeenCalled();
  await act(async () => host.querySelector('[data-testid="qr-link-confirm"]').click());
  expect(host.textContent).toContain('Huurderskiosk geactiveerd');
  expect(sessionStorage.getItem('pending_qr_token')).toBeNull();
});
