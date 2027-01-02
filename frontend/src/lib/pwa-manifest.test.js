import { act } from 'react';
import { createRoot } from 'react-dom/client';
import fs from 'fs';
import path from 'path';
import { usePwaManifest } from './pwa-manifest';

let mockLocation = { pathname: '/kiosk', search: '' };
jest.mock('react-router-dom', () => ({ useLocation: () => mockLocation }));

function Harness() {
  usePwaManifest();
  return null;
}

test('uses the kiosk icon for iOS and restores the beheer icon when switching roles', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const icon = document.createElement('link');
  icon.rel = 'apple-touch-icon';
  icon.href = '/kiosk-icons/kiosk-192.png';
  document.head.appendChild(icon);
  const manifest = document.createElement('link');
  manifest.rel = 'manifest';
  document.head.appendChild(manifest);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    mockLocation = { pathname: '/kiosk', search: '' };
    await act(async () => root.render(<Harness />));
    expect(icon.getAttribute('href')).toBe('/kiosk-icons/kioskapp-192.png');

    mockLocation = { pathname: '/admin', search: '' };
    await act(async () => root.render(<Harness />));
    expect(icon.getAttribute('href')).toBe('/kiosk-icons/beheer-192.png');
  } finally {
    await act(async () => root.unmount());
    icon.remove();
    manifest.remove();
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each(['/app/download', '/launcher/kasgeld'])('does not treat %s as a company slug', async (pathname) => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const manifest = document.createElement('link');
  manifest.rel = 'manifest';
  document.head.appendChild(manifest);
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    mockLocation = { pathname, search: '' };
    await act(async () => root.render(<Harness />));
    expect(manifest.getAttribute('href')).not.toContain('slug=');
  } finally {
    await act(async () => root.unmount());
    manifest.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

const iconCases = [
  ['/login', 'kioskapp', 'beheer'],
  ['/login?source=pwa', 'kioskapp', 'beheer', 'kiosk'],
  ['/bedrijf/login', 'kioskapp', 'beheer'],
  ['/c/bedrijf/login', 'kioskapp', 'beheer'],
  ['/login?view=admin', 'beheer', 'beheer'],
  ['/login?target=admin', 'beheer', 'beheer'],
  ['/login?target=huurder', 'huurder', 'huurder'],
  ['/login?target=kiosk', 'kioskapp', 'kiosk'],
  ['/admin', 'beheer', 'beheer'],
  ['/kiosk/huurder', 'huurder', 'huurder'],
  ['/superadmin', 'superadmin', 'superadmin'],
];

test.each(iconCases)('sets the iOS icon for %s before and after React loads', async (url, iconName, role, earlyRole = role) => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousUrl = window.location.href;
  const previousTitle = document.title;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const icon = document.createElement('link');
  icon.rel = 'apple-touch-icon';
  icon.href = '/kiosk-icons/kiosk-192.png';
  document.head.appendChild(icon);
  const manifest = document.createElement('link');
  manifest.rel = 'manifest';
  document.head.appendChild(manifest);
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    window.history.replaceState(null, '', url);
    const html = fs.readFileSync(path.join(process.cwd(), 'public', 'index.html'), 'utf8');
    const script = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g))
      .map((match) => match[1]).find((content) => content.includes('PWA-rol detectie'));
    expect(script).toBeDefined();
    window.eval(script);
    expect(icon.getAttribute('href')).toBe(`/kiosk-icons/${iconName}-192.png`);
    expect(new URLSearchParams(manifest.getAttribute('href').split('?')[1]).get('role')).toBe(earlyRole);

    mockLocation = { pathname: window.location.pathname, search: window.location.search };
    await act(async () => root.render(<Harness />));
    expect(icon.getAttribute('href')).toBe(`/kiosk-icons/${iconName}-192.png`);
    expect(new URLSearchParams(manifest.getAttribute('href').split('?')[1]).get('role')).toBe(role);
  } finally {
    await act(async () => root.unmount());
    window.history.replaceState(null, '', previousUrl);
    document.title = previousTitle;
    icon.remove();
    manifest.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
