import React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { KasgeldReceiptScreen, DepositReceiptScreen } from './KasgeldReceipt';
import { usePrintOptions } from './PrintChoiceMenu';
import { api } from '../lib/api';
import { printWifiLines } from '../lib/wifi-printer';

jest.mock('./PrintChoiceMenu', () => ({ usePrintOptions: jest.fn() }));
jest.mock('../lib/api', () => ({ api: { get: jest.fn(), post: jest.fn() }, fmtMoney: () => 'SRD 10' }));
jest.mock('../lib/kiosk-print', () => ({ apkBridge: () => null, apkPrintMessage: jest.fn() }));
jest.mock('../lib/bt-printer', () => ({ paperWidth: () => 58, printLinesBluetooth: jest.fn() }));
jest.mock('../lib/wifi-printer', () => ({ printWifiLines: jest.fn() }));
jest.mock('./KtpPrintToast', () => ({ trackKtpJob: jest.fn() }));

beforeEach(() => {
  jest.clearAllMocks();
  usePrintOptions.mockReturnValue({ builtIn: false, others: [{ id: 'kt' }], bt: { name: 'BT' }, wifi: 'Wifi', remoteWifi: [] });
  api.get.mockImplementation((url) => Promise.resolve({ data: url.endsWith('print-data') ? { lines: [{ text: 'Bon' }] } : {} }));
  printWifiLines.mockResolvedValue();
  URL.createObjectURL = jest.fn(() => 'blob:test');
  URL.revokeObjectURL = jest.fn();
});

test.each([
  ['kasgeld', <KasgeldReceiptScreen entry={{ id: '1', type: 'in', amount: 10 }} onDone={() => {}} />, '/kiosk/kasgeld/1/print-data'],
  ['borg', <DepositReceiptScreen deposit={{ id: '2', amount: 10 }} onDone={() => {}} />, '/kiosk/deposits/2/print-data'],
])('%s prints locally once via the selected Wi-Fi printer, without automatic KT forwarding', async (_, screen, path) => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(screen));
    expect(api.get).toHaveBeenCalledWith(path);
    expect(printWifiLines).toHaveBeenCalledTimes(1);
    expect(printWifiLines).toHaveBeenCalledWith([{ text: 'Bon' }], 58);
    expect(api.post).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
