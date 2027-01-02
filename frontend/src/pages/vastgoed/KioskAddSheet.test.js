import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../../lib/api';
import { AddContractModal, KioskAddSheet } from './KioskLayout';
import { KioskAdminPopup } from '../../components/KioskAdminPopup';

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

test.each([
  ['locaties', true], ['appartementen', true], ['huurders', true], ['contracten', true],
  ['onderhoud', true], ['werknemers', true], ['notificaties', true], ['sms', true], ['stroom', true],
  ['facturen', true], ['betalingen', true], ['bankreconciliatie', true], ['regelingen', true], ['borg', true],
  ['instellingen', false],
])('popup %s krijgt alleen waar bedoeld de kioskweergave', async (id, management) => {
  const previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const close = jest.fn();
  const Shell = ({ surfaceClassName, onClose }) => <button className={surfaceClassName} onClick={onClose}>Sluiten</button>;
  try {
    await act(async () => root.render(<KioskAdminPopup id={id} Shell={Shell} onClose={close} />));
    const button = host.querySelector('button');
    expect(button.classList.contains('kiosk-management-popup')).toBe(management);
    expect(button.classList.contains('kiosk-management-compact')).toBe(id === 'notificaties');
    await act(async () => button.click());
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
  }
});

test.each([true, false])('quick add omits the manual and tour, and routes finance through Beheer (desktop: %s)', async (isDesktop) => {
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
    expect(sheet.querySelector('[data-testid="kiosk-category-quick"]')).not.toBeNull();
    expect(sheet.querySelector('[data-testid="kiosk-toggle-action-layout"]')).toBeNull();
    expect(sheet.querySelector('[data-testid="kiosk-category-finance"]')).toBeNull();
    await act(async () => sheet.querySelector('[data-testid="kiosk-category-management"]').click());
    expect(sheet.querySelector('[data-testid="kiosk-new-tile-admin-huurders"]')).not.toBeNull();
    expect(sheet.querySelector('[data-testid="kiosk-new-tile-admin-appartementen"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
  }
});

test.each([
  ['desktop met gewone balk', true, true, false, false],
  ['desktop met huurderbalk', true, true, true, false],
  ['desktop zonder balk', true, false, false, true],
  ['mobiel', false, true, true, true],
])('%s toont dubbele acties alleen als ze nodig zijn', async (_label, isDesktop, desktopBarVisible, tenantSelected, expectDuplicates) => {
  const previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { role: 'admin' } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const render = (category) => root.render(<KioskAddSheet hasAdminAccess hasPowerAccess isDesktop={isDesktop}
    desktopBarVisible={desktopBarVisible} tenantSelected={tenantSelected} desktopRole={{ status: 'ready', role: 'admin' }}
    actionCategory={category} onActionCategoryChange={jest.fn()} onClose={jest.fn()} onPick={jest.fn()} />);
  try {
    await act(async () => render('management'));
    const sheet = document.querySelector('[data-testid="kiosk-add-sheet-overlay"]');
    expect(sheet.textContent.includes('ga je eerst terug naar het beginscherm')).toBe(isDesktop && desktopBarVisible && tenantSelected);
    for (const key of ['location', 'apartment', 'tenant', 'contract', 'admin-contracten', 'admin-onderhoud']) {
      expect(sheet.querySelector(`[data-testid="kiosk-new-tile-${key}"]`)).toBeNull();
    }
    const inlineTenantPagesVisible = !isDesktop || !desktopBarVisible;
    for (const key of ['admin-appartementen', 'admin-huurders']) {
      expect(Boolean(sheet.querySelector(`[data-testid="kiosk-new-tile-${key}"]`))).toBe(inlineTenantPagesVisible);
    }
    for (const key of ['admin-locaties']) {
      expect(sheet.querySelector(`[data-testid="kiosk-new-tile-${key}"]`)).toBeNull();
    }
    expect(sheet.querySelector('[data-testid="kiosk-new-tile-admin-huurders-archief"]')).not.toBeNull();
    expect(sheet.querySelector('[data-testid="kiosk-new-tile-admin-notificaties"]')).toBeNull();
    for (const key of ['admin-werknemers', 'admin-sms', 'admin-stroom']) {
      expect(sheet.querySelector(`[data-testid="kiosk-new-tile-${key}"]`)).not.toBeNull();
    }
    await act(async () => render('quick'));
    for (const key of ['maintenance', 'stroom']) {
      expect(Boolean(sheet.querySelector(`[data-testid="kiosk-new-tile-${key}"]`))).toBe(expectDuplicates);
    }
    expect(sheet.querySelector('[data-testid="kiosk-new-tile-nfc"]')).not.toBeNull();
    await act(async () => render('finance'));
    for (const key of ['invoice', 'kasgeld', 'admin-facturen']) {
      expect(sheet.querySelector(`[data-testid="kiosk-new-tile-${key}"]`)).toBeNull();
    }
    expect(Boolean(sheet.querySelector('[data-testid="kiosk-tile-exit"]'))).toBe(expectDuplicates);
    const search = sheet.querySelector('input[type="search"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'kasgeld');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(sheet.querySelector('[data-testid="kiosk-new-tile-kasgeld"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
  }
});

test.each([true, false])('categorieën behouden bestaande acties en zoeken (desktop: %s)', async (isDesktop) => {
  const previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { role: 'admin' } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const onPick = jest.fn();
  try {
    await act(async () => root.render(<KioskAddSheet hasAdminAccess hasPowerAccess isDesktop={isDesktop}
      desktopRole={{ status: 'ready', role: 'admin' }} onClose={jest.fn()} onPick={onPick} />));
    const sheet = document.querySelector('[data-testid="kiosk-add-sheet-overlay"]');
    const groups = sheet.querySelector('[data-testid="kiosk-new-action-groups"]');
    expect(groups.querySelector('[data-testid="kiosk-new-tile-maintenance"]')).toBeNull();
    await act(async () => groups.querySelector('[data-testid="kiosk-category-quick"]').click());
    expect(groups.querySelector('[aria-label="Snelle acties"]').textContent).toContain('Stroomoverzicht');
    await act(async () => groups.querySelector('[data-testid="kiosk-categories-back"]').click());
    await act(async () => groups.querySelector('[data-testid="kiosk-category-management"]').click());
    expect(groups.querySelector('[aria-label="Beheer"]').textContent).toContain('Stroombeheer');
    expect(groups.querySelector('[aria-label="Beheer"]').textContent).toContain('Huurdersarchief');
    expect(groups.querySelector('[aria-label="Beheer"]').textContent).not.toContain('Onderhoud beheren');
    for (const key of ['admin-contracten', 'admin-onderhoud']) {
      expect(groups.querySelector(`[data-testid="kiosk-new-tile-${key}"]`)).toBeNull();
    }
    for (const key of ['admin-appartementen', 'admin-huurders']) {
      expect(groups.querySelector(`[data-testid="kiosk-new-tile-${key}"]`)).not.toBeNull();
    }
    await act(async () => groups.querySelector('[data-testid="kiosk-new-tile-admin-stroom"]').click());
    expect(onPick).toHaveBeenCalledWith('admin:stroom');
    const search = groups.querySelector('input[type="search"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'kasgeld');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(groups.querySelector('[aria-label="Beheer"]')).toBeNull();
    expect(groups.querySelector('[data-testid="kiosk-new-tile-kasgeld"]')).toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, '');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(groups.querySelector('[aria-label="Beheer"]')).not.toBeNull();
    await act(async () => groups.querySelector('[data-testid="kiosk-categories-back"]').click());
    expect(groups.querySelector('[data-testid="kiosk-category-finance"]')).toBeNull();
    expect(sheet.querySelector('[data-testid="kiosk-toggle-action-layout"]')).toBeNull();
    expect(groups.querySelector('[data-testid="kiosk-new-tile-admin-contracten"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
  }
});

test('veelgebruikte overzichten openen rechtstreeks en blijven afhankelijk van de rol', async () => {
  const previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const onPick = jest.fn();
  try {
    await act(async () => root.render(<KioskAddSheet hasAdminAccess isDesktop
      desktopRole={{ status: 'ready', role: 'boekhouder' }} onClose={jest.fn()} onPick={onPick} />));
    const sheet = document.querySelector('[data-testid="kiosk-add-sheet-overlay"]');
    const invoices = sheet.querySelector('[data-testid="kiosk-overview-admin-facturen"]');
    expect(invoices).not.toBeNull();
    await act(async () => invoices.click());
    expect(onPick).toHaveBeenCalledWith('admin:facturen');
    await act(async () => root.render(<KioskAddSheet isDesktop
      desktopRole={{ status: 'ready', role: null }} onClose={jest.fn()} onPick={onPick} />));
    expect(sheet.querySelector('[aria-label="Veelgebruikte overzichten"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
  }
});

test('new layout respects accountant and power restrictions', async () => {
  const previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<KioskAddSheet hasAdminAccess isDesktop
      desktopRole={{ status: 'ready', role: 'boekhouder' }} onClose={jest.fn()} onPick={jest.fn()} />));
    const sheet = document.querySelector('[data-testid="kiosk-add-sheet-overlay"]');
    await act(async () => sheet.querySelector('[data-testid="kiosk-category-finance"]').click());
    expect(sheet.querySelector('[data-testid="kiosk-new-tile-admin-facturen"]')).not.toBeNull();
    await act(async () => sheet.querySelector('[data-testid="kiosk-categories-back"]').click());
    await act(async () => sheet.querySelector('[data-testid="kiosk-category-management"]').click());
    expect(sheet.querySelector('[data-testid="kiosk-new-tile-admin-werknemers"]')).toBeNull();
    const search = sheet.querySelector('input[aria-label="Zoek een actie"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'stroom');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(sheet.querySelector('[data-testid="kiosk-new-tile-stroom"]')).toBeNull();
    expect(sheet.querySelector('[data-testid="kiosk-new-tile-admin-stroom"]')).toBeNull();
    expect(sheet.textContent).toContain('Geen acties gevonden');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
  }
});

test.each([true, false])('keert terug naar de gekozen categorie na het sluiten van een actie (desktop: %s)', async (isDesktop) => {
  const previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { role: 'admin' } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  function Harness() {
    const [open, setOpen] = useState(true);
    const [category, setCategory] = useState(null);
    return open ? <KioskAddSheet hasAdminAccess isDesktop={isDesktop} desktopRole={{ status: 'ready', role: 'admin' }}
      actionCategory={category} onActionCategoryChange={setCategory}
      onClose={() => setOpen(false)} onPick={() => setOpen(false)} />
      : <button data-testid="reopen" onClick={() => setOpen(true)}>Heropen</button>;
  }
  try {
    await act(async () => root.render(<Harness />));
    let sheet = document.querySelector('[data-testid="kiosk-add-sheet-overlay"]');
    await act(async () => sheet.querySelector('[data-testid="kiosk-category-management"]').click());
    await act(async () => sheet.querySelector('[data-testid="kiosk-new-tile-admin-huurders"]').click());
    await act(async () => host.querySelector('[data-testid="reopen"]').click());
    sheet = document.querySelector('[data-testid="kiosk-add-sheet-overlay"]');
    expect(sheet.querySelector('[aria-label="Beheer"]')).not.toBeNull();
    expect(sheet.querySelector('[data-testid="kiosk-new-tile-admin-huurders"]')).not.toBeNull();
    expect(sheet.querySelector('[data-testid="kiosk-toggle-action-layout"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
  }
});

test('mobiel wacht op toegangsrechten en biedt herstel na een fout', async () => {
  const previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let resolveRole;
  const get = jest.spyOn(api, 'get')
    .mockImplementationOnce(() => new Promise((resolve) => { resolveRole = resolve; }))
    .mockRejectedValueOnce(new Error('Netwerkfout'))
    .mockResolvedValueOnce({ data: { role: 'boekhouder' } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<KioskAddSheet hasAdminAccess onClose={jest.fn()} onPick={jest.fn()} />));
    const sheet = document.querySelector('[data-testid="kiosk-add-sheet-overlay"]');
    expect(sheet.textContent).toContain('Acties laden');
    expect(sheet.querySelector('[data-testid="kiosk-category-management"]')).toBeNull();
    await act(async () => resolveRole({ data: { role: 'admin' } }));
    await act(async () => sheet.querySelector('[data-testid="kiosk-category-management"]').click());
    expect(sheet.querySelector('[data-testid="kiosk-new-tile-admin-werknemers"]')).not.toBeNull();
    await act(async () => window.dispatchEvent(new Event('kiosk-employee-changed')));
    expect(sheet.querySelector('[role="alert"]').textContent).toContain('Netwerkfout');
    expect(sheet.querySelector('[data-testid="kiosk-new-tile-admin-werknemers"]')).toBeNull();
    await act(async () => [...sheet.querySelectorAll('button')].find((button) => button.textContent === 'Opnieuw proberen').click());
    expect(sheet.querySelector('[data-testid="kiosk-new-tile-admin-werknemers"]')).toBeNull();
    expect(sheet.querySelector('[data-testid="kiosk-new-tile-admin-huurders"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
  }
});

test('nieuw contract kiest het gekoppelde appartement en wist een oude keuze bij een andere huurder', async () => {
  const previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousMatchMedia = window.matchMedia;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia = () => ({ matches: false });
  const get = jest.spyOn(api, 'get').mockImplementation((url) => Promise.resolve({ data:
    url === '/tenants' ? [{ id: 't1', name: 'A', apartment_id: 'a1' }, { id: 't2', name: 'B' }]
      : url === '/apartments' ? [{ id: 'a1', number: '1' }, { id: 'a2', number: '2' }]
        : { invoicing: { contract_payment_day: 1 } },
  }));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<AddContractModal onClose={jest.fn()} />));
    const tenant = document.querySelector('[data-testid="add-contract-tenant"]');
    const apartment = document.querySelector('[data-testid="add-contract-apartment"]');
    await act(async () => { tenant.value = 't1'; tenant.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(apartment.value).toBe('a1');
    await act(async () => { apartment.value = 'a2'; apartment.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(apartment.value).toBe('a2');
    await act(async () => { tenant.value = 't2'; tenant.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(apartment.value).toBe('');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    window.matchMedia = previousMatchMedia;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
  }
});

test('nieuw contract vanuit een geselecteerde huurder opent vooraf ingevuld', async () => {
  const previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousMatchMedia = window.matchMedia;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia = () => ({ matches: false });
  const get = jest.spyOn(api, 'get').mockImplementation((url) => Promise.resolve({ data:
    url === '/tenants' ? [{ id: 't1', name: 'A', apartment_id: 'a1' }]
      : url === '/apartments' ? [{ id: 'a1', number: '1' }]
        : { invoicing: { contract_payment_day: 1 } },
  }));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<AddContractModal onClose={jest.fn()} onSaved={jest.fn()}
      initialTenantId="t1" initialApartmentId="a1" />));
    expect(document.querySelector('[data-testid="add-contract-tenant"]').value).toBe('t1');
    expect(document.querySelector('[data-testid="add-contract-apartment"]').value).toBe('a1');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    window.matchMedia = previousMatchMedia;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
  }
});
