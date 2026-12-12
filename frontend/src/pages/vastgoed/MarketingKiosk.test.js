import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { EditableProvider } from '../../lib/landing-editable';
import { KioskSection } from './MarketingLandingV2';

jest.mock('react-router-dom', () => ({
  useLocation: () => ({ pathname: '/', search: '', hash: '' }),
  useNavigate: () => jest.fn(),
}));

test('shows editable management kiosk screenshots instead of saved self-service content', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(
      <EditableProvider initialContent={{
        v2: { kiosk: { title_line1: 'Oude selfservice', steps: [{ img: '/oude-kiosk.png' }] } },
        marketing: { admin_kiosk: { screens: [{ img: '/eigen-kiosk.png' }] } },
      }}>
        <KioskSection />
      </EditableProvider>
    ));
    const section = host.querySelector('#kiosk');
    expect(section.textContent).toContain('Beheerderskiosk');
    expect(section.textContent).toContain('fictieve voorbeeldgegevens');
    expect(section.textContent).not.toContain('Oude selfservice');
    expect([...section.querySelectorAll('img')].map((image) => image.getAttribute('src'))).toEqual([
      '/eigen-kiosk.png',
      '/marketing/beheer-kiosk-financieel.png',
      '/marketing/beheer-kiosk-facturen.png',
      '/marketing/beheer-kiosk-geschiedenis.png',
      '/marketing/beheer-kiosk-betaalmethoden.png',
      '/marketing/beheer-kiosk-regeling.png',
      '/marketing/beheer-kiosk-onderhoud.png',
      '/marketing/beheer-kiosk-verhuizing.png',
    ]);
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('slides on desktop and can be paused and navigated', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousWidth = window.innerWidth;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
  jest.useFakeTimers();
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<KioskSection />));
    const counter = () => host.querySelector('[data-testid="kiosk-carousel-position"]').textContent;
    expect(counter()).toBe('1–3 / 7');
    await act(async () => { jest.advanceTimersByTime(5000); });
    expect(counter()).toBe('2–4 / 7');
    await act(async () => host.querySelector('[aria-label="Automatisch schuiven pauzeren"]').click());
    await act(async () => { jest.advanceTimersByTime(10000); });
    expect(counter()).toBe('2–4 / 7');
    await act(async () => host.querySelector('[aria-label="Volgend scherm"]').click());
    expect(counter()).toBe('3–5 / 7');
    await act(async () => host.querySelector('[aria-label="Vorig scherm"]').click());
    expect(counter()).toBe('2–4 / 7');
  } finally {
    await act(async () => root.unmount());
    jest.useRealTimers();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: previousWidth });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('shows every screen vertically without carousel controls on mobile', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousWidth = window.innerWidth;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
  jest.useFakeTimers();
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<KioskSection />));
    await act(async () => { jest.advanceTimersByTime(10000); });
    expect(host.querySelector('[data-testid="kiosk-carousel-position"]')).toBeNull();
    expect(host.querySelector('[aria-label="Volgend scherm"]')).toBeNull();
    const screens = [...host.querySelectorAll('[data-testid^="kiosk-screen-"]')];
    expect(screens).toHaveLength(7);
    expect(screens.every((screen) => !screen.hasAttribute('aria-hidden'))).toBe(true);
    expect(screens[0].parentElement.className).toContain('grid');
    expect(screens[0].parentElement.style.transform).toBe('');
  } finally {
    await act(async () => root.unmount());
    jest.useRealTimers();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: previousWidth });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('respects reduced motion on desktop', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousWidth = window.innerWidth;
  const previousMatchMedia = window.matchMedia;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
  window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  jest.useFakeTimers();
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<KioskSection />));
    await act(async () => { jest.advanceTimersByTime(10000); });
    expect(host.querySelector('[data-testid="kiosk-carousel-position"]').textContent).toBe('1–3 / 7');
    expect(host.querySelector('[aria-label="Automatisch schuiven pauzeren"]').disabled).toBe(true);
  } finally {
    await act(async () => root.unmount());
    jest.useRealTimers();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: previousWidth });
    window.matchMedia = previousMatchMedia;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
