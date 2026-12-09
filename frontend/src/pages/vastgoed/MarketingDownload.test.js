import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { DownloadPage } from './MarketingLandingV2';

jest.mock('react-router-dom', () => ({
  useLocation: () => ({ pathname: '/app/download', search: '', hash: '' }),
  useNavigate: () => jest.fn(),
  Link: ({ children, ...props }) => <a {...props}>{children}</a>,
}));

const pwaInstall = {
  platform: 'desktop',
  installed: false,
  install: jest.fn(),
  showIosModal: false,
  setShowIosModal: jest.fn(),
};

test('offers a published Android APK and desktop PWA installation', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<DownloadPage apk={{ version: '1.0', size: 1048576 }} pwaInstall={pwaInstall} />));
    expect(host.querySelector('[data-testid="download-page-apk"]').getAttribute('href')).toBe('/api/public/apk/download');
    expect(host.textContent).toContain('Zet op beginscherm');
    expect(host.textContent).toContain('Windows EXE is momenteel niet beschikbaar');
    await act(async () => host.querySelector('[data-testid="download-page-desktop-install"]').click());
    expect(pwaInstall.install).toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each([
  [{ apkLoading: true }, 'Android-download controleren'],
  [{ apkError: true }, 'kan nu niet worden gecontroleerd'],
  [{}, 'geen APK beschikbaar'],
])('does not show an APK download when unavailable', async (props, message) => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<DownloadPage {...props} pwaInstall={pwaInstall} />));
    expect(host.querySelector('[data-testid="download-page-apk"]')).toBeNull();
    expect(host.textContent).toContain(message);
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('offers the published Windows installer alongside Android and the PWA', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<DownloadPage
      apk={{ version: '1.0', size: 1048576 }}
      exe={{ version: '1.1.7', size: 120 * 1048576 }} pwaInstall={pwaInstall} />));
    expect(host.querySelector('[data-testid="download-page-exe"]').getAttribute('href')).toBe('/api/public/exe/download');
    expect(host.querySelector('[data-testid="download-page-apk"]').getAttribute('href')).toBe('/api/public/apk/download');
    expect(host.textContent).toContain('Download de Windows-app');
    expect(host.textContent).toContain('v1.1.7');
    expect(host.textContent).not.toContain('Windows EXE is momenteel niet beschikbaar');
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each([
  [{ exeLoading: true }, 'Windows-download controleren'],
  [{ exeError: true }, 'Windows-download kan nu niet worden gecontroleerd'],
])('does not offer an unavailable Windows download', async (props, message) => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<DownloadPage {...props} pwaInstall={pwaInstall} />));
    expect(host.querySelector('[data-testid="download-page-exe"]')).toBeNull();
    expect(host.textContent).toContain(message);
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
