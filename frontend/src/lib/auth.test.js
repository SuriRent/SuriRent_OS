import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider, useAuth } from './auth';
import { api } from './api';
import { closeAdminEvents } from './admin-events';

jest.mock('./api', () => ({ api: { get: jest.fn(), post: jest.fn() } }));
jest.mock('./admin-events', () => ({ bootstrapAdminEvents: jest.fn(), closeAdminEvents: jest.fn() }));
jest.mock('./swr', () => ({ prefetchApi: jest.fn() }));

const pendingUser = {
  id: 'deleted-user', email: 'owner@example.test', role: 'admin',
  active_company: { id: 'deleted-company', billing_status: 'pending_payment', pending_invoice_id: 'old-invoice' },
};
const missingUser = { response: { status: 401, data: { detail: 'Gebruiker niet gevonden' } } };
let auth;

function Probe() {
  auth = useAuth();
  return <div>{auth.loading ? 'loading' : auth.user?.id || (auth.registrationReset ? 'restart' : 'anonymous')}</div>;
}

async function setup() {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  await act(async () => root.render(<AuthProvider><Probe /></AuthProvider>));
  return {
    host,
    cleanup: async () => {
      await act(async () => root.unmount());
      host.remove();
      globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
  localStorage.setItem('auth_user_cache', JSON.stringify(pendingUser));
  localStorage.setItem('admin_token', 'deleted-token');
  api.post.mockResolvedValue({ data: {} });
});

test('deleted unpaid registration is cleared on refresh and can register again', async () => {
  api.get.mockRejectedValue(missingUser);
  const { host, cleanup } = await setup();
  try {
    expect(host.textContent).toBe('restart');
    expect(localStorage.getItem('auth_user_cache')).toBeNull();
    expect(localStorage.getItem('admin_token')).toBeNull();
    expect(localStorage.getItem('auto_login_paused')).toBe('1');
    expect(closeAdminEvents).toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalledWith('/auth/logout');
    api.post.mockResolvedValue({
      data: { token: 'new-token', user: { id: 'new-user' }, company: { billing_status: 'pending_payment' } },
    });
    await act(async () => auth.register({ email: pendingUser.email }));
    expect(host.textContent).toBe('new-user');
    expect(auth.registrationReset).toBe(false);
    expect(localStorage.getItem('admin_token')).toBe('new-token');
    expect(localStorage.getItem('auto_login_paused')).toBeNull();
  } finally { await cleanup(); }
});

test('payment failure rechecks the session and restarts only after deletion is confirmed', async () => {
  api.get.mockResolvedValueOnce({ data: pendingUser }).mockRejectedValueOnce(missingUser);
  const { host, cleanup } = await setup();
  try {
    expect(host.textContent).toBe('deleted-user');
    await act(async () => window.dispatchEvent(new CustomEvent('surirent:auth-error', {
      detail: { reason: 'gebruiker niet gevonden', url: '/billing/me' },
    })));
    expect(host.textContent).toBe('restart');
    expect(api.get).toHaveBeenCalledTimes(2);
  } finally { await cleanup(); }
});

test('a payment error does not reset a session when revalidation succeeds', async () => {
  api.get.mockResolvedValue({ data: pendingUser });
  const { host, cleanup } = await setup();
  try {
    await act(async () => window.dispatchEvent(new CustomEvent('surirent:auth-error', {
      detail: { reason: 'gebruiker niet gevonden', url: '/billing/me' },
    })));
    expect(host.textContent).toBe('deleted-user');
    expect(auth.registrationReset).toBe(false);
    expect(localStorage.getItem('admin_token')).toBe('deleted-token');
  } finally { await cleanup(); }
});

test.each([
  ['network error', new Error('offline'), pendingUser],
  ['other authentication error', { response: { status: 401, data: { detail: 'Token verlopen' } } }, pendingUser],
  ['active account', missingUser, { ...pendingUser, active_company: { billing_status: 'active' } }],
])('%s preserves the cached session', async (_label, error, cachedUser) => {
  localStorage.setItem('auth_user_cache', JSON.stringify(cachedUser));
  api.get.mockRejectedValue(error);
  const { host, cleanup } = await setup();
  try {
    expect(host.textContent).toBe('deleted-user');
    expect(localStorage.getItem('admin_token')).toBe('deleted-token');
    expect(auth.registrationReset).toBe(false);
  } finally { await cleanup(); }
});
