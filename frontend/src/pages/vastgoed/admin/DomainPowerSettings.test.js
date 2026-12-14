import { act } from 'react';
import { createRoot } from 'react-dom/client';
import SettingsPage from './Settings';
import PowerSettings from './PowerSettings';
import { api } from '../../../lib/api';
import { useAutoRefresh } from '../../../lib/auto-refresh';

jest.mock('../../../lib/api', () => ({
  api: { get: jest.fn(), put: jest.fn(), post: jest.fn(), delete: jest.fn() },
  formatError: (error) => error.message,
}));
jest.mock('../../../lib/swr', () => ({ readSeed: () => null, writeSeed: (_key, value) => value }));
jest.mock('../../../lib/auto-refresh', () => ({ useAutoRefresh: jest.fn() }));

const domain = { enabled: true, custom_domain: 'login.example.com', marketing_enabled: false, marketing_domain: '' };
const power = { access_id: 'old', secret_set: true, secret_masked: '***', region: 'eu', regions: ['eu'], auto_cutoff: false, months: 2, grace_days: 5 };
let host, root, previous;

beforeEach(() => {
  jest.clearAllMocks();
  previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
});

function change(input, value) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

test('kiosk bewaart domeinwijzigingen en test afzonderlijk de opgeslagen configuratie', async () => {
  api.get.mockImplementation(async (url) => {
    if (url === '/settings/domain/target') return { data: { host: 'app.example.com', configured: true } };
    if (url === '/settings/domain/status') return { data: { status: 'not_configured' } };
    return { data: { domain } };
  });
  let finishSave;
  api.put.mockImplementation(() => new Promise((resolve) => { finishSave = resolve; }));
  api.post.mockResolvedValue({ data: { ok: true, detail: 'Domein gecontroleerd' } });
  await act(async () => root.render(<SettingsPage initialSection="domain" hideSubNav kiosk />));
  const input = host.querySelector('[data-testid="domain-custom"]');
  await act(async () => change(input, 'login.nieuw.nl'));
  const refresh = useAutoRefresh.mock.calls[useAutoRefresh.mock.calls.length - 1][0];
  await act(async () => refresh());
  expect(input.value).toBe('login.nieuw.nl');
  await act(async () => host.querySelector('[data-testid="settings-save"]').click());
  expect(api.put).toHaveBeenCalledWith('/settings/domain', expect.objectContaining({ custom_domain: 'login.nieuw.nl' }));
  expect(host.querySelector('[data-testid="domain-kiosk-card"]').disabled).toBe(true);
  await act(async () => finishSave({ data: { data: { ...domain, custom_domain: 'login.nieuw.nl' } } }));
  expect(host.querySelector('[data-testid="domain-kiosk-card"]').disabled).toBe(false);
  await act(async () => host.querySelector('[data-testid="settings-test"]').click());
  expect(api.post).toHaveBeenCalledWith('/settings/domain/test', undefined);
  expect(host.querySelector('[role="status"]').textContent).toContain('Domein gecontroleerd');
});

test('stroomconfiguratie opslaan en schakelaars koppelen blijven afzonderlijke acties', async () => {
  api.get.mockImplementation(async (url) => {
    if (url === '/power/config') return { data: power };
    if (url === '/apartments') return { data: [{ id: 'a', number: '1' }] };
    return { data: [] };
  });
  api.post.mockResolvedValue({ data: { ok: true } });
  let finishSave;
  api.put.mockImplementation(() => new Promise((resolve) => { finishSave = resolve; }));
  await act(async () => root.render(<PowerSettings kiosk />));
  await act(async () => change(host.querySelector('[data-testid="power-access-id"]'), 'new'));
  await act(async () => host.querySelector('[data-testid="power-test"]').click());
  expect(api.post).toHaveBeenCalledWith('/power/config/test');
  expect(host.querySelector('[data-testid="power-access-id"]').value).toBe('new');
  const deviceId = host.querySelector('[data-testid="power-free-a"] input');
  await act(async () => change(deviceId, 'device-1'));
  await act(async () => host.querySelector('[data-testid="power-free-a"] button').click());
  expect(api.post).toHaveBeenCalledWith('/power/devices', { apartment_id: 'a', tuya_device_id: 'device-1', exempt: false });
  expect(api.put).not.toHaveBeenCalled();
  expect(host.querySelector('[data-testid="power-access-id"]').value).toBe('new');
  await act(async () => host.querySelector('[data-testid="power-save"]').click());
  expect(api.put).toHaveBeenCalledWith('/power/config', expect.objectContaining({ access_id: 'new' }));
  expect(host.querySelector('[data-testid="power-settings-card"]').disabled).toBe(true);
  await act(async () => finishSave({ data: { ok: true } }));
  expect(host.querySelector('[data-testid="power-settings-card"]').disabled).toBe(false);
  expect(host.querySelector('[role="status"]').textContent).toContain('opgeslagen');
});

test('meldt wanneer stroominstellingen wel zijn opgeslagen maar verversen mislukt', async () => {
  let loading = true;
  api.get.mockImplementation(async (url) => {
    if (!loading) throw new Error('Netwerkfout');
    if (url === '/power/config') return { data: power };
    if (url === '/apartments') return { data: [] };
    return { data: [] };
  });
  api.put.mockImplementation(async () => { loading = false; return { data: { ok: true } }; });
  await act(async () => root.render(<PowerSettings kiosk />));
  await act(async () => change(host.querySelector('[data-testid="power-access-secret"]'), 'nieuw geheim'));
  await act(async () => host.querySelector('[data-testid="power-save"]').click());
  expect(host.querySelector('[role="alert"]').textContent).toContain('Opgeslagen, maar vernieuwen mislukt');
  expect(host.querySelector('[data-testid="power-access-secret"]').value).toBe('');
});

test('kiosk toont een fout als stroominstellingen niet kunnen worden geladen', async () => {
  api.get.mockRejectedValue(new Error('Netwerkfout'));
  await act(async () => root.render(<PowerSettings kiosk />));
  expect(host.querySelector('[role="alert"]').textContent).toContain('Netwerkfout');
});
