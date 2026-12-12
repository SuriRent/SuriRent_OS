import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { DownloadPage, Footer } from './MarketingLandingV2';

jest.mock('../../components/StatusPill', () => () => null);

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

test('iPhone installation instructions explain the Safari steps', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<DownloadPage pwaInstall={{ ...pwaInstall, platform: 'ios', showIosModal: true }} />));
    const modal = host.querySelector('[data-testid="ios-install-modal"]');
    expect(modal.textContent).toContain('Safari');
    expect(modal.textContent).toContain('Zet op beginscherm');
    expect(modal.textContent).toContain('Voeg toe');
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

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

test('offers beheer downloads and a separate tenant kiosk card for Android and Windows', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<DownloadPage
      apk={{ version: '1.0', size: 1048576 }}
      exe={{ version: '1.1.7', size: 120 * 1048576 }}
      customerExe={{ version: '1.0.0', size: 121734520 }}
      customerApk={{ version: '1.0.0', size: 34708 }}
      tenantExe={{ version: '1.0.0', size: 100 * 1048576 }}
      tenantApk={{ version: '1.0.0', size: 32992 }} pwaInstall={pwaInstall} />));
    expect(host.querySelector('[data-testid="download-page-exe"]').getAttribute('href')).toBe('/api/public/exe/download');
    expect(host.querySelector('[data-testid="download-page-apk"]').getAttribute('href')).toBe('/api/public/apk/download');
    expect(host.textContent).toContain('Download de Windows-app');
    expect(host.textContent).toContain('v1.1.7');
    expect(host.querySelector('[data-testid="download-page-tenant-exe"]').getAttribute('href')).toBe('/api/public/huurder-exe/download');
    expect(host.querySelector('[data-testid="download-page-tenant-exe"]').getAttribute('aria-label')).toBe('Download de huurderskiosk (Windows)');
    expect(host.textContent).toContain('Vier keer Esc');
    expect(host.textContent).toContain('geen volledige Windows-vergrendeling');
    expect(host.textContent).not.toContain('Windows EXE is momenteel niet beschikbaar');
    const kiosk = host.querySelector('[data-testid="download-page-tenant-kiosk"]');
    expect(kiosk.querySelector('[data-testid="download-page-tenant-apk"]').getAttribute('href')).toBe('/api/public/huurder-apk/download');
    expect(kiosk.querySelector('[data-testid="download-page-tenant-exe"]')).not.toBeNull();
    expect(kiosk.querySelector('[data-testid="download-page-apk"]')).toBeNull();
    expect(kiosk.querySelector('[data-testid="download-page-tenant-apk"]').getAttribute('aria-label')).toBe('Download de huurderskiosk (Android APK)');
    expect(kiosk.querySelector('[data-testid="download-page-tenant-apk"]').textContent).toContain('33 KB');
    expect(kiosk.textContent).toContain('Scherm vastzetten');
    const customer = host.querySelector('[data-testid="download-page-customer-display"]');
    const customerLink = customer.querySelector('[data-testid="download-page-customer-exe"]');
    expect(customerLink.getAttribute('href')).toBe('/api/public/klantenscherm-exe/download');
    expect(customerLink.textContent).toContain('Download EXE');
    expect(customerLink.getAttribute('aria-label')).toBe('Download het klantenscherm (Windows)');
    expect(customerLink.textContent).toContain('v1.0.0');
    expect(customer.querySelector('img').getAttribute('src')).toBe('/kiosk-icons/klantenscherm-app-512.png');
    expect(customer.textContent).toContain('QR-code van de kassa');
    expect(customer.textContent).toContain('Vier keer Esc binnen drie seconden');
    expect(customer.querySelector('[data-testid="download-page-tenant-exe"]')).toBeNull();
    const customerApkLink = customer.querySelector('[data-testid="download-page-customer-apk"]');
    expect(customerApkLink.getAttribute('href')).toBe('/api/public/klantenscherm-apk/download');
    expect(customerApkLink.textContent).toContain('Download APK');
    expect(customerApkLink.getAttribute('aria-label')).toBe('Download het klantenscherm (Android APK)');
    expect(customerApkLink.textContent).toContain('34 KB');
    expect(customer.querySelector('[data-testid="download-page-customer-apk-section"]').textContent).toContain('Scherm vastzetten');
    const beheer = host.querySelector('[data-testid="download-page-beheer"]');
    const appNavigation = host.querySelector('nav[aria-label="Kies je SuriRent-app"]');
    expect([...appNavigation.querySelectorAll('a')].map(link => link.getAttribute('href'))).toEqual([
      '#download-beheer', '#download-huurder', '#download-klantenscherm', '#download-ios',
    ]);
    for (const link of appNavigation.querySelectorAll('a')) {
      expect(host.querySelector(link.getAttribute('href'))).not.toBeNull();
    }
    expect([...host.querySelectorAll('#download-beheer, #download-huurder, #download-klantenscherm')].map(card => card.id)).toEqual(['download-beheer', 'download-huurder', 'download-klantenscherm']);
    const installation = host.querySelector('[data-testid="download-page-beheer-installation"]');
    const devices = host.querySelector('[data-testid="download-page-devices"]');
    expect(devices.closest('#download-opties')).not.toBeNull();
    expect([...devices.querySelectorAll('a')].map(link => link.getAttribute('href'))).toEqual([
      '/marketing/download/beheer-dashboard-screen.png', '/marketing/download/beheer-mobile-screen.png',
    ]);
    for (const link of devices.querySelectorAll('a')) {
      expect(link.querySelector('img').getAttribute('src')).toBe(link.getAttribute('href'));
      expect(link.getAttribute('target')).toBe('_blank');
    }
    expect(installation.querySelector('img[alt*="mobiel"]').getAttribute('src')).toBe('/marketing/download/beheer-mobile-screen.png');
    expect(host.querySelector('img[src="/marketing/device-phone-screen.jpg"]')).toBeNull();
    expect(host.querySelector('img[src="/marketing/overzicht.png"]')).toBeNull();
    const preview = installation.querySelector('figure a');
    expect(preview.getAttribute('href')).toBe('/marketing/download/beheer-dashboard-screen.png');
    expect(preview.querySelector('img').getAttribute('src')).toBe(preview.getAttribute('href'));
    expect(preview.querySelector('img').getAttribute('alt')).toContain('voorbeeldgegevens');
    expect(preview.getAttribute('target')).toBe('_blank');
    for (const card of [kiosk, customer]) {
      expect(card.parentElement.getAttribute('data-testid')).toBe('download-page-kiosk-apps');
      expect(card.querySelector('figure')).toBeNull();
      expect(card.querySelector('img[src^="/marketing/download/"]')).toBeNull();
      expect(card.querySelector('[data-testid^="download-guide-"]')).toBeNull();
      expect([...card.querySelectorAll('details')].every(detail => !detail.open)).toBe(true);
    }
    for (const platform of ['windows', 'android']) {
      const guide = host.querySelector(`[data-testid="download-guide-beheer-${platform}"]`);
      expect(guide.querySelector('h4').textContent).toContain(platform === 'windows' ? 'Windows EXE' : 'Android APK');
      expect(guide.closest('details')).toBeNull();
      const images = [...guide.querySelectorAll('img')];
      expect(images).toHaveLength(platform === 'windows' ? 2 : 3);
      for (const image of images) {
        const source = image.getAttribute('src');
        expect(source.startsWith('/marketing/download/beheer-') || source === '/marketing/download/android-source.png').toBe(true);
        expect(image.parentElement.getAttribute('href')).toBe(source);
      }
    }
    expect(host.querySelectorAll('section[data-testid^="download-guide-"]')).toHaveLength(2);
    const downloads = [...host.querySelectorAll('a[download][data-testid]')];
    expect(downloads).toHaveLength(6);
    for (const download of downloads) {
      expect(download.compareDocumentPosition(installation) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(beheer.querySelector('img[src^="/marketing/download/"]')).toBeNull();
    expect(installation.querySelector('details').open).toBe(false);
    const ios = host.querySelector('[data-testid="download-page-ios"]');
    expect(ios.querySelectorAll('ol li')).toHaveLength(3);
    expect(ios.textContent).toContain('Echte Safari-installatiebeelden worden nog toegevoegd');
    expect(ios.querySelector('img')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each([
  [{ customerApkLoading: true }, 'Klantenscherm APK-download controleren'],
  [{ customerApkError: true }, 'klantenscherm APK-download kan nu niet worden gecontroleerd'],
  [{}, 'klantenscherm APK is momenteel niet beschikbaar'],
])('keeps other downloads available when the customer display APK is unavailable', async (props, message) => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<DownloadPage {...props}
      apk={{ version: '1.0', size: 1048576 }} exe={{ version: '1.1.8', size: 1048576 }}
      tenantExe={{ version: '1.0.0', size: 1048576 }} tenantApk={{ version: '1.0.0', size: 32992 }}
      customerExe={{ version: '1.0.0', size: 121734520 }} pwaInstall={pwaInstall} />));
    expect(host.querySelector('[data-testid="download-page-customer-apk"]')).toBeNull();
    for (const id of ['download-page-apk', 'download-page-exe', 'download-page-tenant-exe', 'download-page-tenant-apk', 'download-page-customer-exe']) {
      expect(host.querySelector(`[data-testid="${id}"]`)).not.toBeNull();
    }
    expect(host.querySelector('[data-testid="download-page-customer-apk-section"]').textContent).toContain(message);
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('offers the customer display APK independently without a Windows installer or footer downloads', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  const customerApk = { version: '1.0.0', size: 34708 };
  try {
    await act(async () => root.render(<>
      <DownloadPage customerApk={customerApk} pwaInstall={pwaInstall} />
      <Footer customerApk={customerApk} onLogin={jest.fn()} />
    </>));
    expect(host.querySelector('[data-testid="download-page-customer-apk"]').getAttribute('href')).toBe('/api/public/klantenscherm-apk/download');
    for (const id of ['download-page-apk', 'download-page-exe', 'download-page-tenant-exe', 'download-page-tenant-apk', 'download-page-customer-exe']) {
      expect(host.querySelector(`[data-testid="${id}"]`)).toBeNull();
    }
    expect(host.querySelectorAll('footer a[href*="/api/public/"]')).toHaveLength(0);
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each([
  [{ customerExeLoading: true }, 'Klantenscherm-download controleren'],
  [{ customerExeError: true }, 'klantenscherm-download kan nu niet worden gecontroleerd'],
  [{}, 'klantenscherm EXE is momenteel niet beschikbaar'],
])('keeps other downloads available when the customer display installer is unavailable', async (props, message) => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<DownloadPage {...props}
      apk={{ version: '1.0', size: 1048576 }} exe={{ version: '1.1.8', size: 1048576 }}
      tenantExe={{ version: '1.0.0', size: 1048576 }} tenantApk={{ version: '1.0.0', size: 32992 }}
      pwaInstall={pwaInstall} />));
    expect(host.querySelector('[data-testid="download-page-customer-exe"]')).toBeNull();
    for (const id of ['download-page-apk', 'download-page-exe', 'download-page-tenant-exe', 'download-page-tenant-apk']) {
      expect(host.querySelector(`[data-testid="${id}"]`)).not.toBeNull();
    }
    expect(host.querySelector('[data-testid="download-page-customer-exe-section"]').textContent).toContain(message);
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('offers the customer display installer independently, without footer downloads', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  const customerExe = { version: '1.0.0', size: 121734520 };
  try {
    await act(async () => root.render(<>
      <DownloadPage customerExe={customerExe} pwaInstall={pwaInstall} />
      <Footer customerExe={customerExe} onLogin={jest.fn()} />
    </>));
    expect(host.querySelector('[data-testid="download-page-customer-exe"]').getAttribute('href')).toBe('/api/public/klantenscherm-exe/download');
    for (const id of ['download-page-apk', 'download-page-exe', 'download-page-tenant-exe', 'download-page-tenant-apk']) {
      expect(host.querySelector(`[data-testid="${id}"]`)).toBeNull();
    }
    expect(host.querySelectorAll('footer a[href*="/api/public/"]')).toHaveLength(0);
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each([
  [{ tenantApkLoading: true }, 'Huurderskiosk APK-download controleren'],
  [{ tenantApkError: true }, 'huurderskiosk APK-download kan nu niet worden gecontroleerd'],
  [{}, 'huurderskiosk APK is momenteel niet beschikbaar'],
])('keeps other downloads available when the tenant APK is unavailable', async (props, message) => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<DownloadPage {...props}
      apk={{ version: '1.0', size: 1048576 }} exe={{ version: '1.1.8', size: 1048576 }}
      tenantExe={{ version: '1.0.0', size: 1048576 }} pwaInstall={pwaInstall} />));
    expect(host.querySelector('[data-testid="download-page-tenant-apk"]')).toBeNull();
    for (const id of ['download-page-apk', 'download-page-exe', 'download-page-tenant-exe']) {
      expect(host.querySelector(`[data-testid="${id}"]`)).not.toBeNull();
    }
    expect(host.querySelector('[data-testid="download-page-tenant-apk-section"]').textContent).toContain(message);
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('offers the tenant APK without a beheer APK or Windows installer', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<DownloadPage tenantApk={{ version: '1.0.0', size: 32992 }} pwaInstall={pwaInstall} />));
    expect(host.querySelector('[data-testid="download-page-tenant-apk"]').getAttribute('href')).toBe('/api/public/huurder-apk/download');
    expect(host.querySelector('[data-testid="download-page-apk"]')).toBeNull();
    expect(host.querySelector('[data-testid="download-page-exe"]')).toBeNull();
    expect(host.querySelector('[data-testid="download-page-tenant-exe"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each([
  [{ tenantExeLoading: true }, 'Huurderskiosk-download controleren'],
  [{ tenantExeError: true }, 'huurderskiosk-download kan nu niet worden gecontroleerd'],
  [{}, 'huurderskiosk EXE is momenteel niet beschikbaar'],
])('keeps other downloads available when the tenant installer is unavailable', async (props, message) => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<DownloadPage {...props}
      apk={{ version: '1.0', size: 1048576 }}
      exe={{ version: '1.1.8', size: 120 * 1048576 }} pwaInstall={pwaInstall} />));
    expect(host.querySelector('[data-testid="download-page-tenant-exe"]')).toBeNull();
    expect(host.querySelector('[data-testid="download-page-exe"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="download-page-apk"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="download-page-tenant-section"]').textContent).toContain(message);
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('offers the tenant installer independently on the download page without any footer downloads', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  const tenantExe = { version: '1.0.0', size: 100 * 1048576 };
  try {
    await act(async () => root.render(<>
      <DownloadPage tenantExe={tenantExe} pwaInstall={pwaInstall} />
      <Footer apk={{ version: '1.0', size: 1048576 }}
        exe={{ version: '1.1.8', size: 120 * 1048576 }}
        tenantApk={{ version: '1.0.0', size: 32992 }}
        tenantExe={tenantExe} onLogin={jest.fn()} />
    </>));
    expect(host.querySelector('[data-testid="download-page-tenant-exe"]').getAttribute('href')).toBe('/api/public/huurder-exe/download');
    expect(host.querySelector('[data-testid="footer-tenant-exe-download"]')).toBeNull();
    expect(host.querySelector('[data-testid="footer-tenant-apk-download"]')).toBeNull();
    expect(host.querySelector('[data-testid="footer-apk-download"]')).toBeNull();
    expect(host.querySelector('[data-testid="download-page-exe"]')).toBeNull();
    expect(host.querySelector('[data-testid="footer-exe-download"]')).toBeNull();
    expect(host.querySelectorAll('footer a[href*="/api/public/"]')).toHaveLength(0);
    expect(host.querySelector('[data-testid="footer-login"]')).not.toBeNull();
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
