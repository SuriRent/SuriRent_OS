import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../lib/api';
import DemoResetTimer from './DemoResetTimer';

jest.mock('../lib/api', () => ({
  api: { get: jest.fn() },
}));

async function withTimer(check) {
  jest.useFakeTimers();
  api.get.mockReset();
  api.get.mockResolvedValue({ data: { seconds_left: 2 } });
  const host = document.createElement('div');
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const location = Object.getOwnPropertyDescriptor(window, 'location');
  const reload = jest.fn();
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { reload },
  });
  try {
    await act(async () => root.render(<DemoResetTimer />));
    await check(host, reload);
  } finally {
    await act(async () => root.unmount());
    Object.defineProperty(window, 'location', location);
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    localStorage.removeItem('is_demo_session');
    jest.useRealTimers();
  }
}

test('hides the countdown while preserving automatic reload after a demo reset', async () => {
  localStorage.setItem('is_demo_session', '1');
  await withTimer(async (host, reload) => {
    await act(async () => jest.advanceTimersByTime(2000));
    expect(host.childNodes).toHaveLength(0);
    expect(reload).not.toHaveBeenCalled();

    await act(async () => jest.advanceTimersByTime(3999));
    expect(reload).not.toHaveBeenCalled();
    await act(async () => jest.advanceTimersByTime(1));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(host.childNodes).toHaveLength(0);
  });
});

test('starts monitoring only when a demo session becomes active', async () => {
  localStorage.removeItem('is_demo_session');
  await withTimer(async (host, reload) => {
    await act(async () => jest.advanceTimersByTime(6000));
    expect(api.get).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();

    localStorage.setItem('is_demo_session', '1');
    await act(async () => jest.advanceTimersByTime(3000));
    expect(api.get).toHaveBeenCalledWith('/public/demo-reset-info');
    expect(host.childNodes).toHaveLength(0);
  });
});
