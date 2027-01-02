import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import KioskActionGroups from './KioskActionGroups';

test('keeps finance out of the action menu and exposes tenant and apartment management directly', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    const onPick = jest.fn();
    const Harness = () => {
      const [selectedId, setSelectedId] = useState(null);
      return <KioskActionGroups
        tiles={[{ key: 'admin:facturen', label: 'Facturen', Icon: () => null }]}
        adminTiles={[
          { key: 'admin:huurders', label: 'Huurders', Icon: () => null },
          { key: 'admin:appartementen', label: 'Appartementen', Icon: () => null },
        ]}
        onPick={onPick} selectedId={selectedId} onSelectCategory={setSelectedId} centralFinanceHub />;
    };
    await act(async () => root.render(<Harness />));
    expect(host.querySelector('[data-testid="kiosk-category-finance"]')).toBeNull();
    expect(host.querySelector('[data-testid="kiosk-overview-admin-portfolio"]')).toBeNull();
    const management = host.querySelector('[data-testid="kiosk-category-management"]');
    expect(management).not.toBeNull();
    await act(async () => management.click());
    expect(host.querySelector('[data-testid="kiosk-new-tile-admin-huurders"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-new-tile-admin-appartementen"]')).not.toBeNull();
    await act(async () => host.querySelector('[data-testid="kiosk-new-tile-admin-huurders"]').click());
    expect(onPick).toHaveBeenCalledWith('admin:huurders');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
