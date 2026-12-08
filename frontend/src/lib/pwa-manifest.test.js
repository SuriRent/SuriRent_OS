import { act } from 'react';
import { createRoot } from 'react-dom/client';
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

test('does not treat the download page as a company slug', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const manifest = document.createElement('link');
  manifest.rel = 'manifest';
  document.head.appendChild(manifest);
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    mockLocation = { pathname: '/app/download', search: '' };
    await act(async () => root.render(<Harness />));
    expect(manifest.getAttribute('href')).not.toContain('slug=');
  } finally {
    await act(async () => root.unmount());
    manifest.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
