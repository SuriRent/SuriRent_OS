import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Apartments } from './AdminDashboard';
import { KioskFxCtx } from '../../components/KioskFx';
import { ModalHostContext } from '../../components/KeyboardSafeModal';
import { api } from '../../lib/api';
import { useApiSWR } from '../../lib/swr';

jest.mock('../../lib/swr', () => ({ useApiSWR: jest.fn(), usePrefetchAdmin: jest.fn() }));
jest.mock('react-router-dom', () => ({
  useNavigate: () => jest.fn(),
  useLocation: () => ({ pathname: '/kiosk' }),
  useParams: () => ({}),
  Link: ({ children }) => children,
}));

const apartments = Array.from({ length: 10 }, (_, index) => ({
  id: `apt-${index + 1}`,
  number: `Huis ${index + 1}`,
  address: `Straat ${index + 1}`,
  rent_amount: 1250,
  currency: 'SRD',
  status: index % 2 === 0 ? 'occupied' : 'vacant',
  tenant_id: index % 2 === 0 ? `tenant-${index + 1}` : null,
  tenant_name: index % 2 === 0 ? `Huurder ${index + 1}` : null,
}));

function setValue(input, value) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('apartments in the desktop kiosk popup', () => {
  let host;
  let root;
  let previousAct;
  let previousWidth;
  let previousMatchMedia;

  beforeEach(() => {
    previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
    previousWidth = window.innerWidth;
    previousMatchMedia = window.matchMedia;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    window.innerWidth = 1280;
    window.matchMedia = (query) => ({ matches: window.innerWidth >= Number(query.match(/\d+/)?.[0] || 0) });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    useApiSWR.mockImplementation((key) => ({
      data: key === '/apartments' ? apartments : [{ id: 'existing', name: 'Bestaande huurder' }],
      mutate: jest.fn(), isLoading: false,
    }));
    jest.spyOn(api, 'get').mockResolvedValue({ data: [] });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    window.innerWidth = previousWidth;
    window.matchMedia = previousMatchMedia;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  const renderPage = (props = {}) => root.render(
    <KioskFxCtx.Provider value><Apartments embedded desktopPopup {...props} /></KioskFxCtx.Provider>
  );

  test('paginates, searches and filters apartments', async () => {
    await act(async () => renderPage());
    const table = () => host.querySelector('[data-testid="kiosk-apartments-table"]');
    expect(table().querySelectorAll('[data-testid^="apt-row-"]')).toHaveLength(8);
    expect(table().textContent).not.toContain('Huis 10');
    await act(async () => host.querySelector('[aria-label="Pagina 2"]').click());
    expect(table().textContent).toContain('Huis 10');
    await act(async () => host.querySelector('[data-testid="apt-filter-occupied"]').click());
    expect(table().querySelectorAll('[data-testid^="apt-row-"]')).toHaveLength(5);
    expect(table().textContent).not.toContain('Huis 10');
    await act(async () => setValue(host.querySelector('[data-testid="apt-search"]'), 'Huurder 9'));
    expect(table().querySelectorAll('[data-testid^="apt-row-"]')).toHaveLength(1);
    expect(table().textContent).toContain('Huis 9');
    await act(async () => setValue(host.querySelector('[data-testid="apt-search"]'), 'bestaat niet'));
    expect(host.querySelector('[data-testid="apts-empty"]')).not.toBeNull();
  });

  test('shows expected monthly rent for all occupied apartments by currency, independent of filters', async () => {
    const entries = [
      { ...apartments[0], rent_amount: 100.15, currency: 'SRD' },
      { ...apartments[2], rent_amount: 200.20, currency: 'srd' },
      { ...apartments[4], rent_amount: 50, currency: 'USD' },
      { ...apartments[1], rent_amount: 9000, currency: 'EUR' },
      ...apartments.slice(6),
    ];
    useApiSWR.mockImplementation((key) => ({
      data: key === '/apartments' ? entries : [], mutate: jest.fn(), isLoading: false,
    }));
    await act(async () => renderPage());
    const total = () => host.querySelector('[data-testid="apt-rental-total"]').textContent;
    expect(total()).toContain('Verwachte huur per maand');
    expect(total()).toContain('SRD 2.800,35');
    expect(total()).toContain('USD 50,00');
    expect(total()).not.toContain('EUR');
    await act(async () => host.querySelector('[data-testid="apt-filter-vacant"]').click());
    await act(async () => setValue(host.querySelector('[data-testid="apt-search"]'), 'Huis 2'));
    expect(total()).toContain('SRD 2.800,35');
    expect(total()).toContain('USD 50,00');
  });

  test('does not present an incomplete total as income', async () => {
    useApiSWR.mockImplementation((key) => ({
      data: key === '/apartments' ? [{ ...apartments[0], rent_amount: null }] : [],
      mutate: jest.fn(), isLoading: false,
    }));
    await act(async () => renderPage());
    expect(host.querySelector('[data-testid="apt-rental-total"]').textContent).toContain('Niet beschikbaar');
  });

  test('retains detail, existing tenant assignment and creation', async () => {
    await act(async () => renderPage());
    await act(async () => host.querySelector('[data-testid="apt-row-apt-2"]').click());
    expect(host.querySelector('[data-testid="apt-detail-page"]').textContent).toContain('Huis 2');
    await act(async () => host.querySelector('[data-testid="apt-detail-assign"]').click());
    expect(host.querySelector('[data-testid="assign-existing"]').textContent).toContain('Bestaande huurder');
    await act(async () => host.querySelector('[data-testid="assign-existing"]').parentElement.previousElementSibling.querySelector('button').click());
    await act(async () => host.querySelector('[data-testid="apt-detail-back"]').click());
    await act(async () => host.querySelector('[data-testid="apt-new-btn"]').click());
    expect(document.querySelector('[data-testid="apt-number"]')).not.toBeNull();
  });

  test('keeps a focused apartment detail open while apartment data loads', async () => {
    let loading = true;
    useApiSWR.mockImplementation((key) => ({
      data: loading ? undefined : key === '/apartments' ? apartments : [],
      mutate: jest.fn(), isLoading: loading,
    }));
    const focusEntity = { type: 'apartment', id: 'apt-1' };
    const consumed = jest.fn();
    await act(async () => renderPage({ focusEntity, onFocusEntityConsumed: consumed }));
    expect(host.querySelector('[data-testid="apt-detail-skeleton"]')).not.toBeNull();
    expect(consumed).toHaveBeenCalledTimes(1);

    loading = false;
    await act(async () => renderPage({ focusEntity, onFocusEntityConsumed: consumed }));
    expect(host.querySelector('[data-testid="apt-detail-page"]').textContent).toContain('Huis 1');
  });

  test('opens the compact edit form directly for a focused apartment', async () => {
    const consumed = jest.fn();
    const onEditOnlyClose = jest.fn();
    await act(async () => renderPage({
      focusEntity: { type: 'apartment-edit', id: 'apt-1', record: apartments[0] },
      onFocusEntityConsumed: consumed,
      editOnly: true,
      onEditOnlyClose,
    }));
    const modal = document.querySelector('[data-testid="apartment-modal"]');
    expect(modal).not.toBeNull();
    expect(modal.querySelector('[data-testid="apt-number"]').value).toBe('Huis 1');
    expect(modal.querySelector('[data-testid="apt-number"]').className).toContain('h-10');
    expect(modal.querySelector('[data-testid="apt-nfc-field"]')).toBeNull();
    expect(host.querySelector('[data-testid="apt-detail-page"]')).toBeNull();
    expect(host.querySelector('[data-testid="apartments-page"]')).toBeNull();
    expect(consumed).toHaveBeenCalledTimes(1);
    await act(async () => modal.querySelector('[aria-label="Sluiten"]').click());
    expect(onEditOnlyClose).toHaveBeenCalledTimes(1);
  });

  test('shows the dossier apartment edit form without waiting for management lists', async () => {
    useApiSWR.mockReturnValue({ data: undefined, mutate: jest.fn(), isLoading: true });
    await act(async () => renderPage({
      focusEntity: { type: 'apartment-edit', id: 'apt-1', record: apartments[0] },
      editOnly: true,
    }));
    const modal = document.querySelector('[data-testid="apartment-modal"]');
    expect(modal.querySelector('[data-testid="apt-number"]').value).toBe('Huis 1');
    expect(host.querySelector('[role="status"]')).toBeNull();
  });

  test('opens the new apartment form above the desktop overview', async () => {
    const modalHost = document.createElement('div');
    document.body.appendChild(modalHost);
    await act(async () => root.render(
      <ModalHostContext.Provider value={modalHost}><KioskFxCtx.Provider value><Apartments embedded desktopPopup /></KioskFxCtx.Provider></ModalHostContext.Provider>
    ));
    await act(async () => host.querySelector('[data-testid="apt-new-btn"]').click());
    const modal = document.querySelector('[data-testid="apartment-modal"]');
    expect(modal.parentElement).toBe(document.body);
    expect(modal.querySelector('[data-testid="apt-number"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-apartments-table"]')).not.toBeNull();
    await act(async () => modal.querySelector('button').click());
    expect(document.querySelector('[data-testid="apartment-modal"]')).toBeNull();
    modalHost.remove();
  });

  test('keeps the hosted new apartment form on mobile', async () => {
    window.innerWidth = 375;
    const modalHost = document.createElement('div');
    document.body.appendChild(modalHost);
    await act(async () => root.render(
      <ModalHostContext.Provider value={modalHost}><KioskFxCtx.Provider value><Apartments embedded desktopPopup /></KioskFxCtx.Provider></ModalHostContext.Provider>
    ));
    await act(async () => window.dispatchEvent(new CustomEvent('kiosk-apt-new')));
    expect(modalHost.querySelector('[data-testid="apartment-modal"]')).not.toBeNull();
    await act(async () => modalHost.querySelector('.ksm-header button').click());
    modalHost.remove();
  });

  test('keeps the existing mobile popup on resize', async () => {
    await act(async () => renderPage());
    expect(host.querySelector('[data-testid="kiosk-apartments-table"]')).not.toBeNull();
    await act(async () => {
      window.innerWidth = 375;
      window.dispatchEvent(new Event('resize'));
    });
    expect(host.querySelector('[data-testid="kiosk-apartments-table"]')).toBeNull();
    expect(host.querySelector('[data-testid="apt-list-panel"]')).not.toBeNull();
  });

  test('shows an apartment loading failure instead of an empty table', async () => {
    useApiSWR.mockImplementation((key) => key === '/apartments'
      ? { error: new Error('Appartementen niet bereikbaar'), mutate: jest.fn(), isLoading: false }
      : { data: [], mutate: jest.fn(), isLoading: false });
    await act(async () => renderPage());
    expect(host.querySelector('[role="alert"]').textContent).toContain('Appartementen niet bereikbaar');
    expect(host.querySelector('[data-testid="apts-empty"]')).toBeNull();
  });
});
