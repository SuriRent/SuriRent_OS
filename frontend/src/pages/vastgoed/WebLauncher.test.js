import { act } from 'react';
import { createRoot } from 'react-dom/client';
import WebLauncher from './WebLauncher';

let mockUser = { role: 'admin' };
let mockPath = '/launcher';

jest.mock('react-router-dom', () => ({
  useLocation: () => ({ pathname: mockPath }),
  useNavigate: () => jest.fn(),
}));

jest.mock('../../lib/auth', () => ({
  useAuth: () => ({ user: mockUser }),
}));

jest.mock('./admin/PosConnector', () => function PosConnectorMock() {
  return <div data-testid="pos-connector">PIN-terminalbeheer</div>;
});

async function renderLauncher(path = '/launcher') {
  mockPath = path;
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
  mockUser = { role: 'admin' };
});

test('opent boekhouding in de launcher met behoud van de bedrijfscontext', async () => {
  const { host, cleanup } = await renderLauncher('/bedrijf/launcher');
  try {
    expect(host.querySelectorAll('.web-launcher-tile')).toHaveLength(2);
    expect(host.querySelector('[data-testid="launcher-app-posbridge"]')).not.toBeNull();
    await act(async () => host.querySelector('[data-testid="launcher-app-boekhouding"]').click());
    expect(host.querySelector('iframe').getAttribute('src')).toBe('/bedrijf/admin');
    expect(host.querySelector('iframe').getAttribute('title')).toBe('Boekhouding');
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent.includes('Home')).click());
    expect(host.querySelector('[data-testid="launcher-app-boekhouding"]')).not.toBeNull();
  } finally {
    await cleanup();
  }
});

test('opent POS-webbeheer en vermeldt dat de lokale bridge nodig blijft', async () => {
  const { host, cleanup } = await renderLauncher();
  try {
    await act(async () => host.querySelector('[data-testid="launcher-app-posbridge"]').click());
    expect(host.querySelector('[data-testid="pos-connector"]')).not.toBeNull();
    expect(host.textContent).toContain('De lokale POS Bridge blijft nodig');
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent.includes('Home')).click());
    expect(host.querySelector('[data-testid="pos-connector"]')).toBeNull();
  } finally {
    await cleanup();
  }
});

test('biedt huurder en klantenscherm via instellingen aan', async () => {
  const { host, cleanup } = await renderLauncher();
  try {
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Instellingen').click());
    const dialog = host.querySelector('[role="dialog"]');
    expect(dialog.textContent).toContain('Huurder');
    expect(dialog.textContent).toContain('Klantenscherm');
    expect(dialog.textContent).toContain('alleen in de geïnstalleerde launcher');
    await act(async () => [...dialog.querySelectorAll('button')].find((button) => button.textContent === 'Klantenscherm').click());
    expect(host.querySelector('iframe').getAttribute('src')).toBe('/kiosk/klant');
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  } finally {
    await cleanup();
  }
});

test.each([{ role: 'boekhouder' }, { role: 'admin', staff: true }])(
  'blokkeert POS-webbeheer voor gebruikers zonder beheerrechten',
  async (user) => {
    mockUser = user;
    const { host, cleanup } = await renderLauncher();
    try {
      const button = host.querySelector('[data-testid="launcher-app-posbridge"]');
      expect(button.disabled).toBe(true);
      expect(button.textContent).toContain('Alleen voor beheerders');
      expect(host.querySelector('[data-testid="pos-connector"]')).toBeNull();
    } finally {
      await cleanup();
    }
  },
);
