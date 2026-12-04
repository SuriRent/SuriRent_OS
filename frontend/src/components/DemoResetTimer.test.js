import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../lib/api';
import DemoResetTimer from './DemoResetTimer';

jest.mock('../lib/api', () => ({
  api: { get: jest.fn() },
}));

test.each([
  [86400, '23:59:59'],
  [41405, '11:30:04'],
  [3599, '00:59:58'],
])('formats %i remaining seconds as %s', async (seconds, expected) => {
  jest.useFakeTimers();
  localStorage.setItem('is_demo_session', '1');
  api.get.mockResolvedValue({ data: { seconds_left: seconds, interval_minutes: 1440 } });
  const host = document.createElement('div');
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<DemoResetTimer />));
    await act(async () => jest.advanceTimersByTime(1000));
    expect(host.textContent).toBe(`Demo reset over ${expected}`);
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    localStorage.removeItem('is_demo_session');
    jest.useRealTimers();
  }
});
