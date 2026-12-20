import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { KioskAdminPopup } from './KioskAdminPopup';

jest.mock('./KioskAdminInvoices', () => ({
  KIOSK_ADMIN_PAGES: {
    instellingen: { Page: ({ kioskContext }) => <div data-testid="settings-context">{String(kioskContext)}</div> },
  },
}));
jest.mock('../pages/vastgoed/admin/instellingenSections', () => ({
  INSTELLINGEN_SECTIONS: [{ id: 'betaalmethoden', label: 'Betaalmethoden', icon: () => null }],
}));

test('passes the kiosk context to settings opened in a popup', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    const Shell = ({ children }) => <div>{children}</div>;
    await act(async () => root.render(<KioskAdminPopup id="inst-betaalmethoden" Shell={Shell} onClose={() => {}} />));
    expect(host.querySelector('[data-testid="settings-context"]').textContent).toBe('true');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
