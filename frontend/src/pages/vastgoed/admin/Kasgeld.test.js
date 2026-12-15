import { act } from 'react';
import { createRoot } from 'react-dom/client';
import Kasgeld from './Kasgeld';

jest.mock('../../../lib/swr', () => ({
  useApiSWR: (key) => ({
    data: key === '/kasgeld' ? [
      { id: 'old', source: 'deposit', type: 'in', amount: 17000, currency: 'SRD',
        description: 'Oude borg', category: 'borg', entry_date: '2026-10-01', excluded_from_balance: true },
      { id: 'new', source: 'deposit', type: 'in', amount: 17000, currency: 'SRD',
        description: 'Nieuwe borg', category: 'borg', entry_date: '2026-12-01', excluded_from_balance: false },
    ] : { SRD: 17000 },
    mutate: jest.fn(),
  }),
}));

test('beheer toont uitgesloten borg als niet in saldo op mobiel en desktop', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Kasgeld />));
    for (const prefix of ['mi-cash-', 'cash-row-']) {
      expect(host.querySelector(`[data-testid="${prefix}old"]`).textContent).toContain('Niet in saldo');
      expect(host.querySelector(`[data-testid="${prefix}new"]`).textContent).not.toContain('Niet in saldo');
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('plaatst saldo-acties inline bij de saldi en mutatiefilters', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Kasgeld />));
    const balance = host.querySelector('[data-testid="cash-balance-mobile"]');
    const balanceHistory = host.querySelector('[data-testid="cash-balance-history-control"]');
    const auditHistory = host.querySelector('[data-testid="cash-change-history-control"]');
    const pageTitle = host.querySelector('h1');
    const filters = host.querySelector('[data-testid="cash-source-filter"]');
    const filterToolbar = host.querySelector('[data-testid="cash-filter-toolbar"]');
    expect(pageTitle.compareDocumentPosition(balanceHistory) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(balanceHistory.compareDocumentPosition(balance) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(balanceHistory.compareDocumentPosition(filters) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(filterToolbar.contains(filters)).toBe(true);
    expect(filterToolbar.contains(auditHistory)).toBe(true);
    expect(auditHistory.querySelector('button').textContent).toContain('Geschiedenis');
    expect(balanceHistory.querySelector('button').textContent).toContain('Oud saldo');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
