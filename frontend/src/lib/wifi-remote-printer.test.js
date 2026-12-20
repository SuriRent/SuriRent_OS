import { api } from './api';
import { isWifiHelperPaired, isWifiPrinterEnabled, listWifiPrinters, printWifiLines } from './wifi-printer';
import { getWifiRemoteRegistration, registerWifiRemotePrinter, startWifiRemotePrinter, stopWifiRemotePrinter } from './wifi-remote-printer';
import { printWifiContract } from './wifi-contract-print';

jest.mock('./api', () => ({ api: { post: jest.fn(), delete: jest.fn() } }));
jest.mock('./wifi-contract-print', () => ({ printWifiContract: jest.fn() }));
jest.mock('./bt-printer', () => ({ paperWidth: () => 58 }));
jest.mock('./wifi-printer', () => ({
  getWifiPrinter: () => 'Bonprinter',
  isWifiHelperPaired: jest.fn(() => true),
  isWifiPrinterEnabled: jest.fn(() => true),
  listWifiPrinters: jest.fn(),
  printWifiLines: jest.fn(),
}));

let originalWebSocket;
let originalFetch;
let connections;
class FakeSocket {
  static OPEN = 1;
  constructor(url) {
    this.url = url;
    this.readyState = 1;
    this.messages = [];
    connections.push(this);
  }
  send(value) { this.messages.push(JSON.parse(value)); }
  close() { this.readyState = 3; }
}
const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  localStorage.clear();
  connections = [];
  originalWebSocket = global.WebSocket;
  originalFetch = global.fetch;
  global.WebSocket = FakeSocket;
  isWifiHelperPaired.mockReturnValue(true);
  isWifiPrinterEnabled.mockReturnValue(true);
  listWifiPrinters.mockResolvedValue([{ name: 'Bonprinter' }]);
  printWifiLines.mockResolvedValue();
  api.post.mockResolvedValue({ data: { printer_id: 'p1', name: 'Wifi: Bonprinter', device_token: 'device-token' } });
});
afterEach(() => {
  stopWifiRemotePrinter();
  global.WebSocket = originalWebSocket;
  global.fetch = originalFetch;
  localStorage.clear();
  jest.useRealTimers();
});

test('registers explicitly, receives a remote job and confirms Windows acceptance once', async () => {
  startWifiRemotePrinter();
  await registerWifiRemotePrinter();
  await flush();
  expect(api.post).toHaveBeenCalledWith('/settings/kiosk-printers/wifi/register', { name: 'Wifi: Bonprinter' });
  expect(connections).toHaveLength(1);
  const ws = connections[0];
  ws.onopen();
  expect(ws.messages[0]).toEqual({ type: 'auth', role: 'printer', device_token: 'device-token' });
  const job = { type: 'REMOTE_PRINT', job_id: 'job-success', payment_id: 'pay-1', data: { lines: [{ text: 'Bon' }] } };
  ws.onmessage({ data: JSON.stringify(job) });
  ws.onmessage({ data: JSON.stringify(job) });
  await flush();
  expect(printWifiLines).toHaveBeenCalledTimes(1);
  expect(printWifiLines).toHaveBeenCalledWith([{ text: 'Bon' }], 58);
  expect(ws.messages[1]).toEqual({ type: 'REMOTE_PRINT_DONE', job_id: 'job-success', payment_id: 'pay-1', ok: true });
});

test('reports print failure without a successful acknowledgement', async () => {
  startWifiRemotePrinter();
  await registerWifiRemotePrinter();
  await flush();
  const ws = connections[0];
  ws.onopen();
  printWifiLines.mockRejectedValue(new Error('Printer offline'));
  ws.onmessage({ data: JSON.stringify({ type: 'REMOTE_PRINT', job_id: 'job-error', data: { lines: [{ text: 'Bon' }] } }) });
  await flush();
  expect(ws.messages[1]).toMatchObject({ type: 'REMOTE_PRINT_DONE', job_id: 'job-error', ok: false });
  expect(ws.messages[1].error).toContain('Printer offline');
});

test('does not advertise a printer when the helper or selected printer is unavailable', async () => {
  listWifiPrinters.mockResolvedValue([]);
  startWifiRemotePrinter();
  await expect(registerWifiRemotePrinter()).rejects.toThrow('niet beschikbaar');
  expect(api.post).not.toHaveBeenCalled();
  expect(connections).toHaveLength(0);
});

test('forgets a server-revoked remote registration', async () => {
  startWifiRemotePrinter();
  await registerWifiRemotePrinter();
  await flush();
  expect(getWifiRemoteRegistration().id).toBe('p1');
  connections[0].onclose({ code: 4401 });
  expect(getWifiRemoteRegistration()).toBeNull();
});

test('does not open a stale connection when settings change during helper lookup', async () => {
  let resolveLookup;
  startWifiRemotePrinter();
  await registerWifiRemotePrinter();
  await flush();
  expect(connections).toHaveLength(1);
  listWifiPrinters.mockImplementationOnce(() => new Promise((resolve) => { resolveLookup = resolve; }));
  window.dispatchEvent(new Event('wifi-printer-changed'));
  window.dispatchEvent(new Event('wifi-printer-changed'));
  await flush();
  expect(connections).toHaveLength(2);
  resolveLookup([{ name: 'Bonprinter' }]);
  await flush();
  expect(connections).toHaveLength(2);
});

test('does not send an old job acknowledgement on a new printer connection', async () => {
  let finishPrint;
  printWifiLines.mockImplementationOnce(() => new Promise((resolve) => { finishPrint = resolve; }));
  startWifiRemotePrinter();
  await registerWifiRemotePrinter();
  await flush();
  const old = connections[0];
  old.onopen();
  old.onmessage({ data: JSON.stringify({ type: 'REMOTE_PRINT', job_id: 'job-switch', data: { lines: [{ text: 'Bon' }] } }) });
  window.dispatchEvent(new Event('wifi-printer-changed'));
  await flush();
  const current = connections[1];
  current.onopen();
  finishPrint();
  await flush();
  expect(current.messages).toEqual([{ type: 'auth', role: 'printer', device_token: 'device-token' }]);
});

test('claims a contract job with the printer token and reports Windows acceptance', async () => {
  const pdf = new ArrayBuffer(8);
  global.fetch = jest.fn().mockResolvedValueOnce({ ok: true, arrayBuffer: async () => pdf }).mockResolvedValueOnce({ ok: true });
  printWifiContract.mockResolvedValue();
  startWifiRemotePrinter();
  await registerWifiRemotePrinter();
  await flush();
  const ws = connections[0];
  ws.onopen();
  ws.onmessage({ data: JSON.stringify({ type: 'REMOTE_PRINT', job_id: 'job-contract', data: { template: 'contract_pdf' } }) });
  for (let i = 0; i < 10; i += 1) await flush();
  expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/wifi-contract-jobs/job-contract/pdf'),
    expect.objectContaining({ headers: { Authorization: 'Bearer device-token' }, credentials: 'omit' }));
  expect(printWifiContract).toHaveBeenCalledWith(pdf, 'Bonprinter');
  expect(global.fetch).toHaveBeenLastCalledWith(expect.stringContaining('/wifi-contract-jobs/job-contract/result'),
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ ok: true }) }));
});

test('reports contract printing failure without retrying the print', async () => {
  const pdf = new ArrayBuffer(8);
  global.fetch = jest.fn().mockResolvedValueOnce({ ok: true, arrayBuffer: async () => pdf }).mockResolvedValueOnce({ ok: true });
  printWifiContract.mockRejectedValueOnce(new Error('Printer offline'));
  const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    startWifiRemotePrinter();
    await registerWifiRemotePrinter();
    await flush();
    const ws = connections[0];
    ws.onopen();
    const job = { type: 'REMOTE_PRINT', job_id: 'job-contract-failed', data: { template: 'contract_pdf' } };
    ws.onmessage({ data: JSON.stringify(job) });
    ws.onmessage({ data: JSON.stringify(job) });
    for (let i = 0; i < 10; i += 1) await flush();
    expect(printWifiContract).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenLastCalledWith(expect.stringContaining('/wifi-contract-jobs/job-contract-failed/result'),
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ ok: false }) }));
  } finally {
    warning.mockRestore();
  }
});
