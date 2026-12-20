import { act } from 'react';
import { createRoot } from 'react-dom/client';
import InstellingenHub, { PaymentMethodsSettings, RENDER } from './InstellingenHub';
import { api } from '../../../lib/api';
import { useAuth } from '../../../lib/auth';
import { useLocation } from 'react-router-dom';

jest.mock('react-router-dom', () => ({
  useLocation: jest.fn(), useNavigate: jest.fn(), useSearchParams: jest.fn(), Link: () => null,
}));
jest.mock('../../../lib/auth', () => ({ useAuth: jest.fn() }));
jest.mock('../../../lib/api', () => ({
  api: { get: jest.fn(), put: jest.fn(), post: jest.fn() },
  formatError: (error) => error.message,
}));
jest.mock('../../../lib/swr', () => ({ readSeed: () => null, writeSeed: (_key, value) => value, prefetchApi: jest.fn() }));
jest.mock('../../../lib/auto-refresh', () => ({ useAutoRefresh: jest.fn() }));

let host, root, previous, configs;

beforeEach(async () => {
  jest.clearAllMocks();
  configs = {
    '/company/uni5pay-config': { mode: 'test', enabled: false, test_api_key_set: false, live_api_key_set: false },
    '/company/stripe-config': { mode: 'test', enabled: false, card: true, ideal: true, test: { publishable_key: '' }, live: { publishable_key: '' } },
    '/company/mope-config': { enabled: false, token_set: false },
    '/settings/pos-live-connectors/availability': { enabled: false, has_connectors: false },
  };
  useAuth.mockReturnValue({ activeCompany: { limits: { allow_uni5pay: true, allow_stripe: true, allow_mope: true } } });
  api.get.mockImplementation(async (path) => ({ data: configs[path] }));
  api.put.mockResolvedValue({ data: { ok: true } });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
});

test('één opslaanknop bewaart alleen gewijzigde koppelingen en herprobeert geen succesvolle aanvraag', async () => {
  api.put.mockImplementation(async (path, data) => {
    if (path === '/company/uni5pay-config') configs[path] = { ...configs[path], enabled: data.enabled };
    if (path === '/company/stripe-config') throw new Error('Stripe niet bereikbaar');
    return { data: { ok: true } };
  });
  await act(async () => root.render(<PaymentMethodsSettings kiosk />));
  expect(host.querySelectorAll('[data-testid="payment-methods-save"]')).toHaveLength(1);
  expect(host.querySelector('[data-testid="company-uni5pay-save"]')).toBeNull();
  expect(host.querySelector('[data-testid="company-stripe-save-btn"]')).toBeNull();
  expect(host.querySelector('[data-testid="company-mope-save"]')).toBeNull();
  await act(async () => host.querySelector('[data-testid="company-uni5pay-enabled"]').click());
  await act(async () => host.querySelector('[data-testid="company-stripe-ideal-toggle"]').click());
  await act(async () => host.querySelector('[data-testid="payment-methods-save"]').click());
  expect(api.put).toHaveBeenCalledTimes(2);
  expect(api.put).toHaveBeenCalledWith('/company/uni5pay-config', expect.objectContaining({ enabled: true, test_api_key: '', live_api_key: '' }));
  expect(api.put).toHaveBeenCalledWith('/company/stripe-config', expect.objectContaining({ ideal: false }));
  expect(host.querySelector('[role="alert"]').textContent).toContain('Uni5Pay opgeslagen.');
  expect(host.querySelector('[role="alert"]').textContent).toContain('Stripe niet bereikbaar');

  api.put.mockResolvedValue({ data: { ok: true } });
  await act(async () => host.querySelector('[data-testid="payment-methods-save"]').click());
  expect(api.put).toHaveBeenCalledTimes(3);
  expect(api.put.mock.calls[2][0]).toBe('/company/stripe-config');
});

test('opgeslagen sleutel wordt niet opnieuw verstuurd als vernieuwen mislukt', async () => {
  let reads = 0;
  api.get.mockImplementation(async (path) => {
    if (path === '/company/uni5pay-config' && ++reads > 1) throw new Error('Vernieuwen mislukt');
    return { data: configs[path] };
  });
  await act(async () => root.render(<PaymentMethodsSettings kiosk />));
  const key = host.querySelector('[data-testid="company-uni5pay-test-key"]');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(key, 'test-key');
    key.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => host.querySelector('[data-testid="payment-methods-save"]').click());
  expect(host.querySelector('[role="alert"]').textContent).toContain('Opgeslagen, maar vernieuwen mislukt');
  expect(key.value).toBe('');
  await act(async () => host.querySelector('[data-testid="payment-methods-save"]').click());
  expect(api.put).toHaveBeenCalledTimes(1);
});

test('wijzigingen aan Mopé worden apart opgeslagen en het formulier is tijdens opslaan vergrendeld', async () => {
  let finish;
  api.put.mockImplementation((path, data) => new Promise((resolve) => {
    finish = () => {
      configs[path] = { ...configs[path], enabled: data.enabled, token_set: true };
      resolve({ data: { ok: true } });
    };
  }));
  await act(async () => root.render(<PaymentMethodsSettings kiosk />));
  const token = host.querySelector('[data-testid="company-mope-token"]');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(token, 'new-token');
    token.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => host.querySelector('[data-testid="company-mope-enabled"]').click());
  await act(async () => host.querySelector('[data-testid="payment-methods-save"]').click());
  expect(host.querySelector('[data-testid="payment-methods-card"]').disabled).toBe(true);
  expect(api.put).toHaveBeenCalledWith('/company/mope-config', { api_token: 'new-token', enabled: true });
  await act(async () => finish());
  expect(host.querySelector('[data-testid="payment-methods-card"]').disabled).toBe(false);
  expect(token.value).toBe('');
  expect(host.querySelector('[role="status"]').textContent).toContain('Mopé opgeslagen.');
});

test('gewone administratie behoudt aparte opslaanknoppen', async () => {
  await act(async () => root.render(<PaymentMethodsSettings />));
  expect(host.querySelector('[data-testid="payment-methods-save"]')).toBeNull();
  expect(host.querySelector('[data-testid="company-uni5pay-save"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="company-stripe-save-btn"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="company-mope-save"]')).not.toBeNull();
});

test('proefconnector is uitsluitend zichtbaar voor een toegelaten beheerder', async () => {
  configs['/settings/pos-connectors/availability'] = { enabled: true };
  configs['/settings/pos-connectors'] = [];
  useAuth.mockReturnValue({ user: { id: 'user', role: 'boekhouder' }, activeCompany: { id: 'company', limits: {} } });
  await act(async () => root.render(<PaymentMethodsSettings />));
  expect(api.get).not.toHaveBeenCalledWith('/settings/pos-connectors/availability');
  expect(api.get).not.toHaveBeenCalledWith('/settings/pos-live-connectors/availability', expect.anything());
  useAuth.mockReturnValue({ user: { id: 'user', role: 'admin' }, activeCompany: { id: 'company', limits: {} } });
  await act(async () => root.render(<PaymentMethodsSettings />));
  expect(host.querySelector('[data-testid="pos-connector-settings"]')).not.toBeNull();
  useAuth.mockReturnValue({ user: { id: 'user', role: 'admin', staff: true }, activeCompany: { id: 'company', limits: {} } });
  await act(async () => root.render(<PaymentMethodsSettings />));
  expect(host.querySelector('[data-testid="pos-connector-settings"]')).toBeNull();
});

test('beheer toont de uitgeschakelde productieconnector zonder een koppeling mogelijk te maken', async () => {
  useAuth.mockReturnValue({ user: { id: 'user', role: 'admin' }, activeCompany: { id: 'company', limits: {} } });
  configs['/settings/pos-connectors/availability'] = { enabled: false };
  await act(async () => root.render(<PaymentMethodsSettings kiosk />));
  const section = host.querySelector('[data-testid="pos-live-settings"]');
  expect(section.textContent).toContain('niet ingeschakeld');
  expect(section.textContent).toContain('betalingen zijn niet beschikbaar');
  expect(section.textContent).not.toContain('Connector voorbereiden');
  expect(api.post).not.toHaveBeenCalled();

  await act(async () => root.render(<PaymentMethodsSettings />));
  expect(host.querySelector('[data-testid="pos-live-settings"]').textContent).toContain('niet ingeschakeld');
  expect(api.get.mock.calls.map(([url]) => url)).not.toContain('/company/uni5pay-config');
  expect(api.get.mock.calls.map(([url]) => url)).not.toContain('/company/stripe-config');
  expect(api.get.mock.calls.map(([url]) => url)).not.toContain('/company/mope-config');

  useAuth.mockReturnValue({ user: { id: 'user', role: 'admin', staff: true }, activeCompany: { id: 'company', limits: {} } });
  await act(async () => root.render(<PaymentMethodsSettings kiosk />));
  expect(host.querySelector('[data-testid="pos-live-settings"]')).toBeNull();
});

test('mobiele kioskinstellingen tonen de connectorvoorkeur zonder de gewone beheerweergave te veranderen', async () => {
  const id = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
  useLocation.mockReturnValue({ pathname: '/kiosk', hash: '' });
  useAuth.mockReturnValue({ user: { id: 'user', role: 'admin' }, activeCompany: { id: 'company', limits: {} } });
  configs['/settings/pos-connectors/availability'] = { enabled: false };
  configs['/settings/pos-live-connectors/availability'] = { enabled: true, has_connectors: true };
  configs['/settings/pos-live-connectors'] = [{ id, name: 'Kassa', status: 'active', online: false }];
  await act(async () => root.render(<InstellingenHub embedded section="betaalmethoden" kioskContext />));
  expect(host.querySelector('[data-testid="kiosk-connector-preference"]')).not.toBeNull();
  await act(async () => root.render(<InstellingenHub embedded section="betaalmethoden" />));
  expect(host.querySelector('[data-testid="kiosk-connector-preference"]')).toBeNull();
});

test('kioskbeheer toont de eenmalige connectorgegevens als productiebeheer beschikbaar is', async () => {
  const id = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
  const code = 'a'.repeat(43);
  useAuth.mockReturnValue({ user: { id: 'user', role: 'admin' }, activeCompany: { id: 'company', limits: {} } });
  configs['/settings/pos-connectors/availability'] = { enabled: false };
  configs['/settings/pos-live-connectors/availability'] = { enabled: true, has_connectors: false };
  configs['/settings/pos-live-connectors'] = [];
  api.post.mockImplementation(async () => {
    configs['/settings/pos-live-connectors/availability'].has_connectors = true;
    configs['/settings/pos-live-connectors'] = [{ id, name: 'Kassa', status: 'pending', online: false }];
    return { data: { id, mode: 'live', enrollment_token: code, expires_at: '2099-01-01T00:00:00Z' } };
  });
  await act(async () => root.render(<PaymentMethodsSettings kiosk />));
  const name = host.querySelector('#pos-live-name');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(name, 'Kassa');
    name.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const prepare = [...host.querySelectorAll('button')].find(item => item.textContent === 'Connector voorbereiden');
  await act(async () => prepare.click());
  expect(api.post).toHaveBeenCalledWith('/settings/pos-live-connectors', { name: 'Kassa' });
  const enrollment = host.querySelector('[data-testid="pos-live-enrollment"]');
  expect(enrollment.textContent).toContain(id);
  expect(enrollment.textContent).toContain(code);
});

test('kioskbeheer bewaart een connectorvoorkeur onder het actieve bedrijf', async () => {
  const id = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
  useAuth.mockReturnValue({ user: { id: 'user', role: 'admin' }, activeCompany: { id: 'company', limits: {} } });
  configs['/settings/pos-connectors/availability'] = { enabled: false };
  configs['/settings/pos-live-connectors/availability'] = { enabled: true, has_connectors: true };
  configs['/settings/pos-live-connectors'] = [{ id, name: 'Kassa', status: 'active', online: true }];
  window.localStorage.removeItem('surirent.pos.connectorPreference:company');
  await act(async () => root.render(<PaymentMethodsSettings kiosk />));
  const preference = host.querySelector('[data-testid="kiosk-connector-preference"]');
  const select = preference.querySelector('select');
  await act(async () => {
    select.value = id;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const save = [...preference.querySelectorAll('button')].find(item => item.textContent === 'Voorkeur opslaan');
  await act(async () => save.click());
  expect(window.localStorage.getItem('surirent.pos.connectorPreference:company')).toBe(id);
  expect(preference.textContent).toContain('Opgeslagen voorkeur: Kassa.');
  window.localStorage.removeItem('surirent.pos.connectorPreference:company');
});

test('compacte kioskbeheerinstellingen tonen ook de uitgeschakelde productieconnector', async () => {
  useAuth.mockReturnValue({ user: { id: 'user', role: 'admin' }, activeCompany: { id: 'company', limits: {} } });
  configs['/settings/pos-connectors/availability'] = { enabled: false };
  await act(async () => root.render(RENDER.betaalmethoden(true, { embedded: true })));
  expect(host.querySelector('[data-testid="pos-live-settings"]').textContent).toContain('niet ingeschakeld');
  expect(host.querySelector('[data-testid="payment-methods-save"]')).toBeNull();
  expect(api.post).not.toHaveBeenCalled();
});
