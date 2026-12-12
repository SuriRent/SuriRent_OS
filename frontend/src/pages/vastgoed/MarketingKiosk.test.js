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
    ]);
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
