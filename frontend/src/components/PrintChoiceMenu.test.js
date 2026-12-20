import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../lib/api';
import { PrintChoiceMenu } from './PrintChoiceMenu';
import { getWifiPrinter, printWifiLines } from '../lib/wifi-printer';
import { printerMode } from '../lib/bt-printer';

jest.mock('../lib/api', () => ({
  ...jest.requireActual('../lib/api'),
  api: { get: jest.fn(), post: jest.fn() },
}));
jest.mock('../lib/bt-printer', () => ({
  getSavedPrinter: () => null,
  paperWidth: () => 58,
  printerMode: jest.fn(() => 'none'),
  printLinesBluetooth: jest.fn(),
  useBtReady: () => false,
}));
jest.mock('../lib/wifi-printer', () => ({ getWifiPrinter: jest.fn(), printWifiLines: jest.fn() }));
jest.mock('../lib/wifi-remote-printer', () => ({ getWifiRemoteRegistration: () => null }));
jest.mock('../lib/ktp-printer', () => ({ isKtpDevice: () => false, otherPrinters: () => [] }));
jest.mock('./KtpPrintToast', () => ({ trackKtpJob: jest.fn() }));

beforeEach(() => {
  jest.clearAllMocks();
  printerMode.mockReturnValue('none');
  api.get.mockResolvedValue({ data: [] });
});

test('offers Wi-Fi for other receipt types and sends their print data without opening a print dialog', async () => {
  printerMode.mockReturnValue('wifi');
  getWifiPrinter.mockReturnValue('Bonprinter');
  printWifiLines.mockResolvedValue();
  api.get.mockImplementation((url) => Promise.resolve({ data: url.includes('print-data') ? { lines: [{ text: 'Kasbon' }] } : [] }));
  const onStatus = jest.fn();
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<PrintChoiceMenu paymentId="cash" printDataUrl="/kiosk/kasgeld/1/print-data" onStatus={onStatus} />));
    await act(async () => host.querySelector('[data-testid="history-print-cash"]').click());
    await act(async () => document.querySelector('[data-testid="history-print-wifi-cash"]').click());
    expect(api.get).toHaveBeenCalledWith('/kiosk/kasgeld/1/print-data');
    expect(printWifiLines).toHaveBeenCalledWith([{ text: 'Kasbon' }], 58);
    expect(onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'ok' }));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('allows an explicitly selected remote Wi-Fi printer without printing locally', async () => {
  api.get.mockImplementation((url) => Promise.resolve({ data: url.includes('include_wifi') ? [{ id: 'remote-1', name: 'Balie', kind: 'wifi' }] : [] }));
  api.post.mockResolvedValue({ data: { job_id: 'remote-job' } });
  const onStatus = jest.fn();
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<PrintChoiceMenu paymentId="p1" onStatus={onStatus} />));
    await act(async () => host.querySelector('[data-testid="history-print-p1"]').click());
    await act(async () => document.querySelector('[data-testid="history-print-remote-wifi-p1-remote-1"]').click());
    expect(api.post).toHaveBeenCalledWith('/kiosk/print-log/by-payment/p1/remote-print', { printer_id: 'remote-1' });
    expect(printWifiLines).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('offers local receipt printing even when no kiosk printer is configured', async () => {
  const onLocal = jest.fn();
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(
      <PrintChoiceMenu paymentId="kasgeld-entry-1" showLocal onLocal={onLocal} onStatus={jest.fn()} />,
    ));
    await act(async () => host.querySelector('[data-testid="history-print-kasgeld-entry-1"]').click());
    const localButton = document.querySelector('[data-testid="history-print-local-kasgeld-entry-1"]');
    expect(localButton.textContent).toContain('Print op dit apparaat');
    await act(async () => localButton.click());
    expect(onLocal).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
