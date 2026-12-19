import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../../../lib/api';
import { activeInstellingenSection, availableInstellingenSections } from './instellingenSections';
import Uni5PayCompanySettings from './Uni5PayCompanySettings';

jest.mock('../../../lib/api', () => ({
  api: { get: jest.fn(), put: jest.fn() },
  formatError: (error) => error.message,
}));

beforeEach(() => {
  jest.clearAllMocks();
  api.get.mockResolvedValue({ data: { mode: 'test', enabled: false, test_api_key_set: true, test_api_key_masked: 'test...key' } });
  api.put.mockResolvedValue({ data: { ok: true } });
});

async function setup() {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  await act(async () => root.render(<Uni5PayCompanySettings />));
  return { host, cleanup: async () => {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  } };
}

test('company settings save only to the company endpoint and retain blank keys', async () => {
  const { host, cleanup } = await setup();
  try {
    const input = host.querySelector('[data-testid="company-uni5pay-test-key"]');
    expect(input.type).toBe('password');
    expect(input.value).toBe('');
    expect(host.querySelector('[data-testid="company-uni5pay-mode-test"]').getAttribute('aria-pressed')).toBe('true');
    await act(async () => host.querySelector('[data-testid="company-uni5pay-enabled"]').click());
    await act(async () => host.querySelector('[data-testid="company-uni5pay-save"]').click());
    expect(api.put).toHaveBeenCalledWith('/company/uni5pay-config', {
      mode: 'test', enabled: true, test_api_key: '', live_api_key: '',
    });
    expect(host.querySelector('[data-testid="company-uni5pay-message"]').textContent).toContain('opgeslagen');
    await act(async () => host.querySelector('[data-testid="company-uni5pay-mode-live"]').click());
    expect(host.textContent).toContain('Live-modus gebruikt echte betalingen');
  } finally { await cleanup(); }
});

test('configuration failures are visible instead of leaving a loading spinner', async () => {
  api.get.mockRejectedValue(new Error('Instellingen niet bereikbaar'));
  const { host, cleanup } = await setup();
  try {
    expect(host.querySelector('[role="alert"]').textContent).toContain('Instellingen niet bereikbaar');
    expect(host.querySelector('[data-testid="company-uni5pay-save"]')).toBeNull();
  } finally { await cleanup(); }
});

test('payment settings remain available without an online provider entitlement', () => {
  const limits = { allow_uni5pay: true, allow_stripe: false, allow_mope: false };
  expect(availableInstellingenSections(limits).some((section) => section.id === 'betaalmethoden')).toBe(true);
  expect(activeInstellingenSection('#uni5pay', limits)).toBe('betaalmethoden');
  expect(availableInstellingenSections({}).some((section) => section.id === 'betaalmethoden')).toBe(true);
  expect(activeInstellingenSection('#betaalmethoden', {})).toBe('betaalmethoden');
  expect(activeInstellingenSection('#uni5pay', {})).toBe('betaalmethoden');
});
