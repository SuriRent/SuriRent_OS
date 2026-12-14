import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Home } from 'lucide-react';
import { api } from '../lib/api';
import KioskQuickAddDesktop, { useKioskQuickAddRole } from './KioskQuickAddDesktop';

test('groups available actions, filters them and invokes the chosen action', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const onPick = jest.fn();
  const tiles = [
    { key: 'maintenance', label: 'Onderhoud melden', Icon: Home },
    { key: 'kasgeld', label: 'Kasgeld', Icon: Home },
    { key: 'utility-orders', label: 'Nutsrekeningen', Icon: Home },
    { key: 'tenant', label: 'Nieuwe huurder', Icon: Home },
    { key: 'apartment', label: 'Nieuw appartement', Icon: Home },
  ];
  try {
    await act(async () => root.render(<KioskQuickAddDesktop tiles={tiles} adminTiles={[]} onPick={onPick} onClose={jest.fn()} />));
    expect(host.querySelector('[role="dialog"].kiosk-management-popup')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-category-quick"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-category-finance"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-toggle-action-layout"]')).toBeNull();

    const search = host.querySelector('input[type="search"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'kasgeld');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });

    expect(host.querySelector('[aria-label="Snelle acties"]')).toBeNull();
    await act(async () => host.querySelector('[data-testid="kiosk-new-tile-kasgeld"]').click());
    expect(onPick).toHaveBeenCalledWith('kasgeld');

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'geen resultaat');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelector('[role="status"]').textContent).toBe('Geen acties gevonden.');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  }
});

test('waits for the role before showing actions and retries a failed role lookup', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let resolveRole;
  const get = jest.spyOn(api, 'get')
    .mockImplementationOnce(() => new Promise((resolve) => { resolveRole = resolve; }))
    .mockRejectedValueOnce(new Error('Netwerkfout'))
    .mockResolvedValueOnce({ data: { role: 'boekhouder' } });
  function Menu() {
    const role = useKioskQuickAddRole(true);
    return <KioskQuickAddDesktop tiles={[{ key: 'maintenance', label: 'Onderhoud melden', Icon: Home }]}
      adminTiles={role.role ? [{ key: 'admin:facturen', label: 'Facturen', Icon: Home }] : []}
      roleStatus={role.status} roleError={role.error} onRetryRole={role.retry} onPick={jest.fn()} onClose={jest.fn()} />;
  }
  try {
    await act(async () => root.render(<Menu />));
    expect(host.textContent).toContain('Acties laden');
    expect(host.querySelector('[data-testid="kiosk-new-action-groups"]')).toBeNull();
    expect(host.querySelector('input')).toBeNull();
    await act(async () => resolveRole({ data: { role: 'admin' } }));
    expect(host.querySelector('[data-testid="kiosk-category-quick"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-category-finance"]')).not.toBeNull();

    await act(async () => window.dispatchEvent(new Event('kiosk-employee-changed')));
    expect(host.querySelector('[role="alert"]').textContent).toContain('Toegangsrechten konden niet worden geladen');
    expect(host.querySelector('[data-testid="kiosk-category-finance"]')).toBeNull();
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Opnieuw proberen').click());
    expect(host.querySelector('[data-testid="kiosk-category-finance"]')).not.toBeNull();
    expect(get).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  }
});
