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
  if (sessionPlan) sessionStorage.setItem('pending_google_registration_plan', 'starter');
  else localStorage.setItem('pending_google_registration_plan', 'starter');
  api.get.mockResolvedValue({ data: {} });
  global.fetch = jest.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ email: 'test@example.com', role: 'admin', company: { billing_status: 'trial' } }),
  });
  try {
    await act(async () => root.render(<AuthCallback />));
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body).toEqual({ session_id: 'test-session', plan: 'starter', registration_mode: expectedMode });
    expect(sessionStorage.getItem('pending_google_registration_mode')).toBeNull();
    expect(sessionStorage.getItem('pending_google_registration_plan')).toBeNull();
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
