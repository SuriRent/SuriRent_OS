import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { PaymentMethodsSettings } from './InstellingenHub';
import { useAuth } from '../../../lib/auth';

jest.mock('../../../lib/auth', () => ({ useAuth: jest.fn() }));
jest.mock('react-router-dom', () => ({
  useLocation: () => ({ pathname: '/kiosk', hash: '' }),
  useNavigate: () => jest.fn(),
  useSearchParams: () => [new URLSearchParams()],
  Link: () => null,
}));
jest.mock('../../../lib/api', () => ({
  api: { get: jest.fn().mockResolvedValue({ data: {} }), put: jest.fn(), post: jest.fn() },
  formatError: (error) => error.message,
}));

test('payment settings show no POS or connector controls', async () => {
  useAuth.mockReturnValue({
    user: { id: 'user', role: 'admin' },
    activeCompany: { id: 'company', limits: {} },
    activeCompanyId: 'company',
  });
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<PaymentMethodsSettings />));
    expect(host.textContent).not.toContain('POS');
    expect(host.textContent).not.toContain('pinautomaat');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
