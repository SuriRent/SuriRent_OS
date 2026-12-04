import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from './api';
import { customerDisplayRequest, customerDisplayState, customerDisplayUrl, useCashierDisplay } from './customer-display';

jest.mock('./api', () => ({
  api: { put: jest.fn(), post: jest.fn(), delete: jest.fn() }, formatError: (error) => error.message,
  MONTHS_NL: jest.requireActual('./api').MONTHS_NL,
}));
const apartment = { tenant_id: 'tenant-1', number: 'HUIS 1A' };
const overview = {
  tenant: { id: 'tenant-1', name: 'Jan', pin: '1234', notes: 'private' },
  total_due: 6000, balance: { currency: 'SRD' },
  open_invoices: [{ id: 'inv-1', outstanding: 6000, description: 'Huur augustus' }],
};

test('only the current tenant financial projection is shared; admin screens and old tenants clear it', () => {
  const input = { step: 'overview', apartment, overview };
  const result = customerDisplayState(input);
  expect(result.total).toBe(6000);
  expect(result.tenant_name).toBe('Jan');
  expect(JSON.stringify(result)).not.toMatch(/1234|private/);
  expect(customerDisplayState({ ...input, step: 'admin:huurders' })).toEqual({ stage: 'idle' });
  expect(customerDisplayState({ ...input, apartment: { tenant_id: 'tenant-2' } })).toEqual({ stage: 'idle' });
});

test('live invoice selection is separate from checkout confirmation and bank transfer stays unavailable', () => {
  const input = { step: 'pay', apartment, overview, selection: {
    tenant_id: 'tenant-1', amount: 3000, lines: [{ key: 'custom', label: 'Handmatig', amount: 3000, selected: true }],
  } };
  expect(customerDisplayState(input)).toMatchObject({ total: 3000, lines: [{ selected: true }] });
  expect(customerDisplayState({ ...input, selection: { ...input.selection, tenant_id: 'tenant-2' } }).total).toBe(0);
  expect(customerDisplayState({ ...input, step: 'method', payload: { amount: 3000 }, methods: [
    { v: 'contant' }, { v: 'bank' }, { v: 'uni5pay_qr' },
  ] })).toMatchObject({ stage: 'method', total: 3000, methods: ['contant', 'uni5pay_qr'] });
});

test('invoice design receives real due dates, statuses and only the apartment photo', () => {
  const data = {
    ...overview,
    open_invoices: [{ id: 'old', outstanding: 6000, due_date: '2026-10-10', period_month: 10, period_year: 2026 }],
    current_invoices: [{ id: 'current', outstanding: 8000, due_date: '2026-11-10', period_month: 11, period_year: 2026 }],
    future_invoices: [{ id: 'future', outstanding: 8000, due_date: '2026-12-10', period_month: 12, period_year: 2026 }],
  };
  const input = {
    step: 'overview', overview: data,
    apartment: { ...apartment, photo_url: '/api/landing/asset/property-photo', tenant_id_photo_url: '/private-id' },
  };
  const result = customerDisplayState(input);
  expect(result.apartment_photo).toBe('/api/landing/asset/property-photo');
  expect(result.lines).toMatchObject([
    { label: 'Huur oktober 2026', due_date: '2026-10-10', status: 'overdue' },
    { label: 'Huur november 2026', due_date: '2026-11-10', status: 'due' },
    { label: 'Huur december 2026', due_date: '2026-12-10', status: 'future' },
  ]);
  expect(JSON.stringify(result)).not.toContain('private-id');
  const selected = customerDisplayState({ ...input, step: 'method', payload: { amount: 6000 }, selection: {
    tenant_id: apartment.tenant_id, amount: 6000, lines: [{ key: 'inv:old', label: 'Oktober', amount: 6000, selected: true }],
  } });
  expect(selected.lines).toEqual([expect.objectContaining({ selected: true, status: 'overdue', due_date: '2026-10-10' })]);
});

test('pairing token is a fragment, never a request query parameter', () => {
  window.history.replaceState({}, '', '/c/bedrijf/kiosk');
  const url = new URL(customerDisplayUrl({ id: 'display-1', token: 'limited-secret' }));
  expect(url.pathname).toContain('/kiosk/klant');
  expect(url.search).toBe('?display=display-1');
  expect(url.hash).toBe('#token=limited-secret');
  window.history.replaceState({}, '', '/');
});

test('customer requests use only the limited token, without browser auth cookies or URL credentials', async () => {
  const original = global.fetch;
  global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ connected: true }) });
  try {
    await customerDisplayRequest('display-1', 'limited-secret');
    const [url, options] = global.fetch.mock.calls[0];
    expect(url).not.toContain('limited-secret');
    expect(options).toMatchObject({
      credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
      headers: { 'X-Customer-Display-Token': 'limited-secret' },
    });
    expect(options.headers.Authorization).toBeUndefined();
  } finally { global.fetch = original; }
});

test('cashier publishes only the current revision and ignores stale customer commands', async () => {
  const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: require('crypto').webcrypto });
  jest.useFakeTimers();
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  sessionStorage.setItem('surirent_customer_display_pair', JSON.stringify({ id: 'display-1', token: 'secret' }));
  api.put.mockResolvedValue({ data: { connected: true, command: null } });
  const host = document.createElement('div');
  const root = createRoot(host);
  let hook;
  function Probe({ state }) { hook = useCashierDisplay(state); return null; }
  try {
    await act(async () => root.render(<Probe state={{ stage: 'method', total: 6000 }} />));
    await act(async () => jest.advanceTimersByTime(1));
    const revision = api.put.mock.calls[0][1].revision;
    api.put.mockResolvedValue({ data: { connected: true, command: { id: 'command-1', revision, method: 'contant' } } });
    await act(async () => jest.advanceTimersByTime(500));
    expect(hook.command.method).toBe('contant');
    await act(async () => root.render(<Probe state={{ stage: 'overview', total: 6000 }} />));
    expect(hook.command).toBeNull();
    expect(api.post).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    sessionStorage.clear();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    jest.useRealTimers();
    if (cryptoDescriptor) Object.defineProperty(globalThis, 'crypto', cryptoDescriptor);
    else delete globalThis.crypto;
  }
});
