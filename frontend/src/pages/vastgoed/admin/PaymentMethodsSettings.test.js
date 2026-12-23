import { act } from 'react';
import { createRoot } from 'react-dom/client';
import InstellingenHub, { PaymentMethodsSettings, RENDER } from './InstellingenHub';
import { api } from '../../../lib/api';
import { useAuth } from '../../../lib/auth';
import { useLocation } from 'react-router-dom';

jest.mock('react-router-dom', () => ({
  useLocation: jest.fn(), useNavigate: jest.fn(), useSearchParams: jest.fn(), Link: () => null,
}));
jest.mock('../../../lib/auth', () => ({ useAuth: jest.fn() }));
jest.mock('../../../lib/api', () => ({
  api: { get: jest.fn(), put: jest.fn(), post: jest.fn() },
  formatError: (error) => error.message,
}));
jest.mock('../../../lib/swr', () => ({ readSeed: () => null, writeSeed: (_key, value) => value, prefetchApi: jest.fn() }));
jest.mock('../../../lib/auto-refresh', () => ({ useAutoRefresh: jest.fn() }));

let host, root, previous;

beforeEach(() => {
  jest.clearAllMocks();
  useLocation.mockReturnValue({ pathname: '/kiosk', hash: '' });
  useAuth.mockReturnValue({
    user: { id: 'user', role: 'admin' },
    activeCompany: { id: 'company', limits: { allow_uni5pay: false, allow_stripe: false, allow_mope: false } },
    activeCompanyId: 'company',
  });
  api.get.mockResolvedValue({ data: {} });
  api.put.mockResolvedValue({ data: { ok: true } });
  api.post.mockResolvedValue({ data: { ok: true } });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
});

test('POS connector instellingen worden nergens getoond', async () => {
  await act(async () => root.render(<PaymentMethodsSettings />));
  expect(host.querySelector('[data-testid="pos-connector-settings"]')).toBeNull();
  expect(host.querySelector('[data-testid="pos-live-settings"]')).toBeNull();
  expect(host.querySelector('[data-testid="kiosk-connector-preference"]')).toBeNull();
});

test('InstellingenHub bevat geen POS-sectie', async () => {
  await act(async () => root.render(<InstellingenHub embedded section="betaalmethoden" kioskContext />));
  expect(host.textContent).not.toContain('Pinautomaat');
  expect(host.textContent).not.toContain('POS-connector');
  expect(host.textContent).not.toContain('Connector voorbereiden');
});
