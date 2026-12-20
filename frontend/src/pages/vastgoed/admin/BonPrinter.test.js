import { act } from 'react';
import { createRoot } from 'react-dom/client';
import BonPrinter from './BonPrinter';
import { api } from '../../../lib/api';

jest.mock('../../../lib/api', () => ({ api: { get: jest.fn(), put: jest.fn() }, formatError: () => 'Fout' }));
jest.mock('../../../lib/auto-refresh', () => ({ useAutoRefresh: jest.fn() }));
jest.mock('../../../components/BtPrinterCard', () => ({ BtPrinterCard: () => null }));
jest.mock('../../../components/WifiPrinterCard', () => ({ WifiPrinterCard: () => <div>Wifi-configuratie</div> }));

test('enabling Wi-Fi affects only this browser, not the company printer mode', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  api.get.mockResolvedValue({ data: { kiosk_devices: { printer_mode: 'bluetooth', paper_width: 58 } } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<BonPrinter />));
    await act(async () => host.querySelector('[data-testid="bon-printer-mode-wifi"]').click());
    expect(localStorage.getItem('surirent_wifi_printer_enabled')).toBe('1');
    expect(api.put).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Wifi-configuratie');
    await act(async () => host.querySelector('[data-testid="bon-printer-mode-wifi"]').click());
    expect(localStorage.getItem('surirent_wifi_printer_enabled')).toBeNull();
    expect(api.put).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    localStorage.clear();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
