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
  jest.clearAllMocks();
  api.get.mockResolvedValue({ data: { whatsapp: '' } });
});

test('trial CTA opens registration regardless of WhatsApp availability and replaces the old request text', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousResizeObserver = globalThis.ResizeObserver;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  const host = document.createElement('div');
  const root = createRoot(host);
  const onRegister = jest.fn();
  try {
    await act(async () => root.render(
      <EditableProvider initialContent={{ marketing: { trial_request: {
        button: 'Proefaccount aanvragen',
        description: 'Vraag uw proefaccount aan via WhatsApp. Wij maken het account voor u aan.',
      } } }}>
        <LandingHero onRegister={onRegister} />
      </EditableProvider>
    ));
    const button = host.querySelector('[data-testid="hero-trial-start"]');
    expect(button.textContent).toBe('Probeer 14 dagen gratis');
    expect(host.querySelector('[data-testid="hero-title"]').textContent).toContain('Slimme software vooruw verhuurbeheer.');
    expect(host.textContent).not.toContain('SuriRent is software en biedt zelf geen woningen of percelen te huur of te koop aan.');
    expect(host.querySelector('[data-testid="hero-cta-action"]').textContent).toContain('softwaredemo');
    expect(host.textContent).toContain('zonder betaling vooraf');
    expect(host.textContent).not.toContain('Wij maken het account voor u aan');
    await act(async () => button.click());
    expect(onRegister).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-testid="marketing-help-contact"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    globalThis.ResizeObserver = previousResizeObserver;
  }
});

test.each([
  ['Windows', { platform: 'desktop', isWindows: true }, 'hero-windows-download', '/api/public/exe/download', 'Download de Windows-app'],
  ['Android', { platform: 'android', isWindows: false }, 'hero-android-download', '/api/public/apk/download', 'Download de Android-app'],
])('the homepage offers the right download for %s', async (_device, pwaInstall, id, href, label) => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousResizeObserver = globalThis.ResizeObserver;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<LandingHero pwaInstall={pwaInstall}
      apk={{ version: '1.0', size: 2 * 1048576 }} exe={{ version: '2.0', size: 100 * 1048576 }} />));
    const link = host.querySelector(`[data-testid="${id}"]`);
    expect(link.getAttribute('href')).toBe(href);
    expect(link.hasAttribute('download')).toBe(true);
    expect(link.textContent).toContain(label);
    expect(link.textContent).toContain(_device === 'Windows' ? 'v2.0' : 'v1.0');
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    globalThis.ResizeObserver = previousResizeObserver;
  }
});

test('iPhone opens installation instructions without offering an APK or EXE', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousResizeObserver = globalThis.ResizeObserver;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  const host = document.createElement('div');
  const root = createRoot(host);
  const setShowIosModal = jest.fn();
  try {
    await act(async () => root.render(<LandingHero pwaInstall={{ platform: 'ios', setShowIosModal }}
      apk={{ version: '1.0', size: 1048576 }} exe={{ version: '2.0', size: 1048576 }} />));
    const button = host.querySelector('[data-testid="hero-ios-install"]');
    expect(button.textContent).toContain('iPhone');
    expect(host.querySelector('[data-testid="hero-android-download"]')).toBeNull();
    expect(host.querySelector('[data-testid="hero-windows-download"]')).toBeNull();
    await act(async () => button.click());
    expect(setShowIosModal).toHaveBeenCalledWith(true);
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    globalThis.ResizeObserver = previousResizeObserver;
  }
});

test.each([
  [{ platform: 'desktop', isWindows: true }, 'hero-windows-unavailable', 'Windows-download'],
  [{ platform: 'android' }, 'hero-android-unavailable', 'Android-download'],
])('unavailable releases are clearly reported rather than offering the wrong download', async (pwaInstall, id, text) => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousResizeObserver = globalThis.ResizeObserver;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<LandingHero pwaInstall={pwaInstall} />));
    const link = host.querySelector(`[data-testid="${id}"]`);
    expect(link.textContent).toContain(`${text} momenteel niet beschikbaar`);
    expect(link.getAttribute('href')).toBe('/app/download#download-beheer');
    expect(link.hasAttribute('download')).toBe(false);
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    globalThis.ResizeObserver = previousResizeObserver;
  }
});

test('non-Windows desktop offers the webapp instead of an incompatible EXE', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousResizeObserver = globalThis.ResizeObserver;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  const host = document.createElement('div');
  const root = createRoot(host);
  const install = jest.fn();
  try {
    await act(async () => root.render(<LandingHero pwaInstall={{ platform: 'desktop', isWindows: false, install }}
      exe={{ version: '2.0', size: 1048576 }} />));
    expect(host.querySelector('[data-testid="hero-windows-download"]')).toBeNull();
    await act(async () => host.querySelector('[data-testid="hero-webapp-install"]').click());
    expect(install).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    globalThis.ResizeObserver = previousResizeObserver;
  }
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

test('header login is available without opening the mobile menu and uses the existing login action', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  const onLogin = jest.fn();
  try {
    await act(async () => root.render(<LandingHeader onLogin={onLogin} />));
    const login = host.querySelector('[data-testid="topheader-login"]');
    expect(login.textContent).toBe('Inloggen');
    expect(login.classList.contains('hidden')).toBe(false);
    expect(host.querySelector('[data-testid="topheader-mobile-drawer"]')).toBeNull();
    await act(async () => login.click());
    expect(onLogin).toHaveBeenCalledTimes(1);
    await act(async () => host.querySelector('[data-testid="topheader-mobile-menu"]').click());
    await act(async () => login.click());
    expect(onLogin).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[data-testid="topheader-mobile-drawer"]')).toBeNull();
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
