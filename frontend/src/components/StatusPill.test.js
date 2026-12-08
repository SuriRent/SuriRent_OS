import { act } from 'react';
import { createRoot } from 'react-dom/client';
import StatusPill from './StatusPill';

test('opens the live status panel above the footer button', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const originalFetch = global.fetch;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  global.fetch = jest.fn().mockResolvedValue({
    json: async () => ({ status: 'degraded', checked_at: '2026-01-01T12:00:00Z', components: [] }),
  });
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<StatusPill placement="top" />));
    const toggle = host.querySelector('[data-testid="status-pill-toggle"]');
    expect(toggle.title).toBe('Verminderde prestaties');
    await act(async () => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(host.querySelector('[data-testid="status-pill-panel"]').className).toContain('bottom-full');
  } finally {
    await act(async () => root.unmount());
    global.fetch = originalFetch;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
