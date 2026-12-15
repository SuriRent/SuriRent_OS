import { act } from 'react';
import { createRoot } from 'react-dom/client';
import AuthCallback from './AuthCallback';
import { api } from '../../lib/api';

jest.mock('react-router-dom', () => ({
  useNavigate: () => jest.fn(),
  useLocation: () => ({ hash: '#session_id=test-session' }),
}));
jest.mock('../../lib/api', () => ({ api: { get: jest.fn() } }));
jest.mock('../../lib/kioskEntry', () => ({
  enterKioskAfterLogin: jest.fn(),
  personalPinSetupRequired: () => false,
}));
jest.mock('../../components/PersonalPinSetup', () => () => null);
jest.mock('../../lib/registrationCredentialsPdf', () => ({
  saveRegistrationCredentials: jest.fn(),
}));

test.each([
  ['trial', 'trial', true, 'trial'],
  ['paid', 'paid', true, 'paid'],
  ['legacy signup with stale trial mode', 'trial', false, 'paid'],
])('Google callback forwards the correct mode for %s', async (_label, mode, sessionPlan, expectedMode) => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const originalFetch = global.fetch;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  sessionStorage.setItem('pending_google_registration_mode', mode);
  if (sessionPlan) {
    sessionStorage.setItem('pending_google_registration_plan', 'starter');
    sessionStorage.setItem('pending_google_registration_contact', JSON.stringify({
      telefoon: '+597 880 1001', address: 'Teststraat 1', company_name: 'Testbedrijf',
    }));
  }
  else {
    localStorage.setItem('pending_google_registration_plan', 'starter');
    sessionStorage.setItem('pending_google_registration_contact', JSON.stringify({ telefoon: 'stale', address: 'stale' }));
  }
  api.get.mockResolvedValue({ data: {} });
  global.fetch = jest.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ email: 'test@example.com', role: 'admin', company: { billing_status: 'trial' } }),
  });

  try {
    await act(async () => root.render(<AuthCallback />));
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body).toEqual({
      session_id: 'test-session', plan: 'starter', registration_mode: expectedMode,
      ...(sessionPlan ? { telefoon: '+597 880 1001', address: 'Teststraat 1', company_name: 'Testbedrijf' } : {}),
    });
    expect(sessionStorage.getItem('pending_google_registration_mode')).toBeNull();
    expect(sessionStorage.getItem('pending_google_registration_plan')).toBeNull();
    expect(sessionStorage.getItem('pending_google_registration_contact')).toBeNull();
    expect(localStorage.getItem('pending_google_registration_plan')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    sessionStorage.clear();
    localStorage.clear();
    global.fetch = originalFetch;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('existing Google login needs no pending registration details', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const originalFetch = global.fetch;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  api.get.mockResolvedValue({ data: {} });
  global.fetch = jest.fn().mockResolvedValue({
    ok: true, json: async () => ({ email: 'test@example.com', role: 'admin', company: { billing_status: 'active' } }),
  });
  try {
    await act(async () => root.render(<AuthCallback />));
    expect(JSON.parse(global.fetch.mock.calls[0][1].body)).toEqual({ session_id: 'test-session' });
    expect(host.querySelector('[role="alert"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    sessionStorage.clear();
    localStorage.clear();
    global.fetch = originalFetch;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('new Google login without contact information directs the user to registration', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const originalFetch = global.fetch;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  global.fetch = jest.fn().mockResolvedValue({
    ok: false, status: 400,
    json: async () => ({ detail: 'Vul een geldig telefoonnummer in met 6 tot 15 cijfers.' }),
  });
  try {
    await act(async () => root.render(<AuthCallback />));
    expect(JSON.parse(global.fetch.mock.calls[0][1].body)).toEqual({ session_id: 'test-session' });
    expect(host.querySelector('[role="alert"]').textContent).toContain('bedrijfsadres en telefoonnummer verplicht');
    expect(host.querySelector('a').getAttribute('href')).toBe('/login?view=register');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    sessionStorage.clear();
    localStorage.clear();
    global.fetch = originalFetch;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
