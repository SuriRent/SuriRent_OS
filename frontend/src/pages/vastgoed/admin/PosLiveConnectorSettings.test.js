import { act } from 'react';
import { createRoot } from 'react-dom/client';
import PosLiveConnectorSettings from './PosLiveConnectorSettings';
import { api } from '../../../lib/api';

jest.mock('../../../lib/api', () => ({
  api: { get: jest.fn(), post: jest.fn() },
  formatError: error => error.message,
}));

const base = '/settings/pos-live-connectors';
const id = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
const secret = 'a'.repeat(43);
const expiresAt = '2030-01-01T10:00:00Z';
let host, root, previous;

function button(text) {
  return [...host.querySelectorAll('button')].find(item => item.textContent === text);
}

beforeEach(() => {
  jest.clearAllMocks();
  window.localStorage.clear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
});

test('hides production setup when disabled and no registrations exist', async () => {
  api.get.mockResolvedValue({ data: { enabled: false, has_connectors: false } });
  await act(async () => root.render(<PosLiveConnectorSettings />));
  expect(host.querySelector('[data-testid="pos-live-settings"]')).toBeNull();
  expect(api.get).toHaveBeenCalledTimes(1);
});

test('explains why a connector ID is unavailable in kiosk settings', async () => {
  api.get.mockResolvedValue({ data: { enabled: false, has_connectors: false } });
  await act(async () => root.render(<PosLiveConnectorSettings showWhenUnavailable />));
  expect(host.textContent).toContain('Daarom is er nog geen connector-ID');
  expect(button('Connector voorbereiden')).toBeUndefined();
  expect(api.post).not.toHaveBeenCalled();
});

test('prepares a production connector and only shows the code in memory', async () => {
  let list = [];
  api.get.mockImplementation(async url => ({ data: url.endsWith('/availability')
    ? { enabled: true, has_connectors: list.length > 0 } : list }));
  api.post.mockImplementation(async () => {
    list = [{ id, name: 'Kassa', status: 'pending', online: false }];
    return { data: { id, mode: 'live', enrollment_token: secret, expires_at: expiresAt } };
  });
  await act(async () => root.render(<PosLiveConnectorSettings />));
  expect(host.textContent).toContain('betalingen zijn niet beschikbaar');
  const input = host.querySelector('input');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Kassa');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => button('Connector voorbereiden').click());
  expect(api.post).toHaveBeenCalledWith(base, { name: 'Kassa' });
  expect(host.querySelector('[data-testid="pos-live-enrollment"]').textContent).toContain(secret);
  expect(button('Connector voorbereiden').disabled).toBe(true);
  await act(async () => button('Code verbergen').click());
  expect(host.textContent).not.toContain(secret);
});

test('sends a connection-only request and displays its acknowledgement', async () => {
  const probeId = 'c0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
  let state = 'pending';
  api.get.mockImplementation(async url => {
    if (url.endsWith('/availability')) return { data: { enabled: true, has_connectors: true } };
    if (url === base) return { data: [{ id, name: 'Kassa', status: 'active', online: true }] };
    return { data: { id: probeId, state, expires_at: expiresAt } };
  });
  api.post.mockResolvedValue({ data: { id: probeId, state: 'pending', expires_at: expiresAt } });
  await act(async () => root.render(<PosLiveConnectorSettings />));
  expect(api.post).not.toHaveBeenCalled();
  expect([...host.querySelectorAll('button')].some(element => element.textContent === 'Test vanaf deze kiosk')).toBe(false);
  await act(async () => button('Test verbinding met Windows').click());
  expect(api.post).toHaveBeenCalledWith(`${base}/${id}/connection-probe`);
  expect(host.textContent).toContain('Wacht op de Windows-connector');
  expect(button('Test verbinding met Windows').disabled).toBe(true);
  state = 'received';
  await act(async () => button('Controleer teststatus').click());
  expect(host.textContent).toContain('testopdracht ontvangen en bevestigd');
  expect(host.textContent).toContain('geen betaalgegevens of betaling');
});

test('tests the selected Windows connector through the kiosk session without starting a payment', async () => {
  const probeId = 'c0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
  let state = 'pending';
  api.get.mockImplementation(async url => {
    if (url.endsWith('/availability')) return { data: { enabled: true, has_connectors: true } };
    if (url === base) return { data: [{ id, name: 'Kassa', status: 'active', online: true }] };
    return { data: { id: probeId, state, expires_at: expiresAt } };
  });
  api.post.mockResolvedValue({ data: { id: probeId, state: 'pending', expires_at: expiresAt } });
  window.localStorage.setItem('surirent.pos.connectorPreference:company-a', id);
  await act(async () => root.render(<PosLiveConnectorSettings kiosk companyId="company-a" />));
  expect(api.post).not.toHaveBeenCalled();
  await act(async () => button('Test vanaf deze kiosk').click());
  expect(api.post).toHaveBeenCalledWith(`/kiosk/pos-live-connectors/${id}/connection-probe`);
  expect(host.textContent).toContain('Wacht op de Windows-connector');
  state = 'received';
  await act(async () => button('Controleer kiosktest').click());
  expect(api.get).toHaveBeenCalledWith(`/kiosk/pos-live-connectors/${id}/connection-probe`, { timeout: 10000 });
  expect(host.textContent).toContain('testopdracht ontvangen en bevestigd');
  expect(host.textContent).toContain('Deze test koppelt de kiosk nog niet aan de connector voor betalingen.');
  expect(host.textContent).toContain('geen betaalgegevens of betaling');
});

test('does not claim an unknown kiosk test response belongs to the attempted test', async () => {
  const probeId = 'c0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
  api.get.mockImplementation(async url => {
    if (url.endsWith('/availability')) return { data: { enabled: true, has_connectors: true } };
    if (url === base) return { data: [{ id, name: 'Kassa', status: 'active', online: true }] };
    return { data: { id: probeId, state: 'received', expires_at: expiresAt } };
  });
  api.post.mockRejectedValue(new Error('Offline'));
  window.localStorage.setItem('surirent.pos.connectorPreference:company-a', id);
  await act(async () => root.render(<PosLiveConnectorSettings kiosk companyId="company-a" />));
  await act(async () => button('Test vanaf deze kiosk').click());
  expect(button('Test vanaf deze kiosk').disabled).toBe(true);
  await act(async () => button('Controleer kiosktest').click());
  expect(host.textContent).toContain('niet vast te stellen of dit de eerder gestarte test is');
  expect(host.textContent).not.toContain('testopdracht ontvangen en bevestigd');
  expect(api.post).toHaveBeenCalledTimes(1);
});

test('stores a kiosk connector preference only in this browser and company', async () => {
  const secondId = 'b0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
  const pendingId = 'c0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
  let list = [
    { id, name: 'Kassa', status: 'active', online: true },
    { id: secondId, name: 'Andere kassa', status: 'active', online: true },
    { id: pendingId, name: 'Nog niet gekoppeld', status: 'pending', online: false },
  ];
  api.get.mockImplementation(async url => ({ data: url.endsWith('/availability')
    ? { enabled: true, has_connectors: true } : list }));
  api.post.mockResolvedValue({ data: { id: pendingId, state: 'pending', expires_at: expiresAt } });
  await act(async () => root.render(<PosLiveConnectorSettings kiosk companyId="company-a" />));
  const preference = host.querySelector('[data-testid="kiosk-connector-preference"]');
  const select = preference.querySelector('select');
  expect(select.options).toHaveLength(3);
  expect(preference.textContent).toContain('start geen betaling');
  await act(async () => {
    select.value = secondId;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await act(async () => button('Voorkeur opslaan').click());
  expect(window.localStorage.getItem('surirent.pos.connectorPreference:company-a')).toBe(secondId);
  expect(preference.textContent).toContain('Opgeslagen voorkeur: Andere kassa.');
  expect(api.post).not.toHaveBeenCalled();
  await act(async () => button('Test vanaf deze kiosk').click());
  expect(api.post).toHaveBeenCalledWith(`/kiosk/pos-live-connectors/${secondId}/connection-probe`);

  await act(async () => root.render(<PosLiveConnectorSettings kiosk companyId="company-b" />));
  expect(host.querySelector('[data-testid="kiosk-connector-preference"]').textContent).not.toContain('Opgeslagen voorkeur: Andere kassa.');
  expect(window.localStorage.getItem('surirent.pos.connectorPreference:company-b')).toBeNull();
  await act(async () => root.render(<PosLiveConnectorSettings kiosk companyId="company-a" />));
  const restored = host.querySelector('[data-testid="kiosk-connector-preference"]');
  expect(restored.textContent).toContain('Opgeslagen voorkeur: Andere kassa.');
  list = [{ id: secondId, name: 'Andere kassa', status: 'revoked', online: false }];
  await act(async () => button('Status vernieuwen').click());
  expect(restored.textContent).toContain('niet actief of niet meer beschikbaar');
  expect(window.localStorage.getItem('surirent.pos.connectorPreference:company-a')).toBe(secondId);
  await act(async () => button('Voorkeur verwijderen').click());
  expect(window.localStorage.getItem('surirent.pos.connectorPreference:company-a')).toBeNull();
});

test('reports storage errors rather than claiming that a preference was saved', async () => {
  api.get.mockImplementation(async url => ({ data: url.endsWith('/availability')
    ? { enabled: true, has_connectors: true } : [{ id, name: 'Kassa', status: 'active', online: true }] }));
  await act(async () => root.render(<PosLiveConnectorSettings kiosk companyId="company-a" />));
  const preference = host.querySelector('[data-testid="kiosk-connector-preference"]');
  const select = preference.querySelector('select');
  await act(async () => {
    select.value = id;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const failWrite = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
  try {
    await act(async () => button('Voorkeur opslaan').click());
    expect(preference.textContent).toContain('kon niet worden opgeslagen');
    expect(preference.textContent).not.toContain('Opgeslagen voorkeur: Kassa.');
    expect(window.localStorage.getItem('surirent.pos.connectorPreference:company-a')).toBeNull();
  } finally {
    failWrite.mockRestore();
  }
});

test('requires a confirmed company and refreshes changed or malformed preferences', async () => {
  const key = 'surirent.pos.connectorPreference:company-a';
  api.get.mockImplementation(async url => ({ data: url.endsWith('/availability')
    ? { enabled: true, has_connectors: true } : [{ id, name: 'Kassa', status: 'active', online: true }] }));
  window.localStorage.setItem(key, 'invalid');
  await act(async () => root.render(<PosLiveConnectorSettings kiosk companyId="company-a" />));
  expect(host.textContent).toContain('opgeslagen connectorvoorkeur is ongeldig');
  expect(button('Test vanaf deze kiosk')).toBeUndefined();
  await act(async () => {
    window.localStorage.setItem(key, id);
    window.dispatchEvent(new StorageEvent('storage', { key, newValue: id }));
  });
  expect(host.textContent).toContain('Opgeslagen voorkeur: Kassa.');
  await act(async () => root.render(<PosLiveConnectorSettings kiosk />));
  const preference = host.querySelector('[data-testid="kiosk-connector-preference"]');
  expect(preference.textContent).toContain('Het actieve bedrijf is niet bevestigd');
  expect(preference.querySelector('select').disabled).toBe(true);
  expect(button('Test vanaf deze kiosk')).toBeUndefined();
  expect(api.post).not.toHaveBeenCalled();
});

test('requires a status check before retrying an unconfirmed connection test', async () => {
  api.get.mockImplementation(async url => {
    if (url.endsWith('/availability')) return { data: { enabled: true, has_connectors: true } };
    if (url === base) return { data: [{ id, name: 'Kassa', status: 'active', online: true }] };
    return { data: { state: 'none' } };
  });
  api.post.mockRejectedValue(new Error('Offline'));
  await act(async () => root.render(<PosLiveConnectorSettings />));
  await act(async () => button('Test verbinding met Windows').click());
  expect(button('Test verbinding met Windows').disabled).toBe(true);
  expect(host.textContent).toContain('Controleer eerst de teststatus');
  await act(async () => button('Controleer teststatus').click());
  expect(button('Test verbinding met Windows').disabled).toBe(false);
  expect(api.post).toHaveBeenCalledTimes(1);
});

test('does not present a different connection test as the one that was sent', async () => {
  const first = 'c0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
  const second = 'd0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
  api.get.mockImplementation(async url => {
    if (url.endsWith('/availability')) return { data: { enabled: true, has_connectors: true } };
    if (url === base) return { data: [{ id, name: 'Kassa', status: 'active', online: true }] };
    return { data: { id: second, state: 'received', expires_at: expiresAt } };
  });
  api.post.mockResolvedValue({ data: { id: first, state: 'pending', expires_at: expiresAt } });
  await act(async () => root.render(<PosLiveConnectorSettings />));
  await act(async () => button('Test verbinding met Windows').click());
  await act(async () => button('Controleer teststatus').click());
  expect(host.textContent).toContain('Een andere test heeft deze vervangen');
  expect(host.textContent).not.toContain('testopdracht ontvangen en bevestigd');
});

test('hides a pairing code after the connector is paired elsewhere', async () => {
  jest.useFakeTimers();
  let list = [];
  api.get.mockImplementation(async url => ({ data: url.endsWith('/availability')
    ? { enabled: true, has_connectors: list.length > 0 } : list }));
  api.post.mockImplementation(async () => {
    list = [{ id, name: 'Kassa', status: 'pending', online: false }];
    return { data: { id, mode: 'live', enrollment_token: secret, expires_at: expiresAt } };
  });
  try {
    await act(async () => root.render(<PosLiveConnectorSettings />));
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(host.querySelector('input'), 'Kassa');
      host.querySelector('input').dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => button('Connector voorbereiden').click());
    expect(host.textContent).toContain(secret);
    list = [{ id, name: 'Kassa', status: 'active', online: true }];
    await act(async () => { jest.advanceTimersByTime(5000); });
    expect(host.textContent).not.toContain(secret);
    expect(api.post).toHaveBeenCalledTimes(1);
  } finally { jest.useRealTimers(); }
});

test('removes expired one-time release codes without issuing another', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-01-01T10:00:00Z'));
  api.get.mockImplementation(async url => ({ data: url.endsWith('/availability')
    ? { enabled: false, has_connectors: true } : [{ id, name: 'Kassa', status: 'revoked', online: false }] }));
  api.post.mockResolvedValue({ data: {
    id, mode: 'live', release_token: secret, expires_at: '2026-01-01T10:00:06Z',
  } });
  try {
    await act(async () => root.render(<PosLiveConnectorSettings />));
    await act(async () => button('Code voor lokale ontkoppeling').click());
    expect(host.textContent).toContain(secret);
    await act(async () => { jest.advanceTimersByTime(6000); });
    expect(host.textContent).not.toContain(secret);
    expect(api.post).toHaveBeenCalledTimes(1);
  } finally { jest.useRealTimers(); }
});

test('removes an expired pairing code and explains how to prepare a new connector', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-01-01T10:00:00Z'));
  let list = [];
  api.get.mockImplementation(async url => ({ data: url.endsWith('/availability')
    ? { enabled: true, has_connectors: list.length > 0 } : list }));
  api.post.mockImplementation(async () => {
    list = [{ id, name: 'Kassa', status: 'pending', online: false }];
    return { data: { id, mode: 'live', enrollment_token: secret, expires_at: '2026-01-01T10:00:06Z' } };
  });
  try {
    await act(async () => root.render(<PosLiveConnectorSettings />));
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(host.querySelector('input'), 'Kassa');
      host.querySelector('input').dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => button('Connector voorbereiden').click());
    expect(host.textContent).toContain(secret);
    await act(async () => { jest.advanceTimersByTime(6000); });
    expect(host.textContent).not.toContain(secret);
    expect(host.textContent).toContain('Trek de wachtende connector in');
    expect(api.post).toHaveBeenCalledTimes(1);
  } finally { jest.useRealTimers(); }
});

test('hides pairing details when the connector disappears from the current company', async () => {
  let list = [];
  api.get.mockImplementation(async url => ({ data: url.endsWith('/availability')
    ? { enabled: true, has_connectors: list.length > 0 } : list }));
  api.post.mockImplementation(async () => {
    list = [{ id, name: 'Kassa', status: 'pending', online: false }];
    return { data: { id, mode: 'live', enrollment_token: secret, expires_at: expiresAt } };
  });
  await act(async () => root.render(<PosLiveConnectorSettings />));
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(host.querySelector('input'), 'Kassa');
    host.querySelector('input').dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => button('Connector voorbereiden').click());
  expect(host.textContent).toContain(secret);
  list = [];
  await act(async () => button('Status vernieuwen').click());
  expect(host.textContent).not.toContain(secret);
});

test('permits authorized recovery of existing connectors when registration is disabled', async () => {
  let connector = { id, name: 'Kassa', status: 'active', online: false };
  api.get.mockImplementation(async url => ({ data: url.endsWith('/availability')
    ? { enabled: false, has_connectors: true } : [connector] }));
  api.post.mockImplementation(async url => {
    if (url.endsWith('/revoke')) {
      connector = { ...connector, status: 'revoked' };
      return { data: { status: 'revoked' } };
    }
    return { data: { id, mode: 'live', release_token: secret, expires_at: expiresAt } };
  });
  const confirm = jest.spyOn(window, 'confirm').mockReturnValue(true);
  try {
    await act(async () => root.render(<PosLiveConnectorSettings />));
    expect(button('Connector voorbereiden')).toBeUndefined();
    expect(host.textContent).toContain('Nieuwe koppelingen zijn uitgeschakeld');
    await act(async () => button('Intrekken').click());
    expect(api.post).toHaveBeenCalledWith(`${base}/${id}/revoke`, { confirmation: 'revoke_live_connector' });
    await act(async () => button('Code voor lokale ontkoppeling').click());
    expect(api.post).toHaveBeenCalledWith(`${base}/${id}/local-release-code`, { confirmation: 'release_live_connector' });
    expect(host.querySelector('[data-testid="pos-live-release"]').textContent).toContain(secret);
    await act(async () => button('Code verbergen').click());
    expect(host.textContent).not.toContain(secret);
  } finally { confirm.mockRestore(); }
});

test('does not trust stale or malformed status and does not retry failed actions', async () => {
  jest.useFakeTimers();
  let failList = false;
  api.get.mockImplementation(async url => {
    if (url.endsWith('/availability')) return { data: { enabled: true, has_connectors: true } };
    if (failList) throw new Error('Offline');
    return { data: [{ id, name: 'Kassa', status: 'active', online: true }] };
  });
  api.post.mockRejectedValue(new Error('Verbinding onderbroken'));
  const confirm = jest.spyOn(window, 'confirm').mockReturnValue(true);
  try {
    await act(async () => root.render(<PosLiveConnectorSettings />));
    expect(host.textContent).toContain('recent contact');
    expect(host.textContent).toContain('niets over de bereikbaarheid van de pinautomaat');
    await act(async () => button('Intrekken').click());
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('Controleer de status');
    expect(host.textContent).toContain('Contactstatus onbekend');
    expect(button('Intrekken').disabled).toBe(true);
    await act(async () => { jest.advanceTimersByTime(5000); });
    expect(button('Intrekken').disabled).toBe(true);
    expect(host.textContent).toContain('Controleer de status');
    failList = true;
    await act(async () => button('Status vernieuwen').click());
    expect(button('Intrekken').disabled).toBe(true);
    expect(api.post).toHaveBeenCalledTimes(1);
  } finally { confirm.mockRestore(); jest.useRealTimers(); }
});

test('rejects a response that is not for production', async () => {
  api.get.mockImplementation(async url => ({ data: url.endsWith('/availability')
    ? { enabled: true, has_connectors: true } : [{ id, name: 'Kassa', status: 'revoked', online: false }] }));
  api.post.mockResolvedValue({ data: { id, mode: 'simulation', release_token: secret, expires_at: expiresAt } });
  await act(async () => root.render(<PosLiveConnectorSettings />));
  await act(async () => button('Code voor lokale ontkoppeling').click());
  expect(host.querySelector('[data-testid="pos-live-release"]')).toBeNull();
  expect(host.querySelector('[role="alert"]').textContent).toContain('niet bevestigd');
});

test('shows a read-only operation snapshot for a revoked connector without claiming payment', async () => {
  const cursor = 'a'.repeat(64);
  api.get.mockImplementation(async url => {
    if (url.endsWith('/availability')) return { data: { enabled: false, has_connectors: true } };
    if (url === base) return { data: [{ id, name: 'Kassa', status: 'revoked', online: false }] };
    return { data: { truncated: true, next_cursor: cursor, operations: Array.from({ length: 50 }, (_, index) => ({
      obligation_kind: 'invoice', obligation_id: `invoice-${index}`, transaction_id: `tx-${index}`,
      amount_cents: 5000, currency: 'SRD', state: 'review',
    })) } };
  });
  await act(async () => root.render(<PosLiveConnectorSettings />));
  await act(async () => button('Bekijk POS-opdrachten').click());
  const snapshot = host.querySelector(`[data-testid="pos-live-operations-${id}"]`);
  expect(api.get).toHaveBeenCalledWith(`${base}/${id}/operations`, { timeout: 10000 });
  expect(snapshot.textContent).toContain('Handmatige controle nodig');
  expect(snapshot.textContent).toContain('geen betaalbewijs');
  expect(snapshot.textContent).toContain('er zijn meer opdrachten');
  expect(snapshot.textContent).toContain('SRD 50.00');
  expect(api.post).not.toHaveBeenCalled();
});

test('clears a previous snapshot if the next response is invalid', async () => {
  let valid = true;
  api.get.mockImplementation(async url => {
    if (url.endsWith('/availability')) return { data: { enabled: false, has_connectors: true } };
    if (url === base) return { data: [{ id, name: 'Kassa', status: 'revoked', online: false }] };
    return { data: valid ? { truncated: false, next_cursor: null, operations: [] } : { truncated: false, next_cursor: null, operations: [{
      obligation_kind: 'invoice', obligation_id: 'invoice-1', transaction_id: 'tx-1',
      amount_cents: 5000, currency: 'SRD', state: 'approved',
    }] } };
  });
  await act(async () => root.render(<PosLiveConnectorSettings />));
  await act(async () => button('Bekijk POS-opdrachten').click());
  expect(host.textContent).toContain('Dit bevestigt niet dat een betaling veilig is');
  valid = false;
  await act(async () => button('Bekijk POS-opdrachten').click());
  expect(host.querySelector(`[data-testid="pos-live-operations-${id}"]`)).toBeNull();
  expect(host.querySelector('[role="alert"]').textContent).toContain('Controleer handmatig');
});

test('loads subsequent pages only on request and does not present them as complete payment evidence', async () => {
  const cursor = 'a'.repeat(64);
  api.get.mockImplementation(async (url, options) => {
    if (url.endsWith('/availability')) return { data: { enabled: false, has_connectors: true } };
    if (url === base) return { data: [{ id, name: 'Kassa', status: 'revoked', online: false }] };
    if (options?.params?.after === cursor) {
      return { data: { truncated: false, next_cursor: null, operations: [{
        obligation_kind: 'invoice', obligation_id: 'last', transaction_id: 'last',
        amount_cents: 100, currency: 'EUR', state: 'dispatched',
      }] } };
    }
    return { data: { truncated: true, next_cursor: cursor, operations: Array.from({ length: 50 }, (_, index) => ({
      obligation_kind: 'invoice', obligation_id: `invoice-${index}`, transaction_id: `tx-${index}`,
      amount_cents: 5000, currency: 'SRD', state: 'review',
    })) } };
  });
  await act(async () => root.render(<PosLiveConnectorSettings />));
  await act(async () => button('Bekijk POS-opdrachten').click());
  expect(api.get).not.toHaveBeenCalledWith(`${base}/${id}/operations`, expect.objectContaining({ params: { after: cursor } }));
  await act(async () => button('Volgende opdrachten').click());
  expect(api.get).toHaveBeenCalledWith(`${base}/${id}/operations`, { timeout: 10000, params: { after: cursor } });
  const snapshot = host.querySelector(`[data-testid="pos-live-operations-${id}"]`);
  expect(snapshot.textContent).toContain('uitkomst onbekend');
  expect(snapshot.textContent).toContain('geen betaalbewijs');
  expect(snapshot.textContent).not.toContain('invoice-0');
  expect(button('Volgende opdrachten')).toBeUndefined();
  expect(api.post).not.toHaveBeenCalled();
});

test('shows the linked manual-review payment and rejects malformed references', async () => {
  let valid = true;
  api.get.mockImplementation(async url => {
    if (url.endsWith('/availability')) return { data: { enabled: false, has_connectors: true } };
    if (url === base) return { data: [{ id, name: 'Kassa', status: 'revoked', online: false }] };
    return { data: { truncated: false, next_cursor: null, operations: [{
      obligation_kind: 'invoice', obligation_id: 'invoice-1', transaction_id: 'tx-1',
      amount_cents: 5000, currency: 'SRD', state: 'review',
      terminal_report: 'unverified_terminal_success',
      manual_review_payment_id: valid ? 'payment-1' : 'invalid/reference',
    }] } };
  });
  await act(async () => root.render(<PosLiveConnectorSettings />));
  await act(async () => button('Bekijk POS-opdrachten').click());
  const snapshot = host.querySelector(`[data-testid="pos-live-operations-${id}"]`);
  expect(snapshot.textContent).toContain('Wachtende PIN-betaling voor handmatige controle: payment-1');
  valid = false;
  await act(async () => button('Bekijk POS-opdrachten').click());
  expect(host.querySelector(`[data-testid="pos-live-operations-${id}"]`)).toBeNull();
  expect(host.querySelector('[role="alert"]').textContent).toContain('Controleer handmatig');
});
