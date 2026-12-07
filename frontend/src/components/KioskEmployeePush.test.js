import { act } from 'react';
import { createRoot } from 'react-dom/client';
import KioskEmployeePush from './KioskEmployeePush';
import { api } from '../lib/api';

test('medewerker beheert alleen eigen meldingen op dit toestel', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const sw = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
  const push = Object.getOwnPropertyDescriptor(window, 'PushManager');
  const notification = Object.getOwnPropertyDescriptor(window, 'Notification');
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.setItem('kiosk_emp_id', 'employee-a');
  localStorage.setItem('kiosk_emp_name', 'Medewerker');
  localStorage.setItem('kiosk_emp_pin', '1234');
  const sub = { endpoint: 'endpoint', unsubscribe: jest.fn(), toJSON: () => ({ endpoint: 'endpoint', keys: {} }) };
  const registration = { pushManager: { getSubscription: jest.fn().mockResolvedValue(sub) } };
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: {
    ready: Promise.resolve(registration), getRegistration: jest.fn().mockResolvedValue(registration),
  } });
  Object.defineProperty(window, 'PushManager', { configurable: true, value: function PushManager() {} });
  Object.defineProperty(window, 'Notification', { configurable: true, value: {
    permission: 'granted', requestPermission: jest.fn().mockResolvedValue('granted'),
  } });
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { public_key: 'YWJj' } });
  const post = jest.spyOn(api, 'post').mockImplementation(async (url) => {
    if (url === '/kiosk/push/preferences') return { data: { categories: [] } };
    if (url === '/kiosk/push/status') return { data: { subscribed: false } };
    return { data: {} };
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<KioskEmployeePush embedded />));
    expect(host.textContent).toContain('Meldingen aanzetten');
    await act(async () => host.querySelector('button').click());
    expect(post).toHaveBeenCalledWith('/kiosk/push/subscribe', expect.objectContaining({
      employee_id: 'employee-a', pin: '1234', endpoint: 'endpoint',
    }));
    await act(async () => host.querySelector('button').click());
    expect(post).toHaveBeenCalledWith('/kiosk/push/unsubscribe', {
      employee_id: 'employee-a', pin: '1234', endpoint: 'endpoint',
    });
    expect(sub.unsubscribe).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    post.mockRestore();
    localStorage.clear();
    if (sw) Object.defineProperty(navigator, 'serviceWorker', sw); else delete navigator.serviceWorker;
    if (push) Object.defineProperty(window, 'PushManager', push); else delete window.PushManager;
    if (notification) Object.defineProperty(window, 'Notification', notification); else delete window.Notification;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
