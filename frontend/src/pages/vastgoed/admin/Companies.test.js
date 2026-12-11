import { act } from 'react';
import { createRoot } from 'react-dom/client';
import Companies from './Companies';
import { api } from '../../../lib/api';

jest.mock('../../../lib/api', () => ({ api: { get: jest.fn() }, formatError: String }));
jest.mock('../../../lib/auth', () => ({
  useAuth: () => ({ user: { role: 'superadmin' }, activeCompanyId: null }),
}));
jest.mock('react-router-dom', () => ({ useNavigate: () => jest.fn() }));

test('shows and copies the selected company ID', async () => {
  api.get.mockImplementation((path) => Promise.resolve({
    data: path === '/companies' ? [{
      id: 'company-123', name: 'Voorbeeld', slug: 'voorbeeld',
      billing_status: 'active', active: true,
    }] : [],
  }));
  const writeText = jest.fn().mockResolvedValue();
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<Companies searchQuery="" statusFilter="all" />));
    await act(async () => host.querySelector('[data-testid="company-manage-voorbeeld"]').click());
    expect(host.querySelector('[data-testid="company-id"]').textContent).toBe('company-123');
    const button = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === 'Kopieer bedrijfs-ID');
    await act(async () => button.click());
    expect(writeText).toHaveBeenCalledWith('company-123');
    expect(host.querySelector('[role="status"]').textContent).toBe('Bedrijfs-ID gekopieerd');
    writeText.mockRejectedValueOnce(new Error('clipboard unavailable'));
    await act(async () => button.click());
    expect(host.querySelector('[role="status"]').textContent).toContain('kopieer deze handmatig');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
    else delete navigator.clipboard;
  }
});

test('paginates company cards and opens the real outstanding balances', async () => {
  const companies = Array.from({ length: 11 }, (_, i) => ({
    id: `c${i}`, name: `Bedrijf ${i}`, slug: `bedrijf-${i}`, billing_status: 'active',
  }));
  api.get.mockImplementation((path) => Promise.resolve({ data: path === '/companies' ? companies
    : path === '/superadmin/subscription-invoices' ? [
      { id: 'a', company_id: 'c10', invoice_number: 'F-1', amount: 900, paid_amount: 300, currency: 'SRD', status: 'open' },
      { id: 'b', company_id: 'c10', invoice_number: 'F-2', balance_due: 30, amount: 100, currency: 'USD', status: 'open' },
      { id: 'c', company_id: 'c10', amount: 500, status: 'paid' },
    ] : [] }));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<Companies searchQuery="" statusFilter="all" />));
    expect(host.querySelectorAll('.company-kiosk-card')).toHaveLength(10);
    await act(async () => Array.from(host.querySelectorAll('.company-kiosk-pagination button')).find((button) => button.textContent === '2').click());
    expect(host.querySelectorAll('.company-kiosk-card')).toHaveLength(1);
    expect(host.querySelector('.company-kiosk-card').textContent).toContain('SRD 600,00');
    await act(async () => host.querySelector('[data-testid="company-manage-bedrijf-10"]').click());
    expect(host.querySelector('.company-kiosk-payment').textContent).toContain('SRD 600,00');
    expect(host.querySelector('.company-kiosk-payment').textContent).toContain('USD 30,00');
    expect(host.querySelector('.company-kiosk-detail').textContent).not.toContain('SRD 1.100,00');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('does not present a zero balance when invoices fail to load', async () => {
  api.get.mockImplementation((path) => path === '/superadmin/subscription-invoices'
    ? Promise.reject(new Error('Niet beschikbaar'))
    : Promise.resolve({ data: path === '/companies' ? [{ id: '1', name: 'Bedrijf', slug: 'bedrijf' }] : [] }));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<Companies searchQuery="" statusFilter="all" />));
    expect(host.textContent).toContain('Openstaande bedragen konden niet worden geladen');
    await act(async () => host.querySelector('[data-testid="company-manage-bedrijf"]').click());
    expect(host.querySelector('.company-kiosk-payment').textContent).toContain('Bedrag niet beschikbaar');
    expect(host.querySelector('.company-kiosk-payment button').disabled).toBe(true);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
