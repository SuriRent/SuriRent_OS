import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { api } from '../../../lib/api';
import { useAuth } from '../../../lib/auth';
import MijnAbonnement from './MijnAbonnement';

jest.mock('react-router-dom', () => {
  global.TextEncoder = require('util').TextEncoder;
  return jest.requireActual('react-router');
});
jest.mock('../../../lib/api', () => ({
  api: { get: jest.fn(), put: jest.fn() },
  formatError: (error) => error.message,
}));
jest.mock('../../../lib/auth', () => ({ useAuth: jest.fn() }));
jest.mock('../../../lib/auto-refresh', () => ({ useAutoRefresh: jest.fn() }));
jest.mock('../../../lib/swr', () => ({
  readSeed: () => null,
  writeSeed: (key, value) => value,
}));

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers();
  useAuth.mockReturnValue({ refresh: jest.fn() });
  api.get.mockImplementation((path) => {
    const data = {
      '/billing/me': { plan_id: 'pro', monthly_amount: 150, currency: 'SRD', status: 'active' },
      '/billing/me/plans': [
        { id: 'starter', name: 'Starter', amount: 75, currency: 'SRD' },
        { id: 'pro', name: 'Professional', amount: 150, currency: 'SRD' },
        { id: 'enterprise', name: 'Enterprise', amount: 300, currency: 'SRD' },
      ],
      '/billing/bank-details': { enabled: false },
      '/billing/me/invoices': [],
      '/billing/me/payments': [],
      '/billing/me/autopay': { enabled: false },
      '/saas-stripe/public-config': { enabled: false },
      '/saas-uni5pay/public-config': { enabled: false },
    };
    if (!(path in data)) throw new Error(`Unexpected request: ${path}`);
    return Promise.resolve({ data: data[path] });
  });
});
afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

async function setup(plansOnly = true) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  await act(async () => root.render(<MemoryRouter initialEntries={['/kiosk']}><MijnAbonnement plansOnly={plansOnly} /></MemoryRouter>));
  return { host, cleanup: async () => {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  } };
}

test.each([
  ['enterprise', 'immediately', 'opwaarderen', true],
  ['starter', 'next_renewal', 'downgraden', false],
])('package picker confirms and applies the existing %s plan flow', async (id, effective, word, refresh) => {
  const confirm = jest.spyOn(window, 'confirm').mockReturnValue(true);
  api.put.mockResolvedValue({ data: { effective, renews_at: '2027-01-01' } });
  const { host, cleanup } = await setup();
  try {
    expect(host.querySelector('[data-testid="subscription-plan-picker"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="plan-select-pro"]')).toBeNull();
    expect(host.querySelector('[data-testid="my-sub-tabs"]')).toBeNull();
    expect(host.querySelector('[data-testid="saas-online-pay-box"]')).toBeNull();
    expect(host.textContent).not.toContain('Abonnement opzeggen');
    expect(api.put).not.toHaveBeenCalled();
    await act(async () => host.querySelector(`[data-testid="plan-select-${id}"]`).click());
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining(word));
    expect(api.put).toHaveBeenCalledWith('/billing/me/plan', { plan: id });
    expect(host.querySelector('[data-testid="my-sub-msg"]')).not.toBeNull();
    expect(useAuth().refresh).toHaveBeenCalledTimes(refresh ? 1 : 0);
  } finally { await cleanup(); }
});

test('declining a plan change leaves the subscription unchanged', async () => {
  jest.spyOn(window, 'confirm').mockReturnValue(false);
  const { host, cleanup } = await setup();
  try {
    await act(async () => host.querySelector('[data-testid="plan-select-enterprise"]').click());
    expect(api.put).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('package loading failures are shown in the picker', async () => {
  const get = api.get.getMockImplementation();
  api.get.mockImplementation((path) => path === '/billing/me/plans'
    ? Promise.reject(new Error('Pakketten laden mislukt')) : get(path));
  const { host, cleanup } = await setup();
  try {
    expect(host.querySelector('[role="alert"]').textContent).toBe('Pakketten laden mislukt');
    expect(api.put).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('invoice overview separates monthly invoices and keeps a historical invoice and its balance visible', async () => {
  const get = api.get.getMockImplementation();
  api.get.mockImplementation((path) => path === '/billing/me/invoices' ? Promise.resolve({ data: [
    { id: 'old', master_invoice: true, period_start: '2026-11-01', period_end: '2026-12-31', amount: 300, paid_amount: 100, balance_due: 200, status: 'open', currency: 'SRD' },
    { id: 'january', invoice_number: 'INV-JANUARY', period_start: '2027-01-01', period_end: '2027-01-31', due_date: '2027-02-10', amount: 150, paid_amount: 0, balance_due: 150, status: 'open', currency: 'SRD' },
    { id: 'paid', period_start: '2026-10-01', period_end: '2026-10-31', amount: 150, paid_amount: 150, status: 'paid', currency: 'SRD' },
  ] }) : get(path));
  const { host, cleanup } = await setup(false);
  try {
    const selection = host.querySelector('[data-testid="saas-online-pay-box"]');
    expect(selection.querySelector('[data-testid="saas-pay-amount"]').textContent).toBe('SRD 350');
    expect(selection.querySelector('[data-testid="saas-pay-row-old"]').textContent).toContain('SRD 200');
    expect(selection.querySelector('[data-testid="saas-pay-row-january"]').textContent).toContain('Factuur januari 2027');
    await act(async () => selection.querySelector('[data-testid="saas-pay-check-january"]').click());
    expect(selection.querySelector('[data-testid="saas-pay-amount"]').textContent).toBe('SRD 200');
    const list = host.querySelector('[data-testid="my-invoices-list"]');
    expect(list.textContent).toContain('Totaal openstaand: SRD 350');
    expect(list.querySelector('[data-testid="my-invoice-old"]').textContent).toContain('Historische verzamelfactuur');
    const january = list.querySelector('[data-testid="my-invoice-january"]');
    expect(january.textContent).toContain('Factuur januari 2027');
    expect(january.textContent).toContain('INV-JANUARY');
    expect(january.textContent).toContain('Factuurbedrag: SRD 150');
    expect(january.textContent).toContain('Betaald: SRD 0');
    expect(january.textContent).toContain('Openstaand: SRD 150');
    expect(list.querySelector('[data-testid="my-invoice-paid"]').textContent).toContain('Betaald');
    expect(list.textContent).not.toContain('â†');
    expect(api.put).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('combined checkout keeps different currencies separate and blocks a mixed-currency selection', async () => {
  const get = api.get.getMockImplementation();
  api.get.mockImplementation((path) => {
    if (path === '/saas-stripe/public-config') return Promise.resolve({ data: { enabled: true } });
    if (path === '/billing/me/invoices') return Promise.resolve({ data: [
      { id: 'srd', amount: 150, status: 'open', currency: 'SRD', period_start: '2027-01-01', period_end: '2027-01-31' },
      { id: 'eur', amount: 50, status: 'open', currency: 'EUR', period_start: '2027-02-01', period_end: '2027-02-28' },
    ] });
    return get(path);
  });
  const { host, cleanup } = await setup(false);
  try {
    const banner = host.querySelector('[data-testid="saas-online-pay-box"]');
    expect(banner.querySelector('[role="alert"]').textContent).toContain('1 valuta');
    expect(banner.querySelector('[data-testid="saas-pay-card-btn"]').disabled).toBe(true);
    await act(async () => banner.querySelector('[data-testid="saas-pay-check-eur"]').click());
    expect(banner.querySelector('[role="alert"]')).toBeNull();
    expect(banner.querySelector('[data-testid="saas-pay-card-btn"]').disabled).toBe(false);
    expect(banner.querySelector('[data-testid="saas-pay-amount"]').textContent).toBe('SRD 150');
  } finally { await cleanup(); }
});
