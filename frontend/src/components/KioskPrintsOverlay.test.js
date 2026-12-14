import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { KioskPrintsOverlay } from './KioskPrintsOverlay';
import { api } from '../lib/api';

jest.mock('../lib/api', () => ({ ...jest.requireActual('../lib/api'), api: { get: jest.fn() } }));
jest.mock('./KioskReceiptArchive', () => () => <div data-testid="archive-content">Archief</div>);
jest.mock('./KtpPrintButton', () => ({ KtpPrintButton: () => null }));
jest.mock('./BtPrintButton', () => ({ BtPrintButton: () => null }));
jest.mock('./KioskBulkApproveSheet', () => ({ KioskBulkApproveSheet: () => null }));
jest.mock('../lib/ktp-printer', () => ({ isKtpDevice: () => false }));
jest.mock('../lib/kiosk-print', () => ({ printReceipt: jest.fn() }));

test('bonnenarchief is bereikbaar naast de bestaande huurperiode', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  api.get.mockResolvedValue({ data: [] });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<KioskPrintsOverlay employees={[]} onClose={() => {}} />));
    const toggle = document.querySelector('[data-testid="kiosk-prints-archive-toggle"]');
    expect(toggle.textContent).toBe('Alle bonnen');
    await act(async () => toggle.click());
    expect(document.querySelector('[data-testid="archive-content"]')).not.toBeNull();
    expect(toggle.textContent).toBe('Huidige huurperiode');
    await act(async () => toggle.click());
    expect(document.querySelector('[data-testid="archive-content"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    api.get.mockReset();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('nog niet goedgekeurde bonnen blijven apart zichtbaar en tellen niet mee als goedgekeurd', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const logs = [
    { id: 'old', payment_id: 'old', admin_printed_at: '2026-01-01', payment: { status: 'pending_approval', amount: 20, currency: 'SRD' } },
    { id: 'new', payment_id: 'new', payment: { status: 'approved', amount: 100, currency: 'SRD' } },
  ];
  api.get.mockImplementation((path) => Promise.resolve({ data: path.endsWith('/employees') ? [{ key: 'e1', name: 'Medewerker' }] : logs }));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<KioskPrintsOverlay employees={[]} onClose={() => {}} />));
    expect(document.body.textContent).toContain('Wacht op goedkeuring (1)');
    expect(document.body.textContent).toContain('Bonnen van deze periode');
    expect(document.querySelector('[data-testid="kiosk-print-log-remove-old"]')).toBeNull();
    const total = document.querySelector('[data-testid="kiosk-prints-total"]');
    expect(total.textContent).toContain('100,00');
    expect(total.textContent).not.toContain('120,00');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    api.get.mockReset();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
