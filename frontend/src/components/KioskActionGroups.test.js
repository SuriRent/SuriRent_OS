import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import KioskActionGroups from './KioskActionGroups';

test('shows the tenant and apartment hub under Beheer and hides the separate finance category', async () => {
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
        adminTiles={[{ key: 'admin:portfolio', label: 'Huurders & appartementen', Icon: () => null }]}
        onPick={onPick} selectedId={selectedId} onSelectCategory={setSelectedId} centralFinanceHub />;
    };
    await act(async () => root.render(<Harness />));
    expect(host.querySelector('[data-testid="kiosk-category-finance"]')).toBeNull();
    const hubOverview = host.querySelector('[data-testid="kiosk-overview-admin-portfolio"]');
    expect(hubOverview).not.toBeNull();
    await act(async () => hubOverview.click());
    expect(onPick).toHaveBeenCalledWith('admin:portfolio');
    const management = host.querySelector('[data-testid="kiosk-category-management"]');
    expect(management).not.toBeNull();
    await act(async () => management.click());
    expect(host.querySelector('[data-testid="kiosk-new-tile-admin-portfolio"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
