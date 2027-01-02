import { act } from 'react';
import { createRoot } from 'react-dom/client';
import WebLauncher from './WebLauncher';

const mockNavigate = jest.fn();
let mockUser = { role: 'admin', active_company: { name: 'SuriRent' } };

jest.mock('../../lib/auth', () => ({
  useAuth: () => ({ user: mockUser }),
}));

jest.mock('../../lib/branded-nav', () => ({
  useBrandedNavigate: () => mockNavigate,
}));

async function renderLauncher() {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  await act(async () => root.render(<WebLauncher />));
  return {
    host,
    cleanup: async () => {
      await act(async () => root.unmount());
      host.remove();
      globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockUser = { role: 'admin', active_company: { name: 'SuriRent' } };
});

test('shows app destinations and opens the selected web module', async () => {
  const { host, cleanup } = await renderLauncher();
  try {
    expect(host.textContent).toContain('SuriRent');
    expect(host.querySelector('[data-testid="launcher-app-beheer"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="launcher-app-kasgeld"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="launcher-app-kiosk"]')).not.toBeNull();

    await act(async () => host.querySelector('[data-testid="launcher-app-kiosk"]').click());
    expect(mockNavigate).toHaveBeenCalledWith('/kiosk');
  } finally {
    await cleanup();
  }
});

test('does not show management-only destinations to other roles', async () => {
  mockUser = { role: 'staff' };
  const { host, cleanup } = await renderLauncher();
  try {
    expect(host.querySelector('[data-testid="launcher-app-beheer"]')).toBeNull();
    expect(host.querySelector('[data-testid="launcher-app-kasgeld"]')).toBeNull();
    expect(host.querySelector('[data-testid="launcher-app-kiosk"]')).not.toBeNull();
  } finally {
    await cleanup();
  }
});
