import { act } from 'react';
import { createRoot } from 'react-dom/client';
import LauncherKasgeld from './LauncherKasgeld';
import { api } from '../../lib/api';

jest.mock('../../lib/api', () => ({
  api: { get: jest.fn(), post: jest.fn() },
  formatError: (error) => error?.message || 'Fout',
  fmtMoney: (amount, currency) => `${currency} ${Number(amount || 0).toFixed(2)}`,
}));

function setInputValue(input, value) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

test('haalt Kasgeldsaldo en mutaties uit de boekhouding', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  api.get.mockImplementation((path) => Promise.resolve({
    data: path === '/kasgeld'
      ? [{ id: 'payment-1', source: 'payment', type: 'in', amount: 25, currency: 'SRD', description: 'Huurbetaling', entry_date: '2026-12-01' }]
      : { SRD: 125, USD: 10, EUR: 0 },
  }));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<LauncherKasgeld />));
    expect(api.get).toHaveBeenCalledWith('/kasgeld');
    expect(api.get).toHaveBeenCalledWith('/kasgeld/balance');
    expect(host.textContent).toContain('SRD 125.00');
    expect(host.textContent).toContain('Huurbetaling');
    expect(host.textContent).toContain('payment');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    api.get.mockReset();
  }
});

test('boekt een nieuwe mutatie in dezelfde boekhouding', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  api.get.mockResolvedValue({ data: [] });
  api.post.mockResolvedValue({ data: { id: 'new-entry' } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<LauncherKasgeld />));
    await act(async () => {
      host.querySelector('[aria-label="Uitgave"]').click();
      setInputValue(host.querySelector('[aria-label="Bedrag"]'), '25.5');
      setInputValue(host.querySelector('[aria-label="Omschrijving"]'), 'Kantoorbenodigdheden');
    });
    await act(async () => host.querySelector('button[type="submit"]').click());
    expect(api.post).toHaveBeenCalledWith('/kasgeld', expect.objectContaining({
      type: 'out',
      amount: 25.5,
      currency: 'SRD',
      description: 'Kantoorbenodigdheden',
      category: 'overig',
    }));
    expect(api.get).toHaveBeenCalledTimes(4);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    api.get.mockReset();
    api.post.mockReset();
  }
});
