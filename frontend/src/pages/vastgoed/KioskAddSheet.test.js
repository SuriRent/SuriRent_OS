import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../../lib/api';
import { KioskAddSheet } from './KioskLayout';

jest.mock('react-router-dom', () => ({
  useNavigate: () => jest.fn(),
  useLocation: () => ({ pathname: '/kiosk' }),
  useParams: () => ({}),
  Link: ({ children }) => children,
}));
jest.mock('../../components/KioskLiveStatus', () => ({
  KioskLiveStatus: () => null,
  KioskSheetLiveActions: () => null,
  KioskHeaderLiveButtons: () => null,
}));

test.each([true, false])('quick add omits the manual and tour (desktop: %s)', async (isDesktop) => {
  const previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { role: 'admin' } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const onPick = jest.fn();
  try {
    await act(async () => root.render(<KioskAddSheet hasAdminAccess isDesktop={isDesktop}
      desktopRole={{ status: 'ready', role: 'admin' }} onClose={jest.fn()} onPick={onPick} />));
    const sheet = document.querySelector('[data-testid="kiosk-add-sheet-overlay"]');
    expect(sheet.textContent).not.toContain('Handleiding');
    expect(sheet.textContent).not.toContain('Hulp en instructies');
    expect(sheet.textContent).not.toContain('Rondleiding');
    expect(sheet.querySelector('[data-testid="kiosk-tile-admin-contracten"]')).not.toBeNull();
    await act(async () => sheet.querySelector('[data-testid="kiosk-tile-kasgeld"]').click());
    expect(onPick).toHaveBeenCalledWith('kasgeld');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
  }
});
