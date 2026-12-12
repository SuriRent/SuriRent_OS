import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { EditableProvider } from '../../../lib/landing-editable';
import { RegistrationSidePanel } from '../../../components/DesktopRegisterWizard';
import { LandingHeader, LandingHero } from './LandingTop';
import { api } from '../../../lib/api';

jest.mock('../../../lib/api', () => ({ api: { get: jest.fn() } }));

jest.mock('react-router-dom', () => ({
  useLocation: () => ({ pathname: '/', search: '', hash: '' }),
  useNavigate: () => jest.fn(),
}));

beforeEach(() => {
  api.get.mockResolvedValue({ data: { whatsapp: '' } });
});

test.each([
  [{}, '/kiosk-icons/kioskapp-512.png'],
  [{ v2: { brand: { logo_url: '/custom-logo.png' } } }, '/custom-logo.png'],
])('shows the default or configured marketing logo', async (content, expected) => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(
      <EditableProvider initialContent={content}>
        <LandingHeader />
      </EditableProvider>
    ));
    expect(host.querySelector('[data-testid="topheader-logo"] img').getAttribute('src')).toBe(expected);
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each([
  [{}],
  [{ v3: { hero: { background: '/custom-hero.jpg' } } }],
])('uses the homepage background in registration', async (content) => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousResizeObserver = globalThis.ResizeObserver;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(
      <EditableProvider initialContent={content}>
        <LandingHero />
        <RegistrationSidePanel />
      </EditableProvider>
    ));
    const heroBackground = host.querySelector('[data-testid="hero-canvas"] > img').getAttribute('src');
    expect(host.querySelector('[data-testid="register-side"] > img').getAttribute('src')).toBe(heroBackground);
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    globalThis.ResizeObserver = previousResizeObserver;
  }
});

test('keeps desktop navigation in the top row and mobile navigation in the menu', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<LandingHeader />));
    const logo = host.querySelector('[data-testid="topheader-logo"]');
    const nav = host.querySelector('nav[aria-label="Hoofdnavigatie"]');
    expect(nav.parentElement).toBe(logo.parentElement);
    expect([...nav.querySelectorAll('a')].map((link) => link.textContent)).toEqual([
      'Home', 'Functies', 'Kiosk', 'Prijzen', 'Over ons', 'Handleiding', 'FAQ', 'Contact', 'Download',
    ]);
    expect(nav.querySelector('[data-testid="secnav-home"]').getAttribute('aria-current')).toBe('location');
    expect(host.querySelector('[data-testid="status-pill"]')).toBeNull();
    const menuButton = host.querySelector('[data-testid="topheader-mobile-menu"]');
    expect(menuButton.getAttribute('aria-expanded')).toBe('false');
    await act(async () => menuButton.click());
    expect(menuButton.getAttribute('aria-expanded')).toBe('true');
    expect([...host.querySelector('[data-testid="topheader-mobile-drawer"]').querySelectorAll('a')].map((link) => link.textContent)).toEqual([
      'Home', 'Functies', 'Kiosk', 'Prijzen', 'Over ons', 'Handleiding', 'FAQ', 'Contact', 'Download',
    ]);
    expect(host.querySelector('[data-testid="mobile-nav-home"]').getAttribute('aria-current')).toBe('location');
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('preserves existing editable navigation fields when reordering', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  const items = Array.from({ length: 8 }, (_, index) => ({ label: `Label ${index}`, href: `/pagina-${index}` }));
  try {
    await act(async () => root.render(
      <EditableProvider initialContent={{ v3: { nav: { items } } }}>
        <LandingHeader />
      </EditableProvider>
    ));
    const about = host.querySelector('[data-testid="secnav-over-ons"]');
    const faq = host.querySelector('[data-testid="secnav-faq"]');
    expect([about.textContent, about.getAttribute('href')]).toEqual(['Label 7', '/pagina-7']);
    expect([faq.textContent, faq.getAttribute('href')]).toEqual(['Label 4', '/pagina-4']);
    expect(host.querySelector('[data-testid="secnav-download"]').getAttribute('href')).toBe('/app/download');
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
