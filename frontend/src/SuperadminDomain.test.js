import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { RootLandingRoute } from './App';

jest.mock('react-router-dom', () => ({
  Navigate: ({ to }) => <span data-testid="destination">{to}</span>,
}));

test.each([
  ['admin.surirent.sr', '/superadmin/login'],
  ['app.surirent.sr', 'Normale startpagina'],
  ['surirent.sr', 'Normale startpagina'],
  ['bedrijf.example', 'Normale startpagina'],
])('uses the correct root for %s', async (hostname, expected) => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(
      <RootLandingRoute hostname={hostname} fallback={<p>Normale startpagina</p>} />,
    ));
    expect(host.textContent).toBe(expected);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
