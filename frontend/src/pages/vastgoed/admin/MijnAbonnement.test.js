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

async function setup() {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  await act(async () => root.render(<MemoryRouter initialEntries={['/kiosk']}><MijnAbonnement plansOnly /></MemoryRouter>));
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
