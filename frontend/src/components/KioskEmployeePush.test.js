import { act } from 'react';
import { createRoot } from 'react-dom/client';
import KioskEmployeePush from './KioskEmployeePush';
import { api } from '../lib/api';
import { hostConfirm } from './EmbedConfirm';

jest.mock('./EmbedConfirm', () => ({ hostConfirm: jest.fn() }));

let host, root, post, get, sub, registered, previous;
let swDescriptor, pushDescriptor, notificationDescriptor;

const setEmployee = (id) => {
  localStorage.setItem('kiosk_emp_id', id);
  localStorage.setItem('kiosk_emp_name', id);
  localStorage.setItem('kiosk_emp_pin', '1234');
};
const button = (text) => [...host.querySelectorAll('button')].find((item) => item.textContent.includes(text));
const render = async (embedded = true) => {
  await act(async () => root.render(<KioskEmployeePush embedded={embedded} />));
};

beforeEach(() => {
  previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  swDescriptor = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
  pushDescriptor = Object.getOwnPropertyDescriptor(window, 'PushManager');
  notificationDescriptor = Object.getOwnPropertyDescriptor(window, 'Notification');
  setEmployee('employee-a');
  sub = { endpoint: 'endpoint-a', unsubscribe: jest.fn(), toJSON: () => ({ endpoint: 'endpoint-a', keys: {} }) };
  registered = false;
  const registration = { pushManager: { getSubscription: jest.fn().mockResolvedValue(sub) } };
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: {
    ready: Promise.resolve(registration), getRegistration: jest.fn().mockResolvedValue(registration),
  } });
  Object.defineProperty(window, 'PushManager', { configurable: true, value: function PushManager() {} });
  Object.defineProperty(window, 'Notification', { configurable: true, value: {
    permission: 'granted', requestPermission: jest.fn().mockResolvedValue('granted'),
  } });
  get = jest.spyOn(api, 'get').mockResolvedValue({ data: { public_key: 'YWJj' } });
  post = jest.spyOn(api, 'post').mockImplementation(async (url) => {
    if (url === '/kiosk/push/preferences') return { data: { categories: [] } };
    if (url === '/kiosk/push/status') return { data: { subscribed: registered } };
    if (url === '/kiosk/push/devices') return { data: registered
      ? [{ id: 'device-a', label: 'iPhone', current: true, created_at: '2025-01-01' }] : [] };
    if (url === '/kiosk/push/subscribe') registered = true;
    if (url === '/kiosk/push/unsubscribe' || url === '/kiosk/push/devices/remove') registered = false;
    if (url === '/kiosk/push/test-device') return { data: { sent: 1 } };
    return { data: {} };
  });
  hostConfirm.mockResolvedValue(true);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  get.mockRestore();
  post.mockRestore();
  localStorage.clear();
  sessionStorage.clear();
  if (swDescriptor) Object.defineProperty(navigator, 'serviceWorker', swDescriptor); else delete navigator.serviceWorker;
  if (pushDescriptor) Object.defineProperty(window, 'PushManager', pushDescriptor); else delete window.PushManager;
  if (notificationDescriptor) Object.defineProperty(window, 'Notification', notificationDescriptor); else delete window.Notification;
  globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
});

test('medewerker koppelt en ontkoppelt zonder het gedeelde browserabonnement te verwijderen', async () => {
  await render();
  await act(async () => button('Meldingen aanzetten').click());
  expect(post).toHaveBeenCalledWith('/kiosk/push/subscribe', expect.objectContaining({
    employee_id: 'employee-a', pin: '1234', endpoint: 'endpoint-a',
  }));
  await act(async () => button('Meldingen aan (').click());
  expect(post).toHaveBeenCalledWith('/kiosk/push/unsubscribe', {
    employee_id: 'employee-a', pin: '1234', endpoint: 'endpoint-a',
  });
  expect(sub.unsubscribe).not.toHaveBeenCalled();
});

test('controleert de status direct, ook als het venster nog niet open is', async () => {
  registered = true;
  await render(false);
  expect(post).toHaveBeenCalledWith('/kiosk/push/status', {
    employee_id: 'employee-a', pin: '1234', endpoint: 'endpoint-a',
  });
  await act(async () => host.querySelector('button').click());
  expect(host.textContent).toContain('Meldingen staan aan op dit apparaat');
});

test('toont eigen apparaten en test en verwijdert alleen het geselecteerde apparaat', async () => {
  registered = true;
  await render();
  expect(host.textContent).toContain('iPhone · Dit apparaat');
  await act(async () => button('Stuur testmelding').click());
  expect(post).toHaveBeenCalledWith('/kiosk/push/test-device', {
    employee_id: 'employee-a', pin: '1234', endpoint: 'endpoint-a',
  });
  expect(host.textContent).toContain('aangeboden aan de meldingsdienst');
  await act(async () => button('Verwijderen').click());
  expect(hostConfirm).toHaveBeenCalled();
  expect(post).toHaveBeenCalledWith('/kiosk/push/devices/remove', {
    employee_id: 'employee-a', pin: '1234', device_id: 'device-a',
  });
  expect(sub.unsubscribe).not.toHaveBeenCalled();
});

test('laat een controlefout niet als uitgeschakelde meldingen zien', async () => {
  post.mockImplementation(async (url) => {
    if (url === '/kiosk/push/status') throw new Error('Netwerkfout');
    return { data: url === '/kiosk/push/devices' ? [] : { categories: [] } };
  });
  await render();
  expect(host.textContent).toContain('De status kon niet worden gecontroleerd');
  expect(host.textContent).toContain('Netwerkfout');
  expect(button('Meldingen aanzetten')).toBeUndefined();
});

test('oude statusresultaten overschrijven een nieuwe medewerker niet', async () => {
  let resolveOld;
  post.mockImplementation((url, body) => {
    if (url === '/kiosk/push/status' && body.employee_id === 'employee-a') {
      return new Promise((resolve) => { resolveOld = resolve; });
    }
    if (url === '/kiosk/push/status') return Promise.resolve({ data: { subscribed: false } });
    return Promise.resolve({ data: url === '/kiosk/push/devices' ? [] : { categories: [] } });
  });
  await render();
  expect(host.textContent).toContain('Status van dit apparaat controleren');
  await act(async () => {
    setEmployee('employee-b');
    window.dispatchEvent(new CustomEvent('kiosk-employee-changed'));
  });
  await act(async () => resolveOld({ data: { subscribed: true } }));
  expect(host.textContent).toContain('Meldingen · employee-b');
  expect(host.textContent).toContain('Dit apparaat is niet gekoppeld');
  expect(host.textContent).not.toContain('Meldingen staan aan op dit apparaat');
});

test('bevestiging van oude medewerker verwijdert geen apparaat na wisselen', async () => {
  let resolveConfirm;
  hostConfirm.mockImplementation(() => new Promise((resolve) => { resolveConfirm = resolve; }));
  registered = true;
  await render();
  await act(async () => button('Verwijderen').click());
  await act(async () => {
    setEmployee('employee-b');
    window.dispatchEvent(new CustomEvent('kiosk-employee-changed'));
  });
  await act(async () => resolveConfirm(true));
  expect(post).not.toHaveBeenCalledWith('/kiosk/push/devices/remove', expect.anything());
});

test('zonder browserondersteuning blijft het apparatenoverzicht bereikbaar', async () => {
  delete window.PushManager;
  registered = true;
  await render();
  expect(host.textContent).toContain('Meldingen zijn niet beschikbaar op dit toestel');
  expect(host.textContent).toContain('iPhone');
  expect(button('Meldingen aanzetten')).toBeUndefined();
});

test('geblokkeerde toestemming en verlopen registratie krijgen een duidelijke melding', async () => {
  window.Notification.permission = 'denied';
  await render();
  expect(host.textContent).toContain('Meldingen zijn geblokkeerd');
  window.Notification.permission = 'granted';
  registered = true;
  await act(async () => window.dispatchEvent(new Event('focus')));
  post.mockImplementation(async (url) => {
    if (url === '/kiosk/push/test-device') throw { response: { status: 410, data: { detail: 'De registratie is verlopen.' } } };
    if (url === '/kiosk/push/status') return { data: { subscribed: false } };
    return { data: url === '/kiosk/push/devices' ? [] : { categories: [] } };
  });
  await act(async () => button('Stuur testmelding').click());
  expect(host.textContent).toContain('De registratie is verlopen');
  expect(host.textContent).toContain('Dit apparaat is niet gekoppeld');
});
