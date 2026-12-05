import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from './lib/api';
import { AdminRoute } from './App';

const mockNavigate = jest.fn();
const mockLogout = jest.fn();
const mockUser = { role: 'admin', staff: true };
const mockLocation = { pathname: '/c/bedrijf/admin/payments', search: '?filter=open', hash: '#invoice-123' };

jest.mock('react-router-dom', () => ({
  useNavigate: () => mockNavigate,
  useLocation: () => mockLocation,
}));
jest.mock('./lib/auth', () => ({
  useAuth: () => ({ user: mockUser, logout: mockLogout }),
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
    expect(mockNavigate).toHaveBeenCalledWith('/kiosk?filter=open&admin=betalingen#invoice-123', { replace: true });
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
