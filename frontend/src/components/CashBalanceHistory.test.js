import { act } from 'react';
import { createRoot } from 'react-dom/client';
import CashBalanceHistory from './CashBalanceHistory';
import { api } from '../lib/api';

test('zoekt een datum op en toont dat het om een reconstructie gaat', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const get = jest.spyOn(api, 'get').mockResolvedValue({
    data: { date: '2026-10-22', balances: { SRD: 10670, USD: 0, EUR: 0 } },
  });

  try {
    await act(async () => root.render(<CashBalanceHistory kiosk />));
    await act(async () => host.querySelector('button').click());
    const input = host.querySelector('input[type="date"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '2026-10-22');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Bekijk saldo').click());
    expect(get).toHaveBeenCalledWith('/kiosk/kasgeld/history', { params: { date: '2026-10-22' } });
    expect(host.textContent).toContain('geen vastgelegde historische stand');
    expect(host.querySelector('[role="status"]').textContent).toContain('10.670');
    await act(async () => root.render(<CashBalanceHistory kiosk revision={1} />));
    expect(host.textContent).not.toContain('Gereconstrueerd saldo op');
    expect(host.textContent).toContain('De gegevens zijn vernieuwd. Bekijk het saldo opnieuw.');
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Bekijk saldo').click());
    expect(host.querySelector('[role="status"]').textContent).toContain('10.670');
    const updatedItems = [{ id: 'changed' }];
    await act(async () => root.render(<CashBalanceHistory kiosk revision={1} sourceItems={updatedItems} />));
    expect(host.textContent).not.toContain('Gereconstrueerd saldo op');
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Bekijk saldo').click());
    await act(async () => window.dispatchEvent(new Event('surirent:live-change')));
    expect(host.textContent).not.toContain('Gereconstrueerd saldo op');
    get.mockResolvedValueOnce({
      data: {
        date: '2026-10-22', source: 'snapshot', captured_at: '2026-10-23T02:59:00Z',
        balances: { SRD: 10670, USD: 0, EUR: 0 },
      },
    });
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Bekijk saldo').click());
    expect(host.querySelector('[role="status"]').textContent).toContain('Vastgelegde momentopname op 2026-10-22 om');
  } finally {
    get.mockRestore();
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('negeert een oude reactie na het verversen van kasgegevens', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  let resolveRequest;
  const get = jest.spyOn(api, 'get').mockImplementation(() => new Promise((resolve) => { resolveRequest = resolve; }));
  try {
    await act(async () => root.render(<CashBalanceHistory />));
    await act(async () => host.querySelector('button').click());
    const input = host.querySelector('input[type="date"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '2026-10-22');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Bekijk saldo').click());
    await act(async () => root.render(<CashBalanceHistory revision={1} />));
    await act(async () => resolveRequest({ data: { date: '2026-10-22', balances: { SRD: 1000 } } }));
    expect(host.textContent).not.toContain('Gereconstrueerd saldo op');
    expect(host.textContent).toContain('De gegevens zijn vernieuwd. Bekijk het saldo opnieuw.');
  } finally {
    get.mockRestore();
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('kan het historieformulier inline tonen zonder een tweede trigger', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<CashBalanceHistory compact open hideTrigger />));
    expect(host.querySelector('button[aria-label="Oud kassaldo bekijken"]')).toBeNull();
    expect(host.querySelector('input[type="date"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
