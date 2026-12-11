import { act } from 'react';
import { createRoot } from 'react-dom/client';
import SuperadminLogin from './SuperadminLogin';
import { useAuth } from '../../lib/auth';

const mockNavigate = jest.fn();
jest.mock('react-router-dom', () => ({ useNavigate: () => mockNavigate }));
jest.mock('../../lib/auth', () => ({ useAuth: jest.fn() }));
jest.mock('../../lib/env', () => ({ buildAppUrl: () => '/superadmin/login' }));
jest.mock('../../lib/ios-status-bar', () => ({ setIosStatusBar: jest.fn() }));

test.each(['existing', 'pin'])('superadmin opens overview after %s login', async (scenario) => {
  mockNavigate.mockClear();
  const loginSuperadminPin = jest.fn().mockResolvedValue({});
  useAuth.mockReturnValue({
    user: scenario === 'existing' ? { role: 'superadmin' } : null,
    loading: false,
    loginSuperadminPin,
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SuperadminLogin />));
    if (scenario === 'pin') {
      for (const digit of ['1', '2', '3', '4']) {
        await act(async () => host.querySelector(`[data-testid="superadmin-pin-desktop"] [data-testid="superadmin-keypad-${digit}"]`).click());
      }
      expect(loginSuperadminPin).toHaveBeenCalledWith('1234');
    }
    expect(mockNavigate).toHaveBeenCalledWith('/admin/saas_overview', { replace: true });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
