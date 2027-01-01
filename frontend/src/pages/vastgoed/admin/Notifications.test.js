import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../../../lib/api';
import Notifications from './Notifications';

jest.mock('../../../lib/pwa', () => ({ useBadge: () => ({ clearBadge: () => {} }) }));
jest.mock('../../../lib/auto-refresh', () => ({ useAutoRefresh: () => {} }));
jest.mock('../../../components/EmbedConfirm', () => ({ useEmbedConfirm: () => [jest.fn(), null] }));
jest.mock('../../../components/AndroidAppMeldingen', () => ({ AndroidAppMeldingen: () => null }));
jest.mock('../../../components/ApprovalSignatureCard', () => ({ ApprovalSignatureCard: () => null }));
jest.mock('../../../components/KioskEmployeePush', () => () => null);

let host, root, get, post, registration, permission, previous, descriptors;

beforeEach(() => {
  jest.useFakeTimers();
  previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  descriptors = {
    serviceWorker: Object.getOwnPropertyDescriptor(navigator, 'serviceWorker'),
    pushManager: Object.getOwnPropertyDescriptor(window, 'PushManager'),
    notification: Object.getOwnPropertyDescriptor(window, 'Notification'),
  };
  registration = { pushManager: { getSubscription: jest.fn().mockResolvedValue(null), subscribe: jest.fn() } };
  permission = { permission: 'default', requestPermission: jest.fn().mockResolvedValue('granted') };
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: {
    ready: Promise.resolve(registration), getRegistration: jest.fn().mockResolvedValue(registration),
  } });
  Object.defineProperty(window, 'PushManager', { configurable: true, value: function PushManager() {} });
  Object.defineProperty(window, 'Notification', { configurable: true, value: permission });
  get = jest.spyOn(api, 'get').mockImplementation(async (url) => {
    if (url === '/push/vapid-public-key') return { data: { public_key: 'YWJj' } };
    if (url === '/push/devices') return { data: [] };
    return { data: {} };
  });
  post = jest.spyOn(api, 'post').mockResolvedValue({ data: {} });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  get.mockRestore();
  post.mockRestore();
  delete window.surirentDesktop;
  for (const [object, name, descriptor] of [
    [navigator, 'serviceWorker', descriptors.serviceWorker],
    [window, 'PushManager', descriptors.pushManager],
    [window, 'Notification', descriptors.notification],
  ]) {
    if (descriptor) Object.defineProperty(object, name, descriptor);
    else delete object[name];
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  jest.useRealTimers();
});

async function render() {
  await act(async () => root.render(<Notifications embedded />));
}

test('meldings- en betaalherinneringsschakelaars blijven werken', async () => {
  const existingGet = get.getMockImplementation();
  get.mockImplementation((url) => {
    if (url === '/push/preferences') return Promise.resolve({ data: { categories: [{ id: 'payment', label: 'Betalingen', enabled: false }] } });
    if (url === '/push/bill-reminders') return Promise.resolve({ data: { bills: [{ id: 'water', provider: 'Water', label: 'Rekening', enabled: false }] } });
    return existingGet(url);
  });
  const put = jest.spyOn(api, 'put').mockResolvedValue({ data: { bills: [] } });
  try {
    await render();
    expect(host.querySelector('[data-testid="notification-history"]')).toBeNull();
    const preference = host.querySelector('[data-testid="push-pref-payment"]');
    expect(preference.getAttribute('aria-checked')).toBe('false');
    await act(async () => preference.click());
    expect(put).toHaveBeenCalledWith('/push/preferences', { prefs: { payment: true } });
    expect(preference.getAttribute('aria-checked')).toBe('true');

    const bill = host.querySelector('[data-testid="bill-enabled-water"]');
    await act(async () => bill.click());
    expect(bill.getAttribute('aria-checked')).toBe('true');
    await act(async () => host.querySelector('[data-testid="bill-save"]').click());
    expect(put).toHaveBeenCalledWith('/push/bill-reminders', { bills: [expect.objectContaining({ id: 'water', enabled: true })] });
  } finally {
    put.mockRestore();
  }
});

test('kiosk toont één kaart en behoudt directe voorkeuren en aparte herinneringsopslag', async () => {
  const existingGet = get.getMockImplementation();
  get.mockImplementation((url) => {
    if (url === '/push/preferences') return Promise.resolve({ data: { categories: [{ id: 'payment', label: 'Betalingen', enabled: false }] } });
    if (url === '/push/bill-reminders') return Promise.resolve({ data: { bills: [{ id: 'water', provider: 'Water', label: 'Rekening', enabled: false }] } });
    return existingGet(url);
  });
  const put = jest.spyOn(api, 'put').mockResolvedValue({ data: { bills: [] } });
  try {
    await act(async () => root.render(<Notifications embedded kiosk />));
    const card = host.querySelector('[data-testid="notifications-kiosk-card"]');
    expect(card).not.toBeNull();
    expect(card.textContent).toContain('direct toegepast');
    await act(async () => card.querySelector('[data-testid="push-pref-payment"]').click());
    expect(put).toHaveBeenCalledWith('/push/preferences', { prefs: { payment: true } });
    await act(async () => card.querySelector('[data-testid="bill-enabled-water"]').click());
    expect(put).toHaveBeenCalledTimes(1);
    await act(async () => card.querySelector('[data-testid="bill-save"]').click());
    expect(put).toHaveBeenCalledWith('/push/bill-reminders', { bills: [expect.objectContaining({ id: 'water', enabled: true })] });
    await act(async () => card.querySelector('[data-testid="push-enable"]').click());
    expect(permission.requestPermission).toHaveBeenCalledTimes(1);
  } finally {
    put.mockRestore();
  }
});

test('vraagt toestemming direct bij de klik en registreert daarna het apparaat', async () => {
  let answer;
  permission.requestPermission.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
  registration.pushManager.subscribe.mockResolvedValue({
    toJSON: () => ({ endpoint: 'test-endpoint', keys: { p256dh: 'key', auth: 'auth' } }),
  });
  await render();
  await act(async () => host.querySelector('[data-testid="push-enable"]').click());
  expect(permission.requestPermission).toHaveBeenCalledTimes(1);
  expect(navigator.serviceWorker.getRegistration).not.toHaveBeenCalled();
  expect(host.querySelector('[role="status"]').textContent).toContain('Kies Toestaan');
  await act(async () => answer('granted'));
  expect(post).toHaveBeenCalledWith('/push/subscribe', expect.objectContaining({ endpoint: 'test-endpoint' }), { timeout: 20000 });
  expect(host.textContent).toContain('Push notificaties ingeschakeld op dit apparaat');
});

test('stopt bij uitblijvende toestemming en negeert een laat antwoord', async () => {
  let answer;
  permission.requestPermission.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
  await render();
  await act(async () => host.querySelector('[data-testid="push-enable"]').click());
  await act(async () => jest.advanceTimersByTime(60000));
  expect(host.querySelector('[data-testid="notify-error"]').textContent).toContain('Geen antwoord');
  expect(host.querySelector('[data-testid="push-enable"]').disabled).toBe(false);
  await act(async () => answer('granted'));
  expect(navigator.serviceWorker.getRegistration).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
});

test('toont een fout als de meldingsservice niet actief wordt', async () => {
  Object.defineProperty(navigator.serviceWorker, 'ready', { value: new Promise(() => {}) });
  await render();
  await act(async () => host.querySelector('[data-testid="push-enable"]').click());
  await act(async () => jest.advanceTimersByTime(20000));
  expect(host.querySelector('[data-testid="notify-error"]').textContent).toContain('meldingsservice start niet');
  expect(host.querySelector('[data-testid="push-enable"]').disabled).toBe(false);
  expect(post).not.toHaveBeenCalled();
});

test('gebruikt bestaande toestemming zonder opnieuw om toestemming te vragen', async () => {
  permission.permission = 'granted';
  registration.pushManager.subscribe.mockResolvedValue({
    toJSON: () => ({ endpoint: 'test-endpoint', keys: {} }),
  });
  await render();
  await act(async () => host.querySelector('[data-testid="push-enable"]').click());
  expect(permission.requestPermission).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledWith('/push/subscribe', expect.objectContaining({ endpoint: 'test-endpoint' }), { timeout: 20000 });
});

test('laat een geweigerde toestemming zien zonder een abonnement te maken', async () => {
  permission.permission = 'denied';
  await render();
  await act(async () => host.querySelector('[data-testid="push-enable"]').click());
  expect(host.querySelector('[data-testid="notify-error"]').textContent).toContain('Toestemming geweigerd');
  expect(navigator.serviceWorker.getRegistration).not.toHaveBeenCalled();
});

test('activeert en test Windows-meldingen via de desktopbridge', async () => {
  let enabled = false;
  const push = {
    status: jest.fn(async () => ({ enabled })),
    enable: jest.fn(async () => { enabled = true; }),
    disable: jest.fn(async () => { enabled = false; }),
    test: jest.fn(async () => ({ sent: 1 })),
  };
  window.surirentDesktop = { push };
  await render();
  expect(host.querySelector('[data-testid="push-enable"]').disabled).toBe(false);
  await act(async () => host.querySelector('[data-testid="push-enable"]').click());
  expect(push.enable).toHaveBeenCalledTimes(1);
  expect(registration.pushManager.subscribe).not.toHaveBeenCalled();
  await act(async () => host.querySelector('[data-testid="push-test"]').click());
  expect(push.test).toHaveBeenCalledTimes(1);
  await act(async () => host.querySelector('[data-testid="push-disable"]').click());
  expect(push.disable).toHaveBeenCalledTimes(1);
});
