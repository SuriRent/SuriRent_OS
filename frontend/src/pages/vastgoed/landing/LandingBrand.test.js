import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { EditableProvider } from '../../../lib/landing-editable';
import { LandingHeader } from './LandingTop';

jest.mock('react-router-dom', () => ({
  useLocation: () => ({ pathname: '/', search: '', hash: '' }),
  useNavigate: () => jest.fn(),
}));
jest.mock('../../../components/StatusPill', () => () => null);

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
