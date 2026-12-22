import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { OfflineOverlay } from './OfflineOverlay';

describe('OfflineOverlay', () => {
  let host;
  let root;
  let originalFetch;
  let previousActEnvironment;

  beforeEach(async () => {
    jest.useFakeTimers();
    previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    originalFetch = global.fetch;
    global.fetch = jest.fn();
    host = document.createElement('div');
    root = createRoot(host);
    await act(async () => root.render(<OfflineOverlay />));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    global.fetch = originalFetch;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
    jest.useRealTimers();
  });

  test('a transient failure shows a non-blocking warning and recovers after a retry', async () => {
    global.fetch.mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce({ ok: true });

    await act(async () => window.dispatchEvent(new Event('surirent:network-error')));
    expect(host.querySelector('[data-testid="connection-checking"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="offline-overlay"]')).toBeNull();
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch.mock.calls[0][0]).toContain('/api/health?nocache=');

    await act(async () => {
      window.dispatchEvent(new Event('offline'));
      jest.advanceTimersByTime(2000);
    });
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[data-testid="connection-checking"]')).toBeNull();
    expect(host.querySelector('[data-testid="offline-overlay"]')).toBeNull();
  });

  test('repeated failures show the offline screen and a successful poll restores the app', async () => {
    global.fetch.mockResolvedValueOnce({ ok: false }).mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce({ ok: true });
    const refresh = jest.fn();
    window.addEventListener('surirent:refresh', refresh);
    try {
      await act(async () => window.dispatchEvent(new Event('offline')));
      expect(host.querySelector('[data-testid="offline-overlay"]')).toBeNull();
      await act(async () => jest.advanceTimersByTime(2000));
      expect(host.querySelector('[data-testid="offline-overlay"]')).not.toBeNull();
      await act(async () => jest.advanceTimersByTime(5000));
      expect(host.querySelector('[data-testid="offline-overlay"]')).toBeNull();
      expect(host.querySelector('[data-testid="online-toast"]')).not.toBeNull();
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('surirent:refresh', refresh);
    }
  });

  test('a browser offline event does not block the app if the server responds', async () => {
    global.fetch.mockResolvedValueOnce({ ok: true });
    await act(async () => window.dispatchEvent(new Event('offline')));
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-testid="offline-overlay"]')).toBeNull();
    expect(host.querySelector('[data-testid="connection-checking"]')).toBeNull();
  });

  test('a timed-out check is retried and does not immediately block the app', async () => {
    global.fetch.mockImplementationOnce((url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('timeout')));
    })).mockResolvedValueOnce({ ok: true });
    await act(async () => window.dispatchEvent(new Event('surirent:network-error')));
    await act(async () => jest.advanceTimersByTime(5000));
    expect(host.querySelector('[data-testid="offline-overlay"]')).toBeNull();
    expect(host.querySelector('[data-testid="connection-checking"]')).not.toBeNull();
    await act(async () => jest.advanceTimersByTime(2000));
    expect(host.querySelector('[data-testid="connection-checking"]')).toBeNull();
    expect(host.querySelector('[data-testid="offline-overlay"]')).toBeNull();
  });

  test('does not retry after the component is removed', async () => {
    global.fetch.mockRejectedValue(new Error('network'));
    await act(async () => window.dispatchEvent(new Event('surirent:network-error')));
    await act(async () => root.unmount());
    await act(async () => jest.advanceTimersByTime(2000));
    expect(global.fetch).toHaveBeenCalledTimes(1);
    root = createRoot(host);
  });
});
