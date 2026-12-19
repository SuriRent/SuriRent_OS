import { getKioskLiveState, startKioskLive, stopKioskLive, subscribeKioskLive } from './kiosk-live';

jest.mock('./ktp-printer', () => ({ apkKioskId: () => 'kiosk', deviceInfo: () => ({}) }));
jest.mock('./admin-events', () => ({ applyLiveChanges: jest.fn() }));
jest.mock('./kiosk-cache', () => ({ invalidateKioskSelect: jest.fn() }));

test('notifies subscribers when a connected kiosk is stopped', () => {
  const originalWebSocket = global.WebSocket;
  const originalToken = localStorage.getItem('kiosk_token');
  let socket;
  global.WebSocket = class {
    static OPEN = 1;
    constructor() { socket = this; this.readyState = 1; }
    send() {}
    close() {}
  };
  const listener = jest.fn();
  const unsubscribe = subscribeKioskLive(listener);
  try {
    localStorage.setItem('kiosk_token', 'test-token');
    startKioskLive('employee');
    socket.onopen();
    expect(getKioskLiveState().connected).toBe(true);
    listener.mockClear();
    stopKioskLive();
    expect(getKioskLiveState().connected).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);
  } finally {
    unsubscribe();
    stopKioskLive();
    global.WebSocket = originalWebSocket;
    if (originalToken === null) localStorage.removeItem('kiosk_token');
    else localStorage.setItem('kiosk_token', originalToken);
  }
});
