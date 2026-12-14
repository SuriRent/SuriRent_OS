import { act } from 'react';
import { createRoot } from 'react-dom/client';
import KioskReceiptArchive from './KioskReceiptArchive';
import { api } from '../lib/api';
import { printTextLines } from '../lib/kiosk-print';

jest.mock('../lib/api', () => ({
  ...jest.requireActual('../lib/api'),
  api: { get: jest.fn() },
}));
jest.mock('../lib/kiosk-print', () => ({ printTextLines: jest.fn().mockResolvedValue(true) }));
jest.mock('./KtpPrintButton', () => ({ KtpPrintButton: () => null }));

test('historische bonnen zijn doorzoekbaar en borgontvangsten gebruiken de ontvangstbon', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  api.get.mockImplementation((path) => {
    if (path === '/kiosk/receipt-archive') return Promise.resolve({ data: [
      { id: 'deposit-d1', source_id: 'd1', kind: 'deposit', description: 'Borg ontvangen', tenant_name: 'Kathleen',
        receipt_number: 'BB2026-0004', amount: 17000, currency: 'SRD', date: '2026-12-13' },
      { id: 'payment-p1', source_id: 'p1', kind: 'payment', description: 'Betaling', amount: 100, currency: 'SRD', date: '2024-01-01' },
    ] });
    return Promise.resolve({ data: { lines: [{ text: 'BORGBON' }] } });
  });
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<KioskReceiptArchive />));
    expect(host.querySelector('[data-testid="receipt-archive-payment-p1"]')).not.toBeNull();
    const search = host.querySelector('[aria-label="Zoek bon"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'BB2026-0004');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelector('[data-testid="receipt-archive-payment-p1"]')).toBeNull();
    await act(async () => host.querySelector('[data-testid="receipt-archive-deposit-d1"] button').click());
    expect(api.get).toHaveBeenCalledWith('/kiosk/deposits/d1/print-data?kind=received');
    expect(printTextLines).toHaveBeenCalledWith([{ text: 'BORGBON' }], { lines: [{ text: 'BORGBON' }] });
  } finally {
    await act(async () => root.unmount());
    api.get.mockReset();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('laadfouten worden getoond en kunnen opnieuw geprobeerd worden', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  api.get.mockRejectedValueOnce(new Error('Netwerkfout')).mockResolvedValueOnce({ data: [] });
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<KioskReceiptArchive />));
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    await act(async () => host.querySelector('[role="alert"] button').click());
    expect(host.textContent).toContain('Geen bonnen gevonden');
  } finally {
    await act(async () => root.unmount());
    api.get.mockReset();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
