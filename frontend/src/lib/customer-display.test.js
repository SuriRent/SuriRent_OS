import { act, StrictMode } from 'react';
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

describe('account-bound cashier display', () => {
  const pair = { id: 'display-1', token: 'secret', name: 'Mijn kassa' };
  let cryptoDescriptor;
  let previous;
  let root;
  let hook;
  function Probe({ state = { stage: 'method', total: 6000 }, scope = 'company-a' }) {
    hook = useCashierDisplay(state, scope);
    return null;
  }
  beforeEach(() => {
    cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: require('crypto').webcrypto });
    jest.useFakeTimers();
    jest.clearAllMocks();
    previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    sessionStorage.clear();
    localStorage.clear();
    api.post.mockResolvedValue({ data: { pair } });
    api.put.mockResolvedValue({ data: { connected: true, command: null } });
    api.delete.mockResolvedValue({ data: { ok: true } });
    root = createRoot(document.createElement('div'));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    sessionStorage.clear();
    localStorage.clear();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    jest.useRealTimers();
    if (cryptoDescriptor) Object.defineProperty(globalThis, 'crypto', cryptoDescriptor);
    else delete globalThis.crypto;
  });

  test('restores the account link without local storage and sends the current controller on every update', async () => {
    await act(async () => root.render(<Probe />));
    expect(hook.pair).toEqual(pair);
    const [, body, config] = api.post.mock.calls[0];
    expect(api.post.mock.calls[0][0]).toBe('/kiosk/customer-displays/claim');
    expect(body.controller_id).toHaveLength(32);
    expect(body.legacy_token).toBeUndefined();
    expect(config.headers['X-Customer-Display-Controller']).toBe(body.controller_id);
    await act(async () => jest.advanceTimersByTime(1));
    expect(api.put.mock.calls[0][2].headers['X-Customer-Display-Controller']).toBe(body.controller_id);
    expect(sessionStorage.getItem('surirent_customer_display_pair')).toBeNull();
  });

  test('migrates the old tab link once, publishes only the current revision and ignores stale commands', async () => {
    sessionStorage.setItem('surirent_customer_display_pair', JSON.stringify(pair));
    await act(async () => root.render(<Probe />));
    expect(api.post.mock.calls[0][1]).toMatchObject({ legacy_id: pair.id, legacy_token: pair.token });
    expect(sessionStorage.getItem('surirent_customer_display_pair')).toBeNull();
    await act(async () => jest.advanceTimersByTime(1));
    const revision = api.put.mock.calls[0][1].revision;
    api.put.mockResolvedValue({ data: { connected: true, command: { id: 'command-1', revision, method: 'contant' } } });
    await act(async () => jest.advanceTimersByTime(500));
    expect(hook.command.method).toBe('contant');
    await act(async () => root.render(<Probe state={{ stage: 'overview', total: 6000 }} />));
    expect(hook.command).toBeNull();
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  test('permanently stops the old publisher and clears customer commands after another device takes over', async () => {
    await act(async () => root.render(<Probe />));
    await act(async () => jest.advanceTimersByTime(1));
    const revision = api.put.mock.calls[0][1].revision;
    api.put.mockResolvedValueOnce({ data: { connected: true, command: { id: 'choice', revision, method: 'contant' } } });
    await act(async () => jest.advanceTimersByTime(500));
    expect(hook.command).not.toBeNull();
    api.put.mockRejectedValueOnce({ response: { status: 409 }, message: 'Overgenomen' });
    await act(async () => jest.advanceTimersByTime(500));
    const count = api.put.mock.calls.length;
    expect(hook.takenOver).toBe(true);
    expect(hook.connected).toBe(false);
    expect(hook.command).toBeNull();
    await act(async () => jest.advanceTimersByTime(10000));
    expect(api.put).toHaveBeenCalledTimes(count);
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  test('does not silently create a replacement link when recovery fails', async () => {
    api.post.mockRejectedValueOnce(new Error('Backend onbereikbaar'));
    await act(async () => root.render(<Probe />));
    expect(hook.error).toBe('Backend onbereikbaar');
    expect(hook.resolved).toBe(false);
    await expect(hook.create('Kassa')).rejects.toThrow('Haal eerst');
    expect(api.post).toHaveBeenCalledTimes(1);
    await act(async () => hook.retry());
    expect(hook.pair).toEqual(pair);
    expect(hook.resolved).toBe(true);
  });

  test('creates and revokes an account link with the same controller, without saving a browser pairing', async () => {
    api.post.mockResolvedValueOnce({ data: { pair: null } }).mockResolvedValueOnce({ data: pair });
    await act(async () => root.render(<Probe />));
    await act(async () => hook.create('Mijn kassa'));
    expect(hook.pair).toEqual(pair);
    const [, claimBody] = api.post.mock.calls[0];
    expect(api.post.mock.calls[1][1]).toEqual({ name: 'Mijn kassa', controller_id: claimBody.controller_id });
    await act(async () => hook.disconnect());
    expect(api.delete.mock.calls[0]).toEqual([
      `/kiosk/customer-displays/${pair.id}`,
      expect.objectContaining({ headers: { 'X-Customer-Display-Controller': claimBody.controller_id } }),
    ]);
    expect(hook.pair).toBeNull();
    expect(sessionStorage.length).toBe(0);
  });

  test('clears the previous company link before recovering the next scoped account', async () => {
    await act(async () => root.render(<Probe />));
    await act(async () => jest.advanceTimersByTime(1));
    api.post.mockResolvedValueOnce({ data: { pair: { ...pair, id: 'display-b' } } });
    await act(async () => root.render(<Probe scope="company-b" state={{ stage: 'idle' }} />));
    await act(async () => jest.advanceTimersByTime(1));
    expect(hook.pair.id).toBe('display-b');
    expect(api.put.mock.calls[1][0]).toBe('/kiosk/customer-displays/display-b');
    expect(api.put.mock.calls[1][1].stage).toBe('idle');
    expect(api.post.mock.calls[1][1].controller_id).not.toBe(api.post.mock.calls[0][1].controller_id);
  });

  test('StrictMode setup retries share a controller instead of taking themselves over', async () => {
    await act(async () => root.render(<StrictMode><Probe /></StrictMode>));
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(api.post.mock.calls[0][1].controller_id).toBe(api.post.mock.calls[1][1].controller_id);
    await act(async () => jest.advanceTimersByTime(1));
    expect(hook.pair).toEqual(pair);
    expect(api.put).toHaveBeenCalledTimes(1);
  });
});
