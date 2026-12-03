import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../lib/api';
import PersonalPinSetup from './PersonalPinSetup';

jest.mock('../lib/api', () => ({
  api: { get: jest.fn(), post: jest.fn() },
  formatError: (error) => error.message,
}));
jest.mock('../lib/pwaRole', () => ({ isStandalonePWA: () => true }));

let host;
let root;
let previousActEnvironment;

beforeEach(() => {
  jest.resetAllMocks();
  localStorage.clear();
  localStorage.setItem('admin_token', 'current-session');
  window.history.replaceState(null, '', '/kiosk');
  previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  window.history.replaceState(null, '', '/');
  localStorage.clear();
});

test('PWA toont demo-account zonder PIN geen optionele setup', async () => {
  api.get.mockResolvedValue({ data: { has_pin: false, setup_allowed: false } });

  await act(async () => root.render(<PersonalPinSetup />));

  expect(api.get).toHaveBeenCalledWith('/auth/personal-pin/status');
  expect(host.querySelector('[data-testid="personal-pin-setup-modal"]')).toBeNull();
});

test('PWA toont echt account zonder PIN wel de setup, ondanks oude demomarker', async () => {
  localStorage.setItem('is_demo_session', '1');
  api.get.mockResolvedValue({ data: { has_pin: false, setup_allowed: true } });

  await act(async () => root.render(<PersonalPinSetup />));

  expect(host.querySelector('[data-testid="personal-pin-setup-modal"]')).not.toBeNull();
});

test('demo-start vraagt geen PIN van een nog aanwezige vorige sessie', async () => {
  window.history.replaceState(null, '', '/kiosk?demo=1');

  await act(async () => root.render(<PersonalPinSetup />));

  expect(api.get).not.toHaveBeenCalled();
  expect(host.querySelector('[data-testid="personal-pin-setup-modal"]')).toBeNull();
});

test('status van vorige sessie opent geen setup na accountwissel', async () => {
  let resolveStatus;
  api.get.mockReturnValue(new Promise((resolve) => { resolveStatus = resolve; }));
  await act(async () => root.render(<PersonalPinSetup />));
  localStorage.setItem('admin_token', 'demo-session');

  await act(async () => resolveStatus({ data: { has_pin: false, setup_allowed: true } }));

  expect(host.querySelector('[data-testid="personal-pin-setup-modal"]')).toBeNull();
});

test('verplichte setup voor echt account kan niet met lokale demomarker of query worden overgeslagen', async () => {
  localStorage.setItem('is_demo_session', '1');
  window.history.replaceState(null, '', '/login?demo=1');

  await act(async () => root.render(<PersonalPinSetup mandatory />));

  expect(host.textContent).toContain('Kies een 4-cijferige PIN.');
  expect(host.querySelector('[data-testid="personal-pin-skip"]')).toBeNull();
});
