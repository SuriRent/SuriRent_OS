import { act } from 'react';
import { createRoot } from 'react-dom/client';
import TenantKioskLayout from './TenantKioskLayout';
import QrLinkPage from './QrLinkPage';
import { api } from '../../lib/api';

jest.mock('../../lib/api', () => ({
  ...jest.requireActual('../../lib/api'),
  api: { get: jest.fn(), post: jest.fn() },
}));
jest.mock('../../lib/use-hide-pwa-splash', () => ({ useHidePwaSplash: jest.fn() }));
jest.mock('../../lib/use-keyboard-open', () => () => false);
jest.mock('../../lib/tenant-live', () => ({ startTenantLive: jest.fn(), stopTenantLive: jest.fn() }));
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
