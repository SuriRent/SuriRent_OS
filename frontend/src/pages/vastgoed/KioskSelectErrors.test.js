import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { fetchKioskSelect, readKioskSelectCache } from '../../lib/kiosk-cache';
import { api } from '../../lib/api';
import { useApiSWR } from '../../lib/swr';
import { ApartmentSelect, KioskThemeCtx } from './KioskLayout';

jest.mock('react-router-dom', () => ({
  useNavigate: () => jest.fn(), useLocation: () => ({ pathname: '/kiosk' }),
  useParams: () => ({}), Link: ({ children }) => children,
}));
jest.mock('../../lib/branded-nav', () => ({
  ...jest.requireActual('../../lib/branded-nav'),
  useBrandedNavigate: () => mockNavigate,
}));
jest.mock('../../lib/auth', () => ({
  ...jest.requireActual('../../lib/auth'),
  useAuth: () => ({ activeCompany: null }),
}));
jest.mock('../../components/KioskLiveStatus', () => ({
  KioskLiveStatus: () => null, KioskSheetLiveActions: () => null, KioskHeaderLiveButtons: () => null,
}));
jest.mock('../../lib/kiosk-cache', () => ({
  prefetchKioskSelect: jest.fn(), readKioskSelectCache: jest.fn(), fetchKioskSelect: jest.fn(),
  clearKioskSelectCache: jest.fn(), invalidateKioskSelect: jest.fn(),
}));
jest.mock('../../lib/swr', () => ({ useApiSWR: jest.fn() }));
const mockNavigate = jest.fn();

test('beheerders kunnen de launcher vanuit de kiosk openen', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousMatchMedia = window.matchMedia;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia = () => ({ matches: false, addEventListener: jest.fn(), removeEventListener: jest.fn() });
  readKioskSelectCache.mockReturnValue({ apartments: [], locations: [] });
  fetchKioskSelect.mockResolvedValue({ apartments: [], locations: [] });
  useApiSWR.mockReturnValue({ mutate: jest.fn() });
  const get = jest.spyOn(api, 'get').mockImplementation(async (url) => ({
    data: url === '/billing/me/invoices' ? [] : { role: 'admin' },
  }));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const render = (isAdmin) => root.render(
    <KioskThemeCtx.Provider value={{ isUi: true, isAdmin }}>
      <ApartmentSelect selectedLocationId="__any__" onLocationSelectionChange={() => {}} onSelect={() => {}} />
    </KioskThemeCtx.Provider>
  );
  try {
    mockNavigate.mockClear();
    await act(async () => render(true));
    const button = host.querySelector('[data-testid="kiosk-header-launcher"]');
    expect(button).not.toBeNull();
    await act(async () => button.click());
    expect(mockNavigate).toHaveBeenCalledWith('/launcher');
    await act(async () => render(false));
    expect(host.querySelector('[data-testid="kiosk-header-launcher"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    window.matchMedia = previousMatchMedia;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('toont een verbindingsfout en ververst het overzicht na opnieuw proberen', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousMatchMedia = window.matchMedia;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia = () => ({ matches: true, addEventListener: jest.fn(), removeEventListener: jest.fn() });
  useApiSWR.mockReturnValue({ mutate: jest.fn() });
  readKioskSelectCache.mockReturnValue(null);
  fetchKioskSelect.mockRejectedValueOnce(new Error('Netwerkfout'))
    .mockResolvedValue({ apartments: [], locations: [] });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ApartmentSelect selectedLocationId="__any__"
      onLocationSelectionChange={() => {}} onSelect={() => {}} />));
    expect(host.querySelector('[role="alert"]').textContent).toContain('gegevens kunnen verouderd zijn');
    const retry = [...host.querySelectorAll('button')].find((button) => button.textContent === 'Opnieuw proberen');
    await act(async () => retry.click());
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(fetchKioskSelect).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    window.matchMedia = previousMatchMedia;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('beheerder kan een leeg of bezet appartement direct vanuit het overzicht beheren', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousMatchMedia = window.matchMedia;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia = () => ({ matches: false, addEventListener: jest.fn(), removeEventListener: jest.fn() });
  const selection = {
    apartments: [
      { id: 'vacant-1', number: '1' },
      { id: 'occupied-2', number: '2', tenant_id: 'tenant-2', tenant_name: 'Huurder 2', pay_status: 'paid' },
    ],
    locations: [],
  };
  readKioskSelectCache.mockReturnValue(selection);
  fetchKioskSelect.mockResolvedValue(selection);
  useApiSWR.mockReturnValue({ mutate: jest.fn() });
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { role: 'admin' } });
  const manageApartment = jest.fn();
  const select = jest.fn();
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(
      <KioskThemeCtx.Provider value={{ isUi: true }}>
        <ApartmentSelect selectedLocationId="__any__" hasAdminAccess
          onLocationSelectionChange={() => {}} onSelect={select} onManageApartment={manageApartment} />
      </KioskThemeCtx.Provider>
    ));
    expect(host.querySelector('[data-testid="apt-1-manage"]')).toBeNull();
    expect(host.querySelector('[data-testid="apt-2-manage"]')).toBeNull();
    expect(host.querySelector('[data-testid="kiosk-manage-apartments"]')).toBeNull();
    await act(async () => host.querySelector('[data-testid="apt-1-vacant"]').click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    await act(async () => document.querySelector('[data-testid="link-tenant-manage-apartment"]').click());
    expect(manageApartment).toHaveBeenCalledWith('vacant-1');
    expect(select).not.toHaveBeenCalled();
    await act(async () => document.querySelector('[data-testid="link-tenant-cancel"]').click());
    await act(async () => host.querySelector('[data-testid="apt-2"]').click());
    expect(select).toHaveBeenCalledWith(selection.apartments[1]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    window.matchMedia = previousMatchMedia;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('toont op desktop vijf appartementen naast elkaar en maximaal twee rijen per pagina', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousMatchMedia = window.matchMedia;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia = (query) => ({
    matches: query === '(min-width: 768px)', addEventListener: jest.fn(), removeEventListener: jest.fn(),
  });
  const selection = {
    apartments: Array.from({ length: 11 }, (_, index) => ({ id: `${index + 1}`, number: `${index + 1}` })),
    locations: [],
  };
  readKioskSelectCache.mockReturnValue(selection);
  fetchKioskSelect.mockResolvedValue(selection);
  useApiSWR.mockReturnValue({ mutate: jest.fn() });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(
      <KioskThemeCtx.Provider value={{ isUi: true }}>
        <ApartmentSelect selectedLocationId="__any__" onLocationSelectionChange={() => {}} onSelect={() => {}} />
      </KioskThemeCtx.Provider>
    ));
    const first = host.querySelector('[data-testid="apt-1-vacant"]');
    const grid = first.parentElement.parentElement;
    expect(grid.className).toContain('md:grid-cols-5');
    expect(grid.className).toContain('grid-rows-2');
    expect(grid.querySelectorAll('[data-testid$="-vacant"]')).toHaveLength(10);
    expect(host.querySelector('[data-testid="apt-11-vacant"]')).toBeNull();
    await act(async () => host.querySelector('[aria-label="Volgende pagina"]').click());
    expect(host.querySelector('[data-testid="apt-11-vacant"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="apt-1-vacant"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    window.matchMedia = previousMatchMedia;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('plaatst restschulden met het actuele aantal in de desktopheader en behoudt de mobiele ingang', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousMatchMedia = window.matchMedia;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia = () => ({ matches: true, addEventListener: jest.fn(), removeEventListener: jest.fn() });
  const refresh = jest.fn();
  const open = jest.fn();
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { role: 'admin' } });
  readKioskSelectCache.mockReturnValue({ apartments: [], locations: [] });
  fetchKioskSelect.mockResolvedValue({ apartments: [], locations: [] });
  useApiSWR.mockReturnValue({
    data: [{ outstanding_after_move_out: 50 }, { outstanding_after_move_out: '4' }, { outstanding_after_move_out: 0 }],
    mutate: refresh,
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const render = (hasAdminAccess = true) => root.render(<ApartmentSelect selectedLocationId="__any__"
    onLocationSelectionChange={() => {}} onSelect={() => {}} onOutstandingDebts={open}
    hasAdminAccess={hasAdminAccess} />);
  try {
    await act(async () => render());
    const header = host.querySelector('[data-testid="kiosk-desktop-header"]');
    const button = header.querySelector('[data-testid="kiosk-header-outstanding-debts"]');
    expect(button.getAttribute('aria-label')).toBe('Restschulden, 2 openstaand');
    expect(button.textContent).toContain('2');
    expect(button.className).toContain('hidden md:flex');
    const mobile = host.querySelector('[data-testid="kiosk-outstanding-debts"]');
    expect(mobile.parentElement.className).toContain('md:hidden');
    await act(async () => button.click());
    expect(open).toHaveBeenCalledTimes(1);
    await act(async () => window.dispatchEvent(new Event('surirent:live-change')));
    expect(refresh).toHaveBeenCalled();

    useApiSWR.mockReturnValue({ mutate: refresh });
    await act(async () => render());
    expect(header.querySelector('[data-testid="kiosk-header-outstanding-debts"]').getAttribute('aria-label'))
      .toBe('Restschulden, aantal wordt geladen');
    useApiSWR.mockReturnValue({ data: [], mutate: refresh });
    await act(async () => render());
    expect(header.querySelector('[data-testid="kiosk-header-outstanding-debts"]').getAttribute('aria-label'))
      .toBe('Restschulden, 0 openstaand');
    useApiSWR.mockReturnValue({ data: [], error: new Error('offline'), mutate: refresh });
    await act(async () => render());
    expect(header.querySelector('[data-testid="kiosk-header-outstanding-debts"]').getAttribute('aria-label'))
      .toBe('Restschulden, aantal niet beschikbaar');
    expect(header.querySelector('[data-testid="kiosk-header-outstanding-debts"]').textContent).toContain('!');

    await act(async () => render(false));
    expect(host.querySelector('[data-testid="kiosk-header-outstanding-debts"]')).toBeNull();
    expect(host.querySelector('[data-testid="kiosk-outstanding-debts"]')).toBeNull();
    expect(useApiSWR).toHaveBeenLastCalledWith(null, expect.any(Object));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    window.matchMedia = previousMatchMedia;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('toont de desktopingang ook bij de locatiekeuze en vraagt op mobiel geen teller op', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousMatchMedia = window.matchMedia;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia = () => ({ matches: false, addEventListener: jest.fn(), removeEventListener: jest.fn() });
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { role: 'staff' } });
  const selection = { apartments: [], locations: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] };
  readKioskSelectCache.mockReturnValue(selection);
  fetchKioskSelect.mockResolvedValue(selection);
  useApiSWR.mockReturnValue({ mutate: jest.fn() });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const chooseLocation = jest.fn();
  try {
    await act(async () => root.render(<ApartmentSelect selectedLocationId={null} hasAdminAccess
      onLocationSelectionChange={chooseLocation} onSelect={() => {}} onOutstandingDebts={() => {}} />));
    expect(host.querySelector('[data-testid="kiosk-desktop-header"] [data-testid="kiosk-header-outstanding-debts"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-outstanding-debts"]').parentElement.className).toContain('md:hidden');
    expect(useApiSWR).toHaveBeenLastCalledWith(null, expect.any(Object));
    await act(async () => host.querySelector('[data-testid="location-b"]').click());
    expect(chooseLocation).toHaveBeenCalledWith('b');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    window.matchMedia = previousMatchMedia;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
