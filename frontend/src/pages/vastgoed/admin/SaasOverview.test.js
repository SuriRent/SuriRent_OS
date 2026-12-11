import { act } from 'react';
import { createRoot } from 'react-dom/client';
import SaasOverview from './SaasOverview';
import { api } from '../../../lib/api';
import { useAuth } from '../../../lib/auth';

jest.mock('../../../lib/api', () => ({
  api: { get: jest.fn() },
  formatError: String,
  fmtMoney: (amount, currency) => `${currency} ${amount}`,
}));
jest.mock('../../../lib/auth', () => ({ useAuth: jest.fn() }));

let host;
let root;
let previousActEnvironment;

beforeEach(() => {
  useAuth.mockReturnValue({ activeCompanyId: null });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  jest.clearAllMocks();
});

test('shows platform metrics and navigates to the selected management page', async () => {
  api.get.mockImplementation((path) => Promise.resolve({ data: path.endsWith('/overview') ? {
    companies_total: 8, active: 6, trial: 1, online_now: 2,
    overdue_invoices: 3, total_received_by_currency: { SRD: 1500 },
  } : { companies: [{ id: 'one', name: 'Voorbeeld', slug: 'voorbeeld', online: true, billing_status: 'active' }] } }));
  const navigate = jest.fn();
  window.addEventListener('saas-nav', navigate);
  try {
    await act(async () => root.render(<SaasOverview />));
    expect(host.querySelector('[data-testid="saas-platform-companies"]').textContent).toBe('8');
    expect(host.querySelector('[data-testid="saas-platform-online"]').textContent).toBe('2');
    expect(host.querySelector('[data-testid="saas-kpi-overdue"]').textContent).toContain('3');
    expect(host.querySelector('[data-testid="online-row-one"]').textContent).toContain('Voorbeeld');
    expect(host.querySelector('[data-testid="danger-zone"]')).toBeNull();
    await act(async () => host.querySelector('[data-testid="saas-quick-saas_invoices"]').click());
    expect(navigate.mock.calls[0][0].detail).toBe('saas_invoices');
  } finally {
    window.removeEventListener('saas-nav', navigate);
  }
});

test('keeps global totals while filtering company activity to the selected scope', async () => {
  useAuth.mockReturnValue({ activeCompanyId: 'one' });
  api.get.mockImplementation((path) => Promise.resolve({ data: path.endsWith('/overview')
    ? { companies_total: 2 }
    : { companies: [
      { id: 'one', name: 'Eerste', online: true, billing_status: 'active' },
      { id: 'two', name: 'Tweede', online: true, billing_status: 'active' },
    ] } }));
  await act(async () => root.render(<SaasOverview />));
  expect(host.querySelector('[data-testid="saas-platform-companies"]').textContent).toBe('2');
  expect(host.querySelector('[data-testid="online-row-one"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="online-row-two"]')).toBeNull();
  expect(host.querySelector('[data-testid="scope-global-overview-note"]')).not.toBeNull();
});

test('shows an error and unavailable values if overview data cannot be loaded', async () => {
  api.get.mockImplementation((path) => path.endsWith('/overview')
    ? Promise.reject(new Error('niet beschikbaar'))
    : Promise.resolve({ data: { companies: [] } }));
  await act(async () => root.render(<SaasOverview />));
  expect(host.querySelector('[role="alert"]').textContent).toContain('niet beschikbaar');
  expect(host.querySelector('[data-testid="saas-platform-companies"]').textContent).toBe('—');
  expect(host.querySelector('[data-testid="saas-overview-retry"]')).not.toBeNull();
  expect(host.textContent).toContain('Niet beschikbaar');
  expect(host.textContent).toContain('Niet vastgesteld');
});

test('shows actual monthly amounts, balances and plan distribution per currency', async () => {
  api.get.mockImplementation((path) => Promise.resolve({ data: path.endsWith('/overview') ? {
    companies_total: 3, active: 2, active_plans: { starter: 1, professional: 1 },
    monthly_payments: [{ month: '2026-12', by_currency: { SRD: 85, EUR: 40 } }],
    outstanding_by_currency: { SRD: 60, EUR: 25 },
    recent_companies: [{ id: 'one', name: 'Voorbeeld', plan: 'starter', billing_status: 'active', created_at: '2026-12-01' }],
  } : { companies: [] } }));
  await act(async () => root.render(<SaasOverview />));
  expect(host.querySelector('[data-testid="saas-platform-revenue"]').textContent).toBe('SRD 85');
  expect(host.querySelector('[data-testid="saas-platform-outstanding"]').textContent).toBe('SRD 60');
  expect(host.textContent).toContain('starter');
  expect(host.textContent).toContain('Voorbeeld');
  expect(host.textContent).toContain('Niet gecontroleerd');
  const select = host.querySelector('[aria-label="Valuta dashboard"]');
  await act(async () => {
    select.value = 'EUR';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(host.querySelector('[data-testid="saas-platform-revenue"]').textContent).toBe('EUR 40');
  expect(host.querySelector('[data-testid="saas-platform-outstanding"]').textContent).toBe('EUR 25');
});
