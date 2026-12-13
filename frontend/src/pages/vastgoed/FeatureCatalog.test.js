import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { EditableProvider } from '../../lib/landing-editable';
import { FeatureCatalog } from './MarketingLandingV2';

jest.mock('react-router-dom', () => ({
  useLocation: () => ({ pathname: '/functies', search: '', hash: '' }),
  useNavigate: () => jest.fn(),
}));

test('shows each product with its own editable screenshots and features', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(
      <EditableProvider initialContent={{
        v2: { kiosk: { title: 'Oude inhoud' } },
        marketing: { feature_catalog: { huurderskiosk: { screens: [{ image: '/eigen-afbeelding.png' }] } } },
      }}>
        <FeatureCatalog />
      </EditableProvider>
    ));
    for (const id of ['beheerapp', 'beheerderskiosk', 'huurderskiosk', 'klantenscherm']) {
      expect(host.querySelector(`#${id} h2`)).not.toBeNull();
      expect(host.querySelectorAll(`#${id} li`).length).toBeGreaterThan(4);
    }
    expect(host.querySelectorAll('#beheerderskiosk img')).toHaveLength(8);
    expect(host.querySelectorAll('#huurderskiosk img')).toHaveLength(2);
    expect(host.querySelectorAll('#klantenscherm img')).toHaveLength(2);
    expect(host.querySelector('#huurderskiosk img').getAttribute('src')).toBe('/eigen-afbeelding.png');
    expect(host.textContent).toContain('fictieve voorbeeldgegevens');
    expect(host.textContent).toContain('afhankelijk van uw pakket');
    expect(host.textContent).not.toContain('Oude inhoud');
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
