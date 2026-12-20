import { printFinancialReceipt, printReceipt, printTextLines } from './kiosk-print';
import { printWifiLines } from './wifi-printer';

jest.mock('./wifi-printer', () => ({ printWifiLines: jest.fn() }));
afterEach(() => {
  localStorage.removeItem('kiosk_printer');
  localStorage.removeItem('surirent_wifi_printer_enabled');
  delete window.ReactNativeWebView;
  jest.clearAllMocks();
});

test('sends payment lines to Windows and reports success after acceptance', async () => {
  localStorage.setItem('kiosk_printer', 'bluetooth');
  localStorage.setItem('surirent_wifi_printer_enabled', '1');
  printWifiLines.mockResolvedValue();
  const listener = jest.fn();
  window.addEventListener('kiosk-receipt-printed', listener);
  try {
    const apiGet = jest.fn().mockResolvedValue({ data: { lines: [{ text: 'Bon' }] } });
    expect(await printReceipt({ paymentId: 'p1', apiGet })).toBe(true);
    expect(printWifiLines).toHaveBeenCalledWith([{ text: 'Bon' }], 58);
    expect(listener).toHaveBeenCalledTimes(1);
  } finally { window.removeEventListener('kiosk-receipt-printed', listener); }
});

test('does not relay or open a print dialog if the helper fails', async () => {
  localStorage.setItem('surirent_wifi_printer_enabled', '1');
  const listener = jest.fn();
  const print = jest.spyOn(window, 'print').mockImplementation(() => {});
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  window.addEventListener('kiosk-receipt-printed', listener);
  printWifiLines.mockRejectedValue(new Error('offline'));
  try {
    expect(await printReceipt({ paymentId: 'p1', apiGet: async () => ({ data: { lines: [{ text: 'Bon' }] } }) })).toBe(false);
    expect(listener).not.toHaveBeenCalled();
    expect(print).not.toHaveBeenCalled();
    await expect(printTextLines([{ text: 'Bon' }])).rejects.toThrow('offline');
  } finally {
    print.mockRestore(); warn.mockRestore();
    window.removeEventListener('kiosk-receipt-printed', listener);
  }
});

test('uses financial print data for Wi-Fi', async () => {
  localStorage.setItem('surirent_wifi_printer_enabled', '1');
  printWifiLines.mockResolvedValue();
  const apiGet = jest.fn().mockResolvedValue({ data: { lines: [{ text: 'Saldo' }] } });
  expect(await printFinancialReceipt({ tenantId: 't1', apiGet })).toBe(true);
  expect(apiGet).toHaveBeenCalledWith('/kiosk/tenants/t1/financial-print-data');
  expect(printWifiLines).toHaveBeenCalledWith([{ text: 'Saldo' }], 58);
});

test('keeps the Android print bridge when Wi-Fi is enabled on the browser', async () => {
  localStorage.setItem('surirent_wifi_printer_enabled', '1');
  const postMessage = jest.fn();
  window.ReactNativeWebView = { postMessage };
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  try {
    expect(await printReceipt({ paymentId: 'p1', apiGet: async () => ({ data: { lines: [{ text: 'Bon' }] } }) })).toBe(true);
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(printWifiLines).not.toHaveBeenCalled();
  } finally { log.mockRestore(); }
});
