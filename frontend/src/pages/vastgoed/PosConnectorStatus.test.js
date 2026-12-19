import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../../lib/api';
import { KioskHeaderLiveButtons } from '../../components/KioskLiveStatus';
import PosConnectorStatus, { usePosConnectorPreference } from './PosConnectorStatus';

jest.mock('../../lib/api', () => ({ api: { get: jest.fn() } }));
jest.mock('../../components/PrinterLamp', () => ({
  PrinterLamp: () => <button data-testid="kiosk-printer-lamp" />,
}));
let mockLiveState = { connected: true };
const mockLiveListeners = new Set();
jest.mock('../../lib/kiosk-live', () => ({
  getKioskLiveState: () => mockLiveState,
  subscribeKioskLive: listener => { mockLiveListeners.add(listener); return () => mockLiveListeners.delete(listener); },
}));

const connector = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
const other = 'b0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
let host;
let root;
let previous;

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockLiveState = { connected: true };
  window.localStorage.clear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  await act(async () => root.unmount());
  jest.useRealTimers();
  host.remove();
  window.localStorage.clear();
  globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
});

test('shows live cloud status, offline and an unknown state on failures', async () => {
  api.get.mockResolvedValueOnce({ data: { online: true, fresh_for_ms: 20000 } })
    .mockResolvedValueOnce({ data: { online: false, fresh_for_ms: 0 } })
    .mockRejectedValueOnce(new Error('offline'));
  await act(async () => root.render(<PosConnectorStatus connectorId={connector} />));
  expect(host.textContent).toContain('Kiosk en connector verbonden');
  expect(host.querySelector('.motion-safe\\:animate-pulse')).not.toBeNull();
  await act(async () => host.querySelector('button').click());
  expect(document.body.textContent).toContain('pinautomaat en betaling zijn niet gecontroleerd');
  await act(async () => document.querySelector('[data-testid="kiosk-connector-lamp-panel"] button').click());
  await act(async () => jest.advanceTimersByTime(5000));
  expect(host.textContent).toContain('Connector niet verbonden');
  expect(host.querySelector('.bg-red-500')).not.toBeNull();
  await act(async () => jest.advanceTimersByTime(5000));
  expect(host.textContent).toContain('Connectorstatus onbekend');
  expect(host.querySelector('.bg-amber-400')).not.toBeNull();
});

test('expires a previously confirmed status while a later request is pending', async () => {
  api.get.mockResolvedValueOnce({ data: { online: true, fresh_for_ms: 6000 } })
    .mockReturnValue(new Promise(() => {}));
  await act(async () => root.render(<PosConnectorStatus connectorId={connector} />));
  expect(host.textContent).toContain('Kiosk en connector verbonden');
  await act(async () => jest.advanceTimersByTime(6000));
  expect(host.textContent).toContain('Connectorstatus onbekend');
});

test('discards delayed status for a previously selected connector', async () => {
  let resolve;
  api.get.mockReturnValueOnce(new Promise(done => { resolve = done; }))
    .mockResolvedValueOnce({ data: { online: false, fresh_for_ms: 0 } });
  await act(async () => root.render(<PosConnectorStatus connectorId={connector} />));
  await act(async () => root.render(<PosConnectorStatus connectorId={other} />));
  await act(async () => resolve({ data: { online: true, fresh_for_ms: 20000 } }));
  expect(host.textContent).toContain('Connector niet verbonden');
});

test('rechecks when the kiosk becomes visible instead of retaining a stale green indicator', async () => {
  api.get.mockResolvedValueOnce({ data: { online: true, fresh_for_ms: 20000 } })
    .mockReturnValueOnce(new Promise(() => {}));
  const hidden = Object.getOwnPropertyDescriptor(document, 'hidden');
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  try {
    await act(async () => root.render(<PosConnectorStatus connectorId={connector} />));
    expect(host.textContent).toContain('Kiosk en connector verbonden');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(host.textContent).toContain('Connectorstatus onbekend');
    expect(api.get).toHaveBeenCalledTimes(2);
  } finally {
    if (hidden) Object.defineProperty(document, 'hidden', hidden);
    else delete document.hidden;
  }
});

test('does not show green when the kiosk live connection is down', async () => {
  api.get.mockResolvedValue({ data: { online: true, fresh_for_ms: 20000 } });
  await act(async () => root.render(<PosConnectorStatus connectorId={connector} />));
  expect(host.querySelector('button').dataset.level).toBe('connected');
  await act(async () => {
    mockLiveState = { connected: false };
    mockLiveListeners.forEach(listener => listener());
  });
  expect(host.querySelector('button').dataset.level).toBe('disconnected');
  expect(host.textContent).toContain('Kiosk niet verbonden');
  await act(async () => {
    mockLiveState = { connected: true };
    mockLiveListeners.forEach(listener => listener());
  });
  expect(host.querySelector('button').dataset.level).toBe('connected');
});

test('places the connector indicator directly after the printer in the header', async () => {
  api.get.mockImplementation(url => Promise.resolve({ data: url.endsWith('/status')
    ? { online: true, fresh_for_ms: 20000 } : { count: 0 } }));
  await act(async () => root.render(<KioskHeaderLiveButtons isAdmin={false}
    connectorIndicator={<PosConnectorStatus connectorId={connector} />} />));
  const printer = host.querySelector('[data-testid="kiosk-printer-lamp"]');
  expect(printer.nextElementSibling).toBe(host.querySelector('[data-testid="kiosk-connector-lamp"]'));
});

test('tracks the local company preference and same-tab changes', async () => {
  function Preference({ company }) {
    return <p>{usePosConnectorPreference(company) || 'geen'}</p>;
  }
  const key = 'surirent.pos.connectorPreference:company';
  await act(async () => root.render(<Preference company="company" />));
  expect(host.textContent).toBe('geen');
  await act(async () => {
    window.localStorage.setItem(key, connector);
    window.dispatchEvent(new CustomEvent('surirent:pos-connector-preference-changed', { detail: { key } }));
  });
  expect(host.textContent).toBe(connector);
  await act(async () => root.render(<Preference company="other" />));
  expect(host.textContent).toBe('geen');
  await act(async () => root.render(<Preference company="company" />));
  expect(host.textContent).toBe(connector);
  await act(async () => {
    window.localStorage.removeItem(key);
    window.dispatchEvent(new CustomEvent('surirent:pos-connector-preference-changed', { detail: { key } }));
  });
  expect(host.textContent).toBe('geen');
});
