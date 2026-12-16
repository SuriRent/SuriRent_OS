import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from './lib/api';
import { AdminRoute, Protected } from './App';

const mockNavigate = jest.fn();
const mockLogout = jest.fn();
let mockUser = { role: 'admin', staff: true };
let mockRegistrationReset = false;
const mockLocation = { pathname: '/c/bedrijf/admin/payments', search: '?filter=open', hash: '#invoice-123' };

jest.mock('react-router-dom', () => ({
  useNavigate: () => mockNavigate,
  useLocation: () => mockLocation,
  Navigate: ({ to }) => require('react').createElement('span', { 'data-testid': 'redirect' }, to),
}));
jest.mock('./lib/auth', () => ({
  useAuth: () => ({ user: mockUser, logout: mockLogout, registrationReset: mockRegistrationReset }),
}));
jest.mock('./lib/api', () => ({
  api: { post: jest.fn() },
  formatError: (error, fallback) => error?.response?.data?.detail || error?.message || fallback,
}));

beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
  mockLogout.mockResolvedValue(undefined);
});

async function setup() {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  await act(async () => root.render(<AdminRoute />));
  return { host, cleanup: async () => {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  } };
}

test('an unidentified employee session offers explicit sign-in instead of retrying the same session', async () => {
  api.post.mockRejectedValue({
    response: { status: 401, data: { detail: 'Log opnieuw in met uw eigen medewerkeraccount.' } },
  });
  const { host, cleanup } = await setup();
  try {
    expect(host.textContent).toContain('Log opnieuw in met uw eigen medewerkeraccount.');
    const button = host.querySelector('button');
    expect(button.textContent).toBe('Opnieuw inloggen');
    expect(mockLogout).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
    await act(async () => button.click());
    expect(mockLogout).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith('/bedrijf/login', { replace: true });
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('kiosk_token')).toBeNull();
  } finally { await cleanup(); }
});

test('temporary kiosk startup errors still retry without logging out and preserve the destination', async () => {
  api.post
    .mockRejectedValueOnce({ response: { status: 502, data: { detail: 'Tijdelijk niet bereikbaar.' } } })
    .mockResolvedValueOnce({ data: { token: 'kiosk-session', company: { id: 'company-a' } } });
  const { host, cleanup } = await setup();
  try {
    const button = host.querySelector('button');
    expect(button.textContent).toBe('Opnieuw proberen');
    await act(async () => button.click());
    expect(mockLogout).not.toHaveBeenCalled();
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem('kiosk_token')).toBe('kiosk-session');
    expect(localStorage.getItem('kiosk_admin_cookie')).toBe('1');
    expect(mockNavigate).toHaveBeenCalledWith('/bedrijf/kiosk?filter=open&admin=betalingen#invoice-123', { replace: true });
  } finally { await cleanup(); }
});

test('a sign-in action failure remains visible and allows another deliberate attempt', async () => {
  api.post.mockRejectedValue({ response: { status: 401, data: { detail: 'Niet ingelogd' } } });
  mockLogout.mockRejectedValueOnce(new Error('Uitloggen kon niet worden afgerond.'));
  const { host, cleanup } = await setup();
  try {
    await act(async () => host.querySelector('button').click());
    expect(host.textContent).toContain('Uitloggen kon niet worden afgerond.');
    expect(host.querySelector('button').disabled).toBe(false);
    expect(host.querySelector('button').textContent).toBe('Opnieuw inloggen');
    expect(mockNavigate).not.toHaveBeenCalled();
    await act(async () => host.querySelector('button').click());
    expect(mockNavigate).toHaveBeenCalledWith('/bedrijf/login', { replace: true });
    expect(api.post).toHaveBeenCalledTimes(1);
  } finally { await cleanup(); }
});

test('an expired trial can reach subscription settings without a redirect loop', async () => {
  const previous = { ...mockUser };
  const previousLocation = { ...mockLocation };
  Object.assign(mockUser, { staff: false, _billing_trial_choice: true });
  Object.assign(mockLocation, { pathname: '/admin/instellingen', hash: '#abonnement' });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<Protected><span>Abonnement</span></Protected>));
    expect(host.textContent).toBe('Abonnement');
    mockLocation.hash = '#bedrijf';
    await act(async () => root.render(<Protected><span>Beheer</span></Protected>));
    expect(host.querySelector('[data-testid="redirect"]').textContent).toBe('/admin/mijn_abonnement');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
    Object.assign(mockUser, previous);
    delete mockUser._billing_trial_choice;
    Object.assign(mockLocation, previousLocation);
  }
});

test('a removed unpaid registration redirects to a new registration', async () => {
  const previousUser = mockUser;
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  mockUser = null;
  mockRegistrationReset = true;
  try {
    await act(async () => root.render(<Protected><span>Betaling</span></Protected>));
    expect(host.querySelector('[data-testid="redirect"]').textContent).toBe('/login?view=register');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    mockUser = previousUser;
    mockRegistrationReset = false;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('a logged-out invoice payment link preserves the invoice for login', async () => {
  const previousUser = mockUser;
  const previousLocation = { ...mockLocation };
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  mockUser = null;
  Object.assign(mockLocation, { pathname: '/saas/registration-payment/invoice-123', search: '', hash: '' });
  try {
    await act(async () => root.render(<Protected><span>Betaling</span></Protected>));
    expect(host.querySelector('[data-testid="redirect"]').textContent).toBe('/login?view=login&invoice=invoice-123');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    mockUser = previousUser;
    Object.assign(mockLocation, previousLocation);
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each([
  ['/c/bedrijf/admin/mijn_abonnement', '?filter=open', '#old', '/bedrijf/kiosk?filter=open&subscription=1'],
  ['/c/bedrijf/admin/instellingen', '?filter=open', '#abonnement', '/bedrijf/kiosk?filter=open&subscription=1'],
])('old subscription route %s opens the kiosk crown', async (pathname, search, hash, expected) => {
  const previous = { ...mockUser };
  const previousLocation = { ...mockLocation };
  Object.assign(mockUser, { staff: false, _billing_trial_choice: true });
  Object.assign(mockLocation, { pathname, search, hash });
  api.post.mockResolvedValue({ data: { token: 'kiosk-session', company: { id: 'company-a' } } });
  const { cleanup } = await setup();
  try {
    expect(mockNavigate).toHaveBeenCalledWith(expected, { replace: true });
  } finally {
    await cleanup();
    Object.assign(mockUser, previous);
    delete mockUser._billing_trial_choice;
    Object.assign(mockLocation, previousLocation);
  }
});

test('an employee can still reach the kiosk redirect when the trial expires', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  mockUser._billing_trial_choice = true;
  try {
    await act(async () => root.render(<Protected><span>Kiosk</span></Protected>));
    expect(host.textContent).toBe('Kiosk');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
    delete mockUser._billing_trial_choice;
  }
});
