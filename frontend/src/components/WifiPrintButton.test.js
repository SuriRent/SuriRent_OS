import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { WifiPrintButton } from './WifiPrintButton';
import { printReceipt } from '../lib/kiosk-print';

jest.mock('../lib/kiosk-print', () => ({ printReceipt: jest.fn() }));
jest.mock('../lib/api', () => ({ api: { get: jest.fn() } }));

let host;
let root;
let previous;
beforeEach(() => {
  previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  printReceipt.mockReset();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
});

test('automatically sends a receipt once and reports Windows acceptance', async () => {
  printReceipt.mockResolvedValue(true);
  await act(async () => root.render(<WifiPrintButton paymentId="p1" />));
  await act(async () => root.render(<WifiPrintButton paymentId="p1" />));
  expect(printReceipt).toHaveBeenCalledTimes(1);
  expect(printReceipt.mock.calls[0][0].paymentId).toBe('p1');
  expect(host.textContent).toContain('Bon naar Windows verstuurd');
});

test('shows a failure and allows a deliberate retry', async () => {
  printReceipt.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await act(async () => root.render(<WifiPrintButton paymentId="p1" />));
  expect(host.querySelector('[role="alert"]').textContent).toContain('Afdruk niet bevestigd');
  await act(async () => host.querySelector('button').click());
  expect(printReceipt).toHaveBeenCalledTimes(2);
  expect(host.textContent).toContain('Bon naar Windows verstuurd');
});
