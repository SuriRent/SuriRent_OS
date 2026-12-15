import { act } from 'react';
import { createRoot } from 'react-dom/client';
import CashReconciliation from './CashReconciliation';

jest.mock('../../../lib/api', () => ({
  api: { post: jest.fn(), delete: jest.fn() },
  formatError: (error) => error?.message || 'Fout',
  fmtMoney: (amount, currency) => `${currency} ${Number(amount || 0).toFixed(2)}`,
}));

jest.mock('../../../lib/swr', () => ({
  useApiSWR: () => ({
    data: globalThis.__cashReconciliationData,
    error: globalThis.__cashReconciliationError,
    isLoading: globalThis.__cashReconciliationLoading || false,
    mutate: globalThis.__cashReconciliationMutate,
  }),
}));

test('verwijdert alleen onbevestigde tellingen na bevestiging', async () => {
  const mockApi = require('../../../lib/api').api;
  const mockMutate = jest.fn().mockResolvedValue();
  globalThis.__cashReconciliationMutate = mockMutate;
  globalThis.__cashReconciliationData = {
    expected_balances: { SRD: 10, USD: 0, EUR: 0 },
    counts: [
      { id: 'pending', status: 'pending_approval', counted_balances: {}, differences: {}, note: 'Test' },
      { id: 'stale', status: 'stale', counted_balances: {}, differences: {}, note: 'Oud' },
      { id: 'approved', status: 'approved', counted_balances: {}, differences: {}, note: 'Goedgekeurd' },
    ],
  };
  mockApi.delete.mockResolvedValue({ data: {} });
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousConfirm = window.confirm;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.confirm = jest.fn(() => false);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<CashReconciliation />));
    await act(async () => host.querySelector('[data-testid="cash-reconciliation-start"]').click());
    expect(host.querySelector('[data-testid="cash-reconciliation-delete-stale"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="cash-reconciliation-delete-approved"]')).toBeNull();
    await act(async () => host.querySelector('[data-testid="cash-reconciliation-delete-pending"]').click());
    expect(mockApi.delete).not.toHaveBeenCalled();
    window.confirm.mockReturnValue(true);
    await act(async () => host.querySelector('[data-testid="cash-reconciliation-delete-pending"]').click());
    expect(mockApi.delete).toHaveBeenCalledWith('/kasgeld/reconciliation/pending');
    expect(mockMutate).toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    window.confirm = previousConfirm;
    mockApi.delete.mockReset();
    delete globalThis.__cashReconciliationData;
    delete globalThis.__cashReconciliationMutate;
  }
});

test('toont het kasverschil en vraagt expliciete goedkeuring voordat het wordt geboekt', async () => {
  const mockApi = require('../../../lib/api').api;
  const mockMutate = jest.fn();
  globalThis.__cashReconciliationMutate = mockMutate;
  globalThis.__cashReconciliationData = {
    expected_balances: { SRD: 60365, USD: 10, EUR: 0 },
    counts: [{
      id: 'count-1',
      status: 'pending_approval',
      recorded_at: '2026-01-01T10:00:00Z',
      recorded_by_name: 'Beheerder',
      expected_balances: { SRD: 60365, USD: 10, EUR: 0 },
      counted_balances: { SRD: 53325, USD: 10, EUR: 0 },
      differences: { SRD: -7040, USD: 0, EUR: 0 },
      note: 'Kluis geteld',
    }],
  };
  mockApi.post.mockResolvedValue({ data: {} });
  mockMutate.mockResolvedValue();
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousConfirm = window.confirm;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.confirm = jest.fn(() => true);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<CashReconciliation />));
    expect(host.querySelector('[data-testid="cash-reconciliation-status"]').textContent).toContain('Wacht op goedkeuring');
    expect(host.querySelector('[data-testid="cash-vault-expected"]')).toBeNull();
    await act(async () => host.querySelector('[data-testid="cash-reconciliation-start"]').click());
    expect(host.querySelector('[data-testid="cash-reconciliation-dialog"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="cash-vault-expected"]').textContent).toContain('SRD 60365.00');
    expect(host.querySelector('[data-testid="cash-reconciliation-history"]').textContent).toContain('−SRD 7040.00');
    await act(async () => host.querySelector('[data-testid="cash-reconciliation-approve-count-1"]').click());
    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('SRD: −SRD 7040.00'));
    expect(mockApi.post).toHaveBeenCalledWith('/kasgeld/reconciliation/count-1/approve');
    expect(mockMutate).toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    window.confirm = previousConfirm;
    mockApi.post.mockReset();
    delete globalThis.__cashReconciliationData;
    delete globalThis.__cashReconciliationMutate;
  }
});

test('toont een compacte foutstatus en blokkeert tellen als de kluisgegevens niet laden', async () => {
  globalThis.__cashReconciliationData = undefined;
  globalThis.__cashReconciliationError = new Error('Method Not Allowed');
  globalThis.__cashReconciliationMutate = jest.fn();
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const header = document.createElement('header');
  document.body.appendChild(header);
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<CashReconciliation triggerTarget={header} />));
    expect(header.querySelector('[data-testid="cash-reconciliation-start"]').getAttribute('aria-label')).toContain('Tijdelijk niet beschikbaar');
    expect(header.querySelector('[data-testid="cash-reconciliation-indicator"]')).not.toBeNull();
    expect(host.querySelector('[role="alert"]').textContent).toContain('Method Not Allowed');
    expect(header.querySelector('[data-testid="cash-reconciliation-start"]').disabled).toBe(true);
    expect(host.querySelector('[data-testid="cash-vault-expected"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    header.remove();
    delete globalThis.__cashReconciliationData;
    delete globalThis.__cashReconciliationError;
    delete globalThis.__cashReconciliationMutate;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('toont een melding bij een openstaand kasverschil, maar niet na een afgeronde telling', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.__cashReconciliationMutate = jest.fn();
  globalThis.__cashReconciliationData = {
    expected_balances: { SRD: 10, USD: 0, EUR: 0 },
    counts: [{ id: 'count', status: 'pending_approval', counted_balances: {}, differences: {} }],
  };
  const header = document.createElement('header');
  const host = document.createElement('div');
  document.body.append(header, host);
  const root = createRoot(host);
  try {
    const render = () => root.render(<CashReconciliation triggerTarget={header} />);
    await act(async () => render());
    const button = header.querySelector('[data-testid="cash-reconciliation-start"]');
    expect(button.getAttribute('aria-label')).toContain('Wacht op goedkeuring');
    expect(button.querySelector('[data-testid="cash-reconciliation-indicator"]')).not.toBeNull();
    await act(async () => button.click());
    expect(host.querySelector('[data-testid="cash-reconciliation-status"]').textContent).toContain('Wacht op goedkeuring');
    await act(async () => host.querySelector('[data-testid="cash-reconciliation-close"]').click());
    globalThis.__cashReconciliationData = {
      expected_balances: { SRD: 10, USD: 0, EUR: 0 },
      counts: [{ id: 'count', status: 'balanced', counted_balances: {}, differences: {} }],
    };
    await act(async () => render());
    expect(button.getAttribute('aria-label')).toContain('In balans');
    expect(button.querySelector('[data-testid="cash-reconciliation-indicator"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    header.remove();
    delete globalThis.__cashReconciliationData;
    delete globalThis.__cashReconciliationMutate;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('laat oude tellingen bekijken maar blokkeert tellen en goedkeuren bij een verouderde kasbasis', async () => {
  globalThis.__cashReconciliationData = {
    expected_balances: null,
    cash_error: 'Controleer eerdere goedgekeurde tellingen.',
    counts: [{ id: 'legacy', status: 'pending_approval', counted_balances: {}, differences: {}, note: 'Oud' }],
  };
  globalThis.__cashReconciliationMutate = jest.fn();
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<CashReconciliation />));
    expect(host.textContent).toContain('Controleer eerdere goedgekeurde tellingen.');
    await act(async () => host.querySelector('[data-testid="cash-reconciliation-start"]').click());
    expect(host.querySelector('[data-testid="cash-reconciliation-history"]').textContent).toContain('Oud');
    expect(host.querySelector('[data-testid="cash-reconciliation-form"]')).toBeNull();
    expect(host.querySelector('[data-testid="cash-reconciliation-approve-legacy"]').disabled).toBe(true);
    expect(host.querySelector('[data-testid="cash-reconciliation-delete-legacy"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    delete globalThis.__cashReconciliationData;
    delete globalThis.__cashReconciliationMutate;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
