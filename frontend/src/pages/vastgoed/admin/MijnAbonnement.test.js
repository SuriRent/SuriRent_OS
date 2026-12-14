import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { api } from '../../../lib/api';
import { useAuth } from '../../../lib/auth';
import MijnAbonnement from './MijnAbonnement';

jest.mock('react-router-dom', () => {
  global.TextEncoder = require('util').TextEncoder;
  return jest.requireActual('react-router');
});
jest.mock('../../../lib/api', () => ({
  api: { get: jest.fn(), put: jest.fn(), post: jest.fn() },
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

function Location() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}{location.search}{location.hash}</output>;
}

async function setup(plansOnly = true, extraProps = {}, path = '/kiosk') {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  await act(async () => root.render(<MemoryRouter initialEntries={[path]}><MijnAbonnement plansOnly={plansOnly} {...extraProps} /><Location /></MemoryRouter>));
  return { host, cleanup: async () => {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  } };
}

test('schakelaar voor automatisch betalen bewaart de gekozen stand', async () => {
  const card = { brand: 'visa', last4: '1234', exp_month: 12, exp_year: 2030 };
  const get = api.get.getMockImplementation();
  api.get.mockImplementation((path) => {
    if (path === '/saas-stripe/public-config') return Promise.resolve({ data: { enabled: true } });
    if (path === '/billing/me/autopay') return Promise.resolve({ data: { enabled: false, card } });
    return get(path);
  });
  api.put.mockResolvedValue({ data: { enabled: true, card } });
  const { host, cleanup } = await setup(false);
  try {
    const toggle = host.querySelector('[data-testid="autopay-toggle"]');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    await act(async () => toggle.click());
    expect(api.put).toHaveBeenCalledWith('/billing/me/autopay', { enabled: true });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  } finally {
    await cleanup();
  }
});

test.each([
  ['continue', false], ['decline', false], ['continue', true], ['decline', true],
])('trial choice %s (compact: %s) does not create an invoice before a decision', async (choice, trialOnly) => {
  const offer = {
    plan_id: 'pro', plan_name: 'Professional', interval: 'month', regular_amount: 310,
    amount: 170, currency: 'SRD', period_start: '2026-12-15T00:00:00+00:00',
    period_end: '2026-12-31T00:00:00+00:00', due_date: '2027-01-10', next_invoice_at: '2027-01-28T00:00:00+00:00',
  };
  const get = api.get.getMockImplementation();
  api.get.mockImplementation((path) => {
    if (path === '/billing/me/trial-offer') return Promise.resolve({ data: offer });
    if (path === '/billing/me') return Promise.resolve({ data: {
      plan_id: 'pro', monthly_amount: 310, currency: 'SRD', status: 'expired',
      trial_requires_consent: true, trial_consent_recorded: false,
    } });
    return get(path);
  });
  api.post.mockResolvedValue({ data: { ok: true } });
  jest.spyOn(window, 'confirm').mockReturnValue(true);
  const onTrialChoice = jest.fn();
  const { host, cleanup } = await setup(false, { trialOnly, onTrialChoice });
  try {
    expect(api.post).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="trial-offer"]').textContent).toContain('SRD 170');
    expect(host.querySelector('[data-testid="trial-offer"]').textContent).toContain('15 dec 2026');
    expect(host.textContent).toContain('SRD 310');
    expect(host.textContent).not.toContain('Alles is betaald');
    await act(async () => host.querySelector(`[data-testid="trial-${choice}"]`).click());
    expect(onTrialChoice).toHaveBeenCalledTimes(1);
    if (choice === 'continue') {
      expect(api.post).toHaveBeenCalledWith('/billing/me/trial-continue', { offer });
    } else {
      expect(api.post).toHaveBeenCalledWith('/billing/me/trial-decline');
      expect(api.post).not.toHaveBeenCalledWith('/billing/me/trial-continue', expect.anything());
    }
  } finally { await cleanup(); }
});

test.each([
  ['saas-pay-card-btn', '/c/bedrijf/saas/checkout/selectie', 'method=card'],
  ['saas-pay-uni5pay-link-btn', '/c/bedrijf/saas/uni5pay/selectie', 'method=link'],
  ['saas-pay-bank-btn', '/c/bedrijf/saas/bank-checkout/invoice-1', 'back='],
])('payment %s preserves branded kiosk return', async (button, expectedPath, query) => {
  const get = api.get.getMockImplementation();
  api.get.mockImplementation((path) => {
    if (path === '/billing/me/invoices') return Promise.resolve({ data: [
      { id: 'invoice-1', status: 'open', amount: 100, currency: 'SRD' },
    ] });
    if (path === '/billing/bank-details' || path === '/saas-stripe/public-config' || path === '/saas-uni5pay/public-config') {
      return Promise.resolve({ data: { enabled: true } });
    }
    return get(path);
  });
  const back = '/c/bedrijf/kiosk?terminal=1&subscription=1#beheer';
  const { host, cleanup } = await setup(false, { returnTo: back }, '/c/bedrijf/kiosk?terminal=1#beheer');
  try {
    await act(async () => host.querySelector(`[data-testid="${button}"]`).click());
    const url = new URL(host.querySelector('[data-testid="location"]').textContent, 'https://example.test');
    expect(url.pathname).toBe(expectedPath);
    expect(url.search).toContain(query);
    expect(url.searchParams.get('back')).toBe(back);
  } finally { await cleanup(); }
});

test.each([
  ['enterprise', 'immediately', 'opwaarderen', true],
  ['enterprise', 'immediate', 'opwaarderen', true],
  ['starter', 'after_payment', 'downgraden', false],
  ['starter', 'already_active', 'downgraden', false],
  ['starter', 'next_renewal', 'downgraden', false],
])('package picker confirms and applies the existing %s plan flow', async (id, effective, word, refresh) => {
  const confirm = jest.spyOn(window, 'confirm').mockReturnValue(true);
  api.put.mockResolvedValue({ data: { effective, effective_at: '2027-01-01', renews_at: '2026-12-28' } });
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
    const message = host.querySelector('[data-testid="my-sub-msg"]').textContent;
    if (effective === 'after_payment') {
      expect(message).toContain('wordt actief zodra de pakketwijzigingsfactuur volledig betaald is');
      expect(message).not.toContain('vernieuwing');
    } else if (effective === 'next_renewal') {
      expect(message).toContain('1 jan 2027');
    } else if (effective === 'already_active') {
      expect(message).toContain('is al uw huidige pakket');
    } else {
      expect(message).toContain('Pakket gewijzigd naar Enterprise.');
    }
    expect(message).not.toMatch(/â|Invalid Date/);
    expect(useAuth().refresh).toHaveBeenCalledTimes(refresh ? 1 : 0);
  } finally { await cleanup(); }
});

test('after-payment response needs no renewal date and the pending package stays distinct from the active one', async () => {
  jest.spyOn(window, 'confirm').mockReturnValue(true);
  const get = api.get.getMockImplementation();
  let requested = false;
  api.put.mockImplementation(async () => {
    requested = true;
    return { data: { effective: 'after_payment', pending_plan: 'starter' } };
  });
  api.get.mockImplementation(async (path) => {
    const response = await get(path);
    if (path === '/billing/me' && requested) response.data = {
      ...response.data, pending_plan_id: 'starter', pending_plan: { name: 'Starter' },
    };
    return response;
  });
  const { host, cleanup } = await setup();
  try {
    await act(async () => host.querySelector('[data-testid="plan-select-starter"]').click());
    expect(host.querySelector('[data-testid="my-sub-msg"]').textContent).toContain('Pakketwijziging naar Starter aangevraagd.');
    expect(host.textContent).not.toMatch(/â|Invalid Date|vernieuwing op/);
    expect(host.querySelector('[data-testid="subscription-pending-plan"]').textContent).toContain('Aangevraagd: Starter');
    expect(host.querySelector('[data-testid="plan-card-starter"]').textContent).toContain('Aangevraagd - nog niet actief');
    expect(host.querySelector('[data-testid="plan-select-starter"]')).toBeNull();
    expect(host.querySelector('[data-testid="plan-card-pro"]').textContent).toContain('Uw huidige pakket');
    expect(useAuth().refresh).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('scheduled change without a date explicitly reports the missing activation date', async () => {
  jest.spyOn(window, 'confirm').mockReturnValue(true);
  api.put.mockResolvedValue({ data: { effective: 'next_renewal' } });
  const { host, cleanup } = await setup();
  try {
    await act(async () => host.querySelector('[data-testid="plan-select-starter"]').click());
    expect(host.querySelector('[data-testid="my-sub-msg"]').textContent).toContain('De ingangsdatum is niet opgegeven.');
    expect(host.textContent).not.toMatch(/â|Invalid Date/);
  } finally { await cleanup(); }
});

test('scheduled downgrade shows its effective date instead of asking for payment', async () => {
  const get = api.get.getMockImplementation();
  api.get.mockImplementation(async (path) => {
    const response = await get(path);
    if (path === '/billing/me') response.data = {
      ...response.data, pending_plan_id: 'starter', pending_plan: { name: 'Starter' },
      pending_plan_effective_at: '2027-01-01', renews_at: '2026-12-28',
    };
    return response;
  });
  const { host, cleanup } = await setup();
  try {
    const pending = host.querySelector('[data-testid="subscription-pending-plan"]');
    expect(pending.textContent).toContain('Gaat in op 1 jan 2027.');
    expect(pending.textContent).not.toContain('Betaal');
    expect(host.querySelector('[data-testid="plan-card-starter"]').textContent).toContain('Geplande pakketwijziging');
    expect(host.querySelector('[data-testid="plan-select-starter"]')).toBeNull();
    expect(host.querySelector('[data-testid="plan-card-pro"]').textContent).toContain('Uw huidige pakket');
    expect(api.put).not.toHaveBeenCalled();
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
