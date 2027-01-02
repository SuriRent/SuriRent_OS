import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { api } from '../lib/api';
import { kioskCheckoutReturnPath, saveKioskCheckout } from '../lib/kiosk-subscription-checkout';
import SubscriptionBell from './SubscriptionBell';

const mockCheckoutProps = jest.fn();
const mockPlanProps = jest.fn();
const originalMatchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia');
jest.mock('react-router-dom', () => {
  global.TextEncoder = require('util').TextEncoder;
  return jest.requireActual('react-router');
});
jest.mock('../lib/api', () => ({ api: { get: jest.fn(), post: jest.fn() } }));
jest.mock('../lib/admin-events', () => ({ useAdminEvents: jest.fn() }));
jest.mock('../lib/branded-nav', () => ({ useBrandedSlug: () => null }));
jest.mock('../pages/SaaSRegistrationPayment', () => ({
  __esModule: true,
  default: (props) => {
    mockCheckoutProps(props);
    return <div data-testid="checkout-content">Factuur {props.invoiceId}
      <button onClick={props.onBack}>Sluit checkout</button>
      <button onClick={props.onReset}>Andere methode</button>
    </div>;
  },
}));
jest.mock('../pages/vastgoed/admin/MijnAbonnement', () => ({
  __esModule: true,
  default: (props) => {
    mockPlanProps(props);
    if (props.trialOnly) return <div data-testid="mock-trial-choice">
      Proefkeuze <button onClick={props.onTrialChoice}>Bevestig en ga door</button>
    </div>;
    if (!props.plansOnly) return <div data-testid="mock-subscription-details">Volledig abonnement</div>;
    return <div data-testid="mock-plan-picker">Beschikbare pakketten</div>;
  },
}));

function Location() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}{location.search}{location.hash}</output>;
}

beforeEach(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: jest.fn((query) => ({ matches: window.innerWidth >= Number(query.match(/\d+/)[0]) })),
  });
  jest.clearAllMocks();
  sessionStorage.clear();
  api.get.mockImplementation((path) => {
    const data = {
      '/billing/me': { currency: 'SRD', plan: { name: 'Professional' }, monthly_amount: 3000 },
      '/billing/me/invoices': [{ id: 'invoice-123', amount: 3000, currency: 'SRD', status: 'open' }],
      '/saas-stripe/public-config': { enabled: true },
    };
    return Promise.resolve({ data: data[path] });
  });
});

afterEach(() => {
  if (originalMatchMedia) Object.defineProperty(window, 'matchMedia', originalMatchMedia);
  else delete window.matchMedia;
});

async function setup({ popup = true, path = '/kiosk?terminal=1#beheer' } = {}) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  await act(async () => root.render(
    <MemoryRouter initialEntries={[path]}>
      <header className="kiosk-ui" data-testid="kiosk-subscription-bell">
        <SubscriptionBell compact checkoutInPopup={popup} />
      </header>
      <Location />
    </MemoryRouter>,
  ));
  return { cleanup: async () => {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  } };
}
const find = (id) => document.querySelector(`[data-testid="${id}"]`);
const click = async (node) => act(async () => node.click());
async function openCheckout() {
  await click(find('subscription-bell-btn'));
  await click(find('subscription-pay-invoice-123'));
}

test('kiosk shows separate month labels, historical balance, payment history and the matching payment action', async () => {
  const get = api.get.getMockImplementation();
  api.get.mockImplementation((path) => path === '/billing/me/invoices' ? Promise.resolve({ data: [
    { id: 'historical', master_invoice: true, amount: 300, paid_amount: 100, balance_due: 200, status: 'open', currency: 'SRD', period_start: '2026-11-01', period_end: '2026-12-31' },
    { id: 'january', amount: 150, paid_amount: 0, status: 'open', currency: 'SRD', period_start: '2027-01-01', period_end: '2027-01-31', due_date: '2027-02-10' },
    { id: 'paid', amount: 150, paid_amount: 150, status: 'paid', currency: 'SRD', period_start: '2026-10-01', period_end: '2026-10-31' },
  ] }) : get(path));
  const { cleanup } = await setup();
  try {
    await click(find('subscription-bell-btn'));
    expect(find('subscription-bell-count').textContent).toBe('2');
    expect(find('subscription-open-total').textContent).toContain('SRD 350');
    expect(find('subscription-alert-historical').textContent).toContain('Historische verzamelfactuur');
    const january = find('subscription-alert-january');
    expect(january.textContent).toContain('Factuur januari 2027');
    expect(january.textContent).toContain('Openstaand: SRD 150');
    expect(january.textContent).toContain('Uiterlijk betalen: 10 feb 2027');
    expect(january.textContent).not.toContain('Nieuwe factuur');
    expect(find('subscription-invoice-history').textContent).toContain('Factuur oktober 2026');
    expect(find('subscription-pay-paid')).toBeNull();
    expect(find('subscription-panel-footer').querySelectorAll('button')).toHaveLength(1);
    const selector = find('subscription-invoice-select');
    expect([...selector.options].map((option) => option.value)).toEqual(['historical', 'january']);
    expect(selector.options[0].textContent).toContain('SRD 200');
    await act(async () => {
      selector.value = 'january';
      selector.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click(find('subscription-pay-january'));
    expect(mockCheckoutProps).toHaveBeenLastCalledWith(expect.objectContaining({ invoiceId: 'january' }));
    expect(api.post).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('kiosk separates the next invoice date from the existing invoice payment deadline', async () => {
  const get = api.get.getMockImplementation();
  api.get.mockImplementation((path) => {
    if (path === '/billing/me') return Promise.resolve({ data: {
      currency: 'SRD', plan: { name: 'Professional' }, monthly_amount: 150, renews_at: '2026-12-28',
    } });
    if (path === '/billing/me/invoices') return Promise.resolve({ data: [{
      id: 'december', amount: 135.48, status: 'open', currency: 'SRD',
      period_start: '2026-12-04', period_end: '2026-12-31', due_date: '2026-12-10',
    }] });
    return get(path);
  });
  const { cleanup } = await setup();
  try {
    await click(find('subscription-bell-btn'));
    const schedule = find('subscription-next-invoice').textContent;
    expect(schedule).toContain('Volgende factuurdatum: 28 dec 2026');
    expect(schedule).toContain('Dit is niet de betaaldeadline');
    expect(schedule).not.toContain('10 dec 2026');
    const invoice = find('subscription-alert-december').textContent;
    expect(invoice).toMatch(/(?:Uiterlijk betalen|Achterstallig sinds): 10 dec 2026/);
    expect(invoice).toContain('Betaaltermijn voor deze factuur.');
    expect(invoice).not.toContain('28 dec 2026');
  } finally { await cleanup(); }
});

test.each([
  [false, 4, 'Betaal binnen 4 dagen om beperkte toegang te voorkomen.'],
  [true, 0, 'Beheerfuncties zijn beperkt. Betaal alle achterstallige facturen om toegang te herstellen.'],
])('shows overdue warning inside the crown, restricted=%s', async (restricted, days, message) => {
  const get = api.get.getMockImplementation();
  api.get.mockImplementation((path) => path === '/billing/me' ? Promise.resolve({ data: {
    status: 'past_due', access_restricted: restricted, grace_days_left: days,
    currency: 'SRD', plan: { name: 'Professional' }, monthly_amount: 150,
  } }) : get(path));
  const { cleanup } = await setup();
  try {
    expect(find('subscription-bell-count')).not.toBeNull();
    expect(find('subscription-alert-past-due')).toBeNull();
    await click(find('subscription-bell-btn'));
    const alert = find('subscription-alert-past-due');
    expect(alert.textContent).toContain('Abonnementsbetaling achterstallig');
    expect(alert.textContent).toContain(message);
    expect(find('subscription-panel-body').firstElementChild).toBe(alert);
    expect(find('subscription-open-total').textContent).toContain('SRD 3.000,00');
    expect(find('subscription-pay-invoice-123')).not.toBeNull();
  } finally { await cleanup(); }
});

test('demo shows January invoicing separately from the January downgrade and existing December debt', async () => {
  const get = api.get.getMockImplementation();
  api.get.mockImplementation((path) => {
    if (path === '/billing/me') return Promise.resolve({ data: {
      status: 'active', currency: 'SRD', plan: { name: 'Professional', interval: 'month' },
      monthly_amount: 150, renews_at: '2026-12-28', pending_plan_id: 'starter',
      pending_plan: { name: 'Starter' }, pending_plan_effective_at: '2027-01-01',
    } });
    if (path === '/billing/me/invoices') return Promise.resolve({ data: [{
      id: 'december', invoice_schema: 'period', kind: 'subscription', charge_key: 'subscription:2026-12',
      amount: 135.48, balance_due: 135.48, status: 'open', currency: 'SRD',
      period_start: '2026-12-04', period_end: '2026-12-31', due_date: '2026-12-10',
    }] });
    return get(path);
  });
  const { cleanup } = await setup();
  try {
    await click(find('subscription-bell-btn'));
    const schedule = find('subscription-next-invoice').textContent;
    expect(schedule).toContain('Volgende factuurdatum: 28 jan 2027');
    expect(schedule).toContain('Uw huidige periode is al gefactureerd.');
    expect(schedule).not.toContain('28 dec 2026');
    expect(find('subscription-pending-change').textContent).toContain('Gaat in op 1 jan 2027');
    expect(find('subscription-open-total').textContent).toContain('SRD 135,48');
    expect(find('subscription-alert-december').textContent).toContain('10 dec 2026');
  } finally { await cleanup(); }
});

test('kiosk shows the pending target without presenting it as active and totals both open invoices', async () => {
  const get = api.get.getMockImplementation();
  api.get.mockImplementation((path) => {
    if (path === '/billing/me') return Promise.resolve({ data: {
      currency: 'SRD', plan_id: 'professional', plan: { name: 'Professional' }, monthly_amount: 150,
      pending_plan_id: 'starter', pending_plan: { name: 'Starter' },
    } });
    if (path === '/billing/me/invoices') return Promise.resolve({ data: [
      { id: 'change', kind: 'plan_change', plan: 'starter', amount: 90.32, paid_amount: 0, status: 'open', currency: 'SRD' },
      { id: 'existing', kind: 'subscription', amount: 135.48, paid_amount: 0, status: 'open', currency: 'SRD' },
    ] });
    return get(path);
  });
  const { cleanup } = await setup();
  try {
    await click(find('subscription-bell-btn'));
    expect(find('subscription-current-plan').textContent).toContain('Professional');
    expect(find('subscription-pending-change').textContent).toContain('Pakketwijziging naar StarterNog niet actief.');
    expect(find('subscription-alert-change').textContent).toContain('Aangevraagd pakket: Starter');
    expect(find('subscription-open-total').textContent).toContain('SRD 225,80');
    expect(api.post).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test.each([
  ['interval', { plan_id: 'custom-lifetime', plan: { name: 'Lifetime', interval: 'lifetime' } }],
  ['pakketnaam', { plan_id: 'lifetime', plan: { name: 'Lifetime' } }],
])('kiosk toont geen kroon voor een Lifetime-pakket op basis van %s', async (_match, currentPlan) => {
  const get = api.get.getMockImplementation();
  api.get.mockImplementation((path) => {
    if (path === '/billing/me') return Promise.resolve({ data: {
      ...currentPlan, currency: 'SRD', monthly_amount: 0,
    } });
    if (path === '/billing/me/invoices') return Promise.resolve({ data: [] });
    return get(path);
  });
  const { cleanup } = await setup();
  try {
    const trigger = find('subscription-bell-btn');
    expect(trigger.querySelector('.lucide-bell')).not.toBeNull();
    expect(trigger.querySelector('.lucide-crown')).toBeNull();
    await click(trigger);
    expect(find('subscription-current-plan').textContent).toContain('Lifetime');
    expect(find('subscription-panel').querySelector('.lucide-crown')).toBeNull();
  } finally { await cleanup(); }
});

test('kiosk keeps Pay below the scroll area and the package action inside the current plan', async () => {
  const originalGet = api.get.getMockImplementation();
  api.get.mockImplementation((path) => path === '/saas-stripe/public-config'
    ? Promise.resolve({ data: { enabled: false } }) : originalGet(path));
  const { cleanup } = await setup();
  try {
    await click(find('subscription-bell-btn'));
    const panel = find('subscription-panel');
    expect(panel.closest('[data-testid="kiosk-subscription-bell"]')).toBeNull();
    expect(panel.querySelectorAll('[data-testid^="subscription-pay-"]')).toHaveLength(1);
    expect(find('subscription-pay-invoice-123').textContent).toContain('Betalen');
    expect(find('subscription-change-plan').textContent).toContain('upgraden of downgraden');
    expect(find('subscription-current-plan').contains(find('subscription-change-plan'))).toBe(true);
    const body = find('subscription-panel-body');
    const footer = find('subscription-panel-footer');
    expect(body.contains(find('subscription-pay-invoice-123'))).toBe(false);
    expect(footer.contains(find('subscription-pay-invoice-123'))).toBe(true);
    expect(body.nextElementSibling).toBe(footer);
    expect(find('subscription-bell-btn').getAttribute('aria-label')).toContain('Abonnement');
    expect(find('subscription-bell-btn').querySelector('.lucide-crown')).not.toBeNull();
    expect(panel.textContent).not.toMatch(/Creditcard|iDEAL|Bankoverschrijving|Naar Mijn abonnement/);
    // A portalled panel must not be mistaken for an outside click.
    await act(async () => panel.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
    expect(find('subscription-panel')).toBe(panel);
    await click(find('subscription-panel-backdrop'));
    expect(find('subscription-panel')).toBeNull();
  } finally { await cleanup(); }
});

test('kiosk keeps package changes available without a payment footer when all invoices are paid', async () => {
  const get = api.get.getMockImplementation();
  api.get.mockImplementation((path) => path === '/billing/me/invoices'
    ? Promise.resolve({ data: [{ id: 'paid', amount: 3000, currency: 'SRD', status: 'paid' }] }) : get(path));
  const { cleanup } = await setup();
  try {
    await click(find('subscription-bell-btn'));
    expect(find('subscription-panel-footer')).toBeNull();
    expect(find('subscription-invoice-select')).toBeNull();
    expect(find('subscription-current-plan').contains(find('subscription-change-plan'))).toBe(true);
    await click(find('subscription-change-plan'));
    expect(find('subscription-plans')).not.toBeNull();
    expect(api.post).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('Pay opens the matching invoice in one modal without leaving the kiosk or creating a payment', async () => {
  const { cleanup } = await setup();
  try {
    await openCheckout();
    expect(find('subscription-panel')).toBeNull();
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(find('checkout-content').textContent).toContain('invoice-123');
    expect(mockCheckoutProps).toHaveBeenLastCalledWith(expect.objectContaining({ invoiceId: 'invoice-123', embedded: true }));
    expect(find('location').textContent).toBe('/kiosk?terminal=1#beheer');
    expect(api.post).not.toHaveBeenCalled();
    expect(document.activeElement.getAttribute('aria-label')).toBe('Betaalvenster sluiten');
    const last = find('checkout-content').querySelectorAll('button')[1];
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true })));
    expect(document.activeElement).toBe(last);
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true })));
    expect(document.activeElement.getAttribute('aria-label')).toBe('Betaalvenster sluiten');
  } finally { await cleanup(); }
});

test('mobile overview, package choices and checkout fill the viewport without leaving the kiosk', async () => {
  const originalWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
  const originalViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport');
  const viewport = Object.assign(new EventTarget(), { width: 390, height: 700, offsetTop: 0, offsetLeft: 0 });
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
  const { cleanup } = await setup();
  try {
    await click(find('subscription-bell-btn'));
    await act(async () => new Promise(requestAnimationFrame));
    expect(find('subscription-panel').style.width).toBe('390px');
    expect(find('subscription-panel').style.height).toBe('700px');
    await click(find('subscription-change-plan'));
    await act(async () => new Promise(requestAnimationFrame));
    expect(find('subscription-panel')).toBeNull();
    expect(find('subscription-plans').style.height).toBe('700px');
    expect(mockPlanProps).toHaveBeenLastCalledWith(expect.objectContaining({ plansOnly: true }));
    expect(find('location').textContent).toBe('/kiosk?terminal=1#beheer');
    await click(document.querySelector('[aria-label="Pakketkeuze sluiten"]'));
    expect(find('subscription-plans')).toBeNull();
    expect(document.activeElement).toBe(find('subscription-bell-btn'));
    await openCheckout();
    await act(async () => new Promise(requestAnimationFrame));
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog.style.width).toBe('390px');
    expect(dialog.style.height).toBe('700px');
    expect(dialog.style.top).toBe('0px');
    expect(dialog.style.left).toBe('0px');
    viewport.height = 450;
    viewport.offsetTop = 20;
    await act(async () => {
      viewport.dispatchEvent(new Event('resize'));
      await new Promise(requestAnimationFrame);
    });
    expect(dialog.style.height).toBe('450px');
    expect(dialog.style.top).toBe('20px');
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
      await new Promise(requestAnimationFrame);
    });
    expect(dialog.style.position).toBe('');
    expect(dialog.style.width).toBe('');
    expect(dialog.style.height).toBe('');
    expect(dialog.style.top).toBe('');
    expect(dialog.style.left).toBe('');
    expect(find('subscription-checkout-footer')).not.toBeNull();
    expect(find('location').textContent).toBe('/kiosk?terminal=1#beheer');
    expect(api.post).not.toHaveBeenCalled();
  } finally {
    await cleanup();
    Object.defineProperty(window, 'innerWidth', originalWidth);
    if (originalViewport) Object.defineProperty(window, 'visualViewport', originalViewport);
    else delete window.visualViewport;
  }
});

test.each([4817.74, undefined])('the subscription alert distinguishes the payable balance from the invoice total: %s', async (balanceDue) => {
  const originalGet = api.get.getMockImplementation();
  api.get.mockImplementation((path) => path === '/billing/me/invoices'
    ? Promise.resolve({ data: [{
      id: 'invoice-123', amount: 7720.97, paid_amount: 2903.23, balance_due: balanceDue,
      currency: 'SRD', status: 'open',
    }] }) : originalGet(path));
  const { cleanup } = await setup();
  try {
    await click(find('subscription-bell-btn'));
    expect(find('subscription-panel').textContent).toContain('SRD 4.817,74');
    expect(find('subscription-panel').textContent).toContain('Factuurbedrag: SRD 7.720,97');
    expect(find('subscription-panel').textContent).toContain('Betaald: SRD 2.903,23');
    expect(find('subscription-panel').textContent).toContain('Openstaand: SRD 4.817,74');
    expect(api.post).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test.each(['escape', 'close', 'backdrop'])('%s closes the popup, refreshes billing and restores focus', async (action) => {
  const { cleanup } = await setup();
  try {
    await openCheckout();
    const previousLoads = api.get.mock.calls.filter(([path]) => path === '/billing/me').length;
    if (action === 'escape') {
      await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    } else {
      await click(action === 'close' ? document.querySelector('[aria-label="Betaalvenster sluiten"]') : find('subscription-checkout-backdrop'));
    }
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(find('location').textContent).toBe('/kiosk?terminal=1#beheer');
    expect(api.get.mock.calls.filter(([path]) => path === '/billing/me').length).toBe(previousLoads + 1);
    expect(document.activeElement).toBe(find('subscription-bell-btn'));
    expect(kioskCheckoutReturnPath('invoice-123', new URLSearchParams('provider=mope&transaction_id=tx'))).toBeNull();
  } finally { await cleanup(); }
});

test('a provider return reopens the popup and closing preserves the branded kiosk URL', async () => {
  saveKioskCheckout('invoice-123', '/c/test/kiosk?terminal=1#beheer');
  const { cleanup } = await setup({
    path: '/c/test/kiosk?terminal=1&subscription_checkout=invoice-123&provider=uni5pay&transaction_id=tx#beheer',
  });
  try {
    expect(find('checkout-content')).not.toBeNull();
    await click(find('checkout-content').querySelectorAll('button')[1]);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(find('location').textContent).toBe('/c/test/kiosk?terminal=1#beheer');
    await click(document.querySelector('[aria-label="Betaalvenster sluiten"]'));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(find('location').textContent).toBe('/c/test/kiosk?terminal=1#beheer');
    expect(api.post).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('package changes stay available when there are no unpaid invoices', async () => {
  const get = api.get.getMockImplementation();
  api.get.mockImplementation((path) => path === '/billing/me/invoices'
    ? Promise.resolve({ data: [] }) : get(path));
  const { cleanup } = await setup();
  try {
    await click(find('subscription-bell-btn'));
    expect(find('subscription-empty')).not.toBeNull();
    await click(find('subscription-change-plan'));
    expect(find('mock-plan-picker')).not.toBeNull();
    expect(find('location').textContent).toBe('/kiosk?terminal=1#beheer');
    expect(api.post).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('trial choice is shown in the crown and a confirmed invoice is immediately payable', async () => {
  const get = api.get.getMockImplementation();
  let confirmed = false;
  api.get.mockImplementation((path) => {
    if (path === '/billing/me') return Promise.resolve({ data: {
      currency: 'SRD', status: confirmed ? 'expired' : 'trial', trial_requires_consent: true,
      trial_consent_recorded: confirmed,
      plan: { name: 'Starter' }, monthly_amount: 100,
    } });
    if (path === '/billing/me/invoices') return Promise.resolve({ data: confirmed
      ? [{ id: 'new-invoice', amount: 100, currency: 'SRD', status: 'open' }] : [] });
    return get(path);
  });
  const { cleanup } = await setup();
  try {
    await click(find('subscription-bell-btn'));
    expect(find('mock-trial-choice')).not.toBeNull();
    expect(find('subscription-alert-trial').textContent).toContain('Kies zelf of u wilt doorgaan');
    confirmed = true;
    await click(find('mock-trial-choice').querySelector('button'));
    expect(find('mock-trial-choice')).toBeNull();
    expect(find('subscription-pay-new-invoice')).not.toBeNull();
    expect(find('subscription-panel').textContent).not.toContain('Kies of u wilt doorgaan');
  } finally { await cleanup(); }
});

test.each([14, 7, null])('the crown shows a red notification for a pending trial choice with %s days left', async (daysLeft) => {
  const get = api.get.getMockImplementation();
  api.get.mockImplementation((path) => {
    if (path === '/billing/me') return Promise.resolve({ data: {
      currency: 'SRD', status: 'trial', days_left: daysLeft,
      trial_requires_consent: true, trial_consent_recorded: false,
    } });
    if (path === '/billing/me/invoices') return Promise.resolve({ data: [] });
    return get(path);
  });
  const { cleanup } = await setup();
  try {
    const badge = find('subscription-bell-count');
    expect(badge.textContent).toBe('1');
    expect(badge.classList.contains('bg-red-500')).toBe(true);
    expect(find('subscription-bell-btn').getAttribute('aria-label')).toContain('1 melding');
    await click(find('subscription-bell-btn'));
    expect(find('subscription-alert-trial').textContent).toContain('Kies zelf of u wilt doorgaan');
    expect(find('mock-trial-choice')).not.toBeNull();
  } finally { await cleanup(); }
});

test('the crown has no badge when a trial choice was already made and no other notification exists', async () => {
  const get = api.get.getMockImplementation();
  api.get.mockImplementation((path) => {
    if (path === '/billing/me') return Promise.resolve({ data: {
      currency: 'SRD', status: 'trial', days_left: 14,
      trial_requires_consent: true, trial_consent_recorded: true,
    } });
    if (path === '/billing/me/invoices') return Promise.resolve({ data: [] });
    return get(path);
  });
  const { cleanup } = await setup();
  try { expect(find('subscription-bell-count')).toBeNull(); } finally { await cleanup(); }
});

test('an open invoice also gives the crown a red notification badge', async () => {
  const { cleanup } = await setup();
  try {
    expect(find('subscription-bell-count').textContent).toBe('1');
    expect(find('subscription-bell-count').classList.contains('bg-red-500')).toBe(true);
    await click(find('subscription-bell-btn'));
    expect(find('subscription-alert-invoice-123')).not.toBeNull();
  } finally { await cleanup(); }
});

test.each([
  ['/c/test/kiosk?terminal=1&subscription=1#beheer', '/c/test/kiosk?terminal=1#beheer'],
  ['/kiosk?terminal=1&admin=instellingen#abonnement', '/kiosk?terminal=1'],
])('subscription link %s opens the crown and preserves other navigation state', async (path, expected) => {
  const { cleanup } = await setup({ path });
  try {
    expect(find('subscription-panel')).not.toBeNull();
    const url = new URL(expected, 'https://example.test');
    url.searchParams.set('subscription', '1');
    expect(find('location').textContent).toBe(`${url.pathname}${url.search}${url.hash}`);
    await click(find('subscription-manage'));
    expect(find('mock-subscription-details')).not.toBeNull();
    expect(mockPlanProps).toHaveBeenLastCalledWith(expect.objectContaining({
      returnTo: `${url.pathname}${url.search}${url.hash}`,
    }));
    await click(document.querySelector('[aria-label="Abonnementsbeheer sluiten"]'));
    expect(find('subscription-panel')).not.toBeNull();
    await click(find('subscription-panel-close'));
    expect(find('location').textContent).toBe(expected);
  } finally { await cleanup(); }
});

test('the regular admin bell keeps its existing payment links', async () => {
  const { cleanup } = await setup({ popup: false, path: '/admin' });
  try {
    await click(find('subscription-bell-btn'));
    expect(find('subscription-panel-open').textContent).toContain('Naar Mijn abonnement');
    expect(find('subscription-pay-invoice-123')).toBeNull();
    await click(find('subscription-pay-card-invoice-123'));
    expect(find('location').textContent).toContain('/saas/checkout/invoice-123?method=card');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  } finally { await cleanup(); }
});

test('blocked session storage shows an error instead of opening a checkout that cannot return to the kiosk', async () => {
  const { cleanup } = await setup();
  const storage = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Storage blocked'); });
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await openCheckout();
    expect(find('subscription-panel').querySelector('[role="alert"]').textContent).toContain('Sta sessieopslag toe');
    expect(find('subscription-checkout')).toBeNull();
    expect(find('location').textContent).toBe('/kiosk?terminal=1#beheer');
    expect(api.post).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalled();
  } finally { storage.mockRestore(); log.mockRestore(); await cleanup(); }
});
