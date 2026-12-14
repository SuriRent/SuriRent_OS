import { act } from 'react';
import { createRoot } from 'react-dom/client';
import KioskSettingsPage from './KioskSettingsPage';

jest.mock('../../../lib/auth', () => {
  const activeCompany = { limits: { allow_uni5pay: true } };
  return { useAuth: () => ({ activeCompany }) };
});

jest.mock('../../../components/KioskAdminInvoices', () => ({
  KIOSK_ADMIN_PAGES: {
    facturen: { label: 'Facturen', Icon: () => null },
    instellingen: { label: 'Instellingen', Icon: () => null },
  },
}));

jest.mock('./InstellingenHub', () => ({
  RENDER: {
    bedrijf: () => <input aria-label="Bedrijfsnaam" defaultValue="" />,
    betaalmethoden: () => <div>Betaalmethoden inhoud</div>,
    notificaties: () => <div>Notificaties inhoud</div>,
  },
}));

test('instellingen behouden invoer bij wisselen en ondersteunen zoeken en terugkeren', async () => {
  const previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const onBack = jest.fn();
  try {
    await act(async () => root.render(<KioskSettingsPage id="bedrijf" onBack={onBack} user={{ name: 'Beheerder' }} />));
    const panel = document.querySelector('[data-testid="kiosk-settings-panel"]');
    const name = panel.querySelector('[aria-label="Bedrijfsnaam"]');
    name.value = 'Voorbeeld';

    await act(async () => panel.querySelector('[data-testid="kiosk-settings-nav-betaalmethoden"]').click());
    expect(panel.textContent).toContain('Betaalmethoden inhoud');
    await act(async () => panel.querySelector('[data-testid="kiosk-settings-nav-bedrijf"]').click());
    expect(panel.querySelector('[aria-label="Bedrijfsnaam"]').value).toBe('Voorbeeld');

    const search = panel.querySelector('[data-testid="kiosk-settings-search"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'notificaties');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(panel.querySelector('[data-testid="kiosk-settings-nav-bedrijf"]')).toBeNull();
    await act(async () => search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(panel.querySelector('[data-testid="kiosk-settings-notificaties"]')).not.toBeNull();
    expect(search.value).toBe('');

    await act(async () => panel.querySelector('[data-testid="kiosk-settings-exit"]').click());
    expect(onBack).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
  }
});
