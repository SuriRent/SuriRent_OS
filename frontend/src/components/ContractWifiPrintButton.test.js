import { act } from 'react';
import { createRoot } from 'react-dom/client';
import ContractWifiPrintButton from './ContractWifiPrintButton';
import { api } from '../lib/api';
import { printWifiContract } from '../lib/wifi-contract-print';

jest.mock('../lib/api', () => ({ api: { get: jest.fn(), post: jest.fn() }, formatError: (error) => error.message }));
jest.mock('../lib/wifi-printer', () => ({ getWifiPrinter: () => 'A4 kantoor', isWifiPrinterEnabled: () => true }));
jest.mock('../lib/wifi-remote-printer', () => ({ getWifiRemoteRegistration: () => null }));
jest.mock('../lib/wifi-contract-print', () => ({ printWifiContract: jest.fn() }));

test('offers local and remote printers and prints the complete local PDF', async () => {
  const pdf = new ArrayBuffer(8);
  api.get.mockImplementation((url) => Promise.resolve({ data: url.includes('/online')
    ? [{ id: 'remote', name: 'Andere computer', kind: 'wifi' }] : pdf }));
  printWifiContract.mockResolvedValue();
  const old = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ContractWifiPrintButton contract={{ id: 'c1' }} />));
    await act(async () => host.querySelector('[data-testid="contract-print-c1"]').click());
    expect(host.textContent).toContain('Andere computer (op afstand)');
    const local = [...host.querySelectorAll('button')].find((item) => item.textContent.includes('A4 kantoor'));
    await act(async () => local.click());
    expect(api.get).toHaveBeenCalledWith('/contracts/c1/wifi-print-pdf', { responseType: 'arraybuffer' });
    expect(printWifiContract).toHaveBeenCalledWith(pdf, 'A4 kantoor');
    expect(host.textContent).toContain('Contract naar Windows verstuurd');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = old;
  }
});
