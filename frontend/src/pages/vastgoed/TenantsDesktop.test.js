import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Tenants } from './AdminDashboard';
import { KioskFxCtx } from '../../components/KioskFx';
import { ModalHostContext } from '../../components/KeyboardSafeModal';
import { api } from '../../lib/api';
import { useApiSWR } from '../../lib/swr';
import { usePagedList } from '../../lib/use-paged-list';

jest.mock('../../lib/swr', () => ({ useApiSWR: jest.fn(), usePrefetchAdmin: jest.fn() }));
jest.mock('../../lib/use-paged-list', () => ({
  usePagedList: jest.fn(),
  useDebounced: (value) => value,
  LoadMoreSentinel: () => null,
}));
jest.mock('../../components/TenantMoveOut', () => ({
  TenantMoveOutModal: () => null,
  ArchivedTenants: () => <div data-testid="archived-tenants-list">Archief</div>,
}));
jest.mock('react-router-dom', () => ({
  useNavigate: () => jest.fn(),
  useLocation: () => ({ pathname: '/kiosk' }),
  useParams: () => ({}),
  Link: ({ children }) => children,
}));

const tenants = Array.from({ length: 33 }, (_, index) => ({
  id: `tenant-${index + 1}`,
  name: `Huurder ${index + 1}`,
  apartment_number: index % 2 === 0 ? `Huis ${index + 1}` : '',
  phone: `123${index + 1}`,
  rent_amount: 1250,
  currency: 'SRD',
  avatar_url: index === 0 ? '/api/landing/asset/portrait-1' : '',
  id_photo_url: index === 1 ? '/api/landing/asset/id-card-2' : '',
}));
const refresh = jest.fn().mockResolvedValue(undefined);

function setValue(input, value) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('tenants in the desktop kiosk popup', () => {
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
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    jest.spyOn(window, 'scrollTo').mockImplementation(() => {});
    jest.spyOn(api, 'get').mockResolvedValue({ data: [] });
    usePagedList.mockReturnValue({
      items: tenants.slice(0, 25), summary: { counts: { all: 33, with_apt: 17, without_apt: 16 } },
      refetch: refresh, loading: false, hasMore: false,
    });
    useApiSWR.mockImplementation((key) => {
      if (!key || !key.startsWith('/tenants/paged?')) return { data: [], mutate: refresh, isLoading: false };
      const params = new URLSearchParams(key.split('?')[1]);
      const search = params.get('q').toLowerCase();
      const searched = tenants.filter((tenant) => tenant.name.toLowerCase().includes(search));
      const counts = {
        all: searched.length,
        with_apt: searched.filter((tenant) => tenant.apartment_number).length,
        without_apt: searched.filter((tenant) => !tenant.apartment_number).length,
        archived: 2,
      };
      const filter = params.get('filter');
      const filtered = searched.filter((tenant) => filter === 'all' || (filter === 'with_apt' ? tenant.apartment_number : !tenant.apartment_number));
      const offset = Number(params.get('offset'));
      const limit = Number(params.get('limit'));
      return {
        data: { items: filtered.slice(offset, offset + limit), total: filtered.length, summary: { counts } },
        mutate: refresh, isLoading: false,
      };
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    window.innerWidth = previousWidth;
    if (previousMatchMedia) window.matchMedia = previousMatchMedia;
    else delete window.matchMedia;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  const renderPage = () => root.render(<KioskFxCtx.Provider value><Tenants embedded desktopPopup /></KioskFxCtx.Provider>);

  test('shows the tenant portrait and initials when no portrait is available', async () => {
    await act(async () => renderPage());
    const first = host.querySelector('[data-testid="tenant-row-tenant-1"]');
    const second = host.querySelector('[data-testid="tenant-row-tenant-2"]');
    expect(first.querySelector('img').getAttribute('src')).toBe('/api/landing/asset/portrait-1');
    expect(second.querySelector('img')).toBeNull();
    expect(second.textContent).toContain('H2');
  });

  test('requests numbered pages beyond the first server page and resets on filter or search', async () => {
    await act(async () => renderPage());
    const table = () => host.querySelector('[data-testid="kiosk-tenants-table"]');
    expect(table().querySelectorAll('[data-testid^="tenant-row-"]')).toHaveLength(8);
    await act(async () => host.querySelector('[aria-label="Pagina 3"]').click());
    await act(async () => host.querySelector('[aria-label="Pagina 5"]').click());
    expect(table().textContent).toContain('Huurder 33');
    expect(table().querySelectorAll('[data-testid^="tenant-row-"]')).toHaveLength(1);
    await act(async () => host.querySelector('[data-testid="tenant-filter-without_apt"]').click());
    expect(table().querySelectorAll('[data-testid^="tenant-row-"]')).toHaveLength(8);
    expect(table().textContent).toContain('Huurder 2');
    await act(async () => setValue(host.querySelector('[data-testid="tenant-search"]'), 'Huurder 20'));
    expect(table().querySelectorAll('[data-testid^="tenant-row-"]')).toHaveLength(1);
    expect(table().textContent).toContain('Huurder 20');
    await act(async () => setValue(host.querySelector('[data-testid="tenant-search"]'), 'onbekend'));
    expect(host.querySelector('[data-testid="tenants-empty"]')).not.toBeNull();
  });

  test('keeps details, deletion confirmation, archive and new tenant actions available', async () => {
    await act(async () => renderPage());
    expect(host.querySelector('[data-testid="tenant-poster-tenant-1"]')).toBeNull();
    expect(host.querySelector('[data-testid="tenant-pin-tenant-1"]')).not.toBeNull();
    await act(async () => host.querySelector('[data-testid="tenant-delete-tenant-1"]').click());
    const confirmation = document.querySelector('[data-testid="tenant-delete-modal"]');
    expect(confirmation.textContent).toContain('Huurder 1');
    expect(confirmation.textContent).toContain('Huis 1');
    await act(async () => document.querySelector('[data-testid="tenant-delete-cancel"]').click());
    await act(async () => host.querySelector('[data-testid="tenant-row-tenant-1"]').click());
    expect(host.querySelector('[data-testid="tenant-detail-page"]').textContent).toContain('Huurder 1');
    expect(host.querySelector('[data-testid="tenant-detail-move-out"]')).toBeNull();
    expect(host.querySelector('[data-testid="tenant-detail-edit"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="tenant-notes-card"]')).toBeNull();
    expect(api.get).not.toHaveBeenCalledWith('/tenants/tenant-1/notes');
    await act(async () => host.querySelector('[data-testid="tenant-detail-back"]').click());
    await act(async () => host.querySelector('[data-testid="tenant-filter-archived"]').click());
    expect(host.querySelector('[data-testid="archived-tenants-list"]')).not.toBeNull();
    await act(async () => host.querySelector('[data-testid="tenant-new-btn"]').click());
    expect(document.querySelector('[data-testid="tenant-name"]')).not.toBeNull();
  });

  test('keyboard activation opens the card but not when an action receives a key', async () => {
    await act(async () => renderPage());
    const row = host.querySelector('[data-testid="tenant-row-tenant-1"]');
    const action = host.querySelector('[data-testid="tenant-pin-tenant-1"]');
    await act(async () => action.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(host.querySelector('[data-testid="tenant-detail-page"]')).toBeNull();
    await act(async () => row.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })));
    expect(host.querySelector('[data-testid="tenant-detail-page"]')).not.toBeNull();
  });

  test('opens the new tenant form above the desktop overview', async () => {
    const modalHost = document.createElement('div');
    document.body.appendChild(modalHost);
    await act(async () => root.render(
      <ModalHostContext.Provider value={modalHost}><KioskFxCtx.Provider value><Tenants embedded desktopPopup /></KioskFxCtx.Provider></ModalHostContext.Provider>
    ));
    await act(async () => host.querySelector('[data-testid="tenant-new-btn"]').click());
    const modal = document.querySelector('[data-testid="tenant-modal"]');
    expect(modal.parentElement).toBe(document.body);
    expect(modal.querySelector('[data-testid="tenant-name"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-tenants-table"]')).not.toBeNull();
    await act(async () => modal.querySelector('.ksm-header button').click());
    expect(document.querySelector('[data-testid="tenant-modal"]')).toBeNull();
    modalHost.remove();
  });

  test('opens a focused tenant edit form without the management page', async () => {
    window.matchMedia = jest.fn().mockReturnValue({ matches: true });
    const onFocusEntityConsumed = jest.fn();
    const onEditOnlyClose = jest.fn();
    await act(async () => root.render(
      <KioskFxCtx.Provider value><Tenants embedded desktopPopup editOnly
        focusEntity={{ type: 'tenant-edit', id: 'tenant-1', record: tenants[0] }}
        onFocusEntityConsumed={onFocusEntityConsumed} onEditOnlyClose={onEditOnlyClose} /></KioskFxCtx.Provider>
    ));
    const modal = document.querySelector('[data-testid="tenant-modal"]');
    expect(modal.querySelector('h3').textContent).toBe('Huurder bewerken');
    expect(modal.querySelector('[data-testid="tenant-name"]').value).toBe('Huurder 1');
    expect(host.querySelector('[data-testid="tenants-page"]')).toBeNull();
    expect(host.querySelector('[data-testid="tenant-detail-page"]')).toBeNull();
    expect(onFocusEntityConsumed).not.toHaveBeenCalled();
    await act(async () => modal.querySelector('.ksm-header button').click());
    expect(onFocusEntityConsumed).not.toHaveBeenCalled();
    expect(onEditOnlyClose).toHaveBeenCalledTimes(1);
  });

  test('keeps the hosted new tenant form on mobile', async () => {
    window.innerWidth = 375;
    const modalHost = document.createElement('div');
    document.body.appendChild(modalHost);
    await act(async () => root.render(
      <ModalHostContext.Provider value={modalHost}><KioskFxCtx.Provider value><Tenants embedded desktopPopup /></KioskFxCtx.Provider></ModalHostContext.Provider>
    ));
    await act(async () => window.dispatchEvent(new CustomEvent('kiosk-tenant-new')));
    expect(modalHost.querySelector('[data-testid="tenant-modal"]')).not.toBeNull();
    await act(async () => modalHost.querySelector('.ksm-header button').click());
    modalHost.remove();
  });

  test('retains the mobile list on resize', async () => {
    await act(async () => renderPage());
    await act(async () => {
      window.innerWidth = 375;
      window.dispatchEvent(new Event('resize'));
    });
    expect(host.querySelector('[data-testid="kiosk-tenants-table"]')).toBeNull();
    expect(host.querySelector('[data-testid="tenant-list-panel"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="tenant-poster-tenant-1"]')).toBeNull();
    expect(host.querySelector('[data-testid="tenant-pin-tenant-1"]')).not.toBeNull();
  });

  test('keeps kiosk tenant details without the notes tab', async () => {
    await act(async () => root.render(<KioskFxCtx.Provider value><Tenants kioskLayout /></KioskFxCtx.Provider>));
    await act(async () => host.querySelector('[data-testid="tenant-row-tenant-1"]').click());
    expect(host.querySelector('[data-testid="tenant-detail-page"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="tenant-detail-tab-documenten"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="tenant-detail-move-out"]')).toBeNull();
    expect(host.querySelector('[data-testid="tenant-detail-edit"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="tenant-detail-tab-notities"]')).toBeNull();
    expect(host.querySelector('[data-testid="tenant-notes-card"]')).toBeNull();
  });

  test('shows an error when the desktop page cannot load', async () => {
    useApiSWR.mockImplementation((key) => key?.startsWith('/tenants/paged?')
      ? { error: new Error('Huurders niet bereikbaar'), mutate: refresh, isLoading: false }
      : { data: [], mutate: refresh, isLoading: false });
    await act(async () => renderPage());
    expect(host.querySelector('[role="alert"]').textContent).toContain('Huurders niet bereikbaar');
    expect(host.querySelector('[data-testid="tenants-empty"]')).toBeNull();
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Huurders opnieuw ophalen').click());
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  test('keeps the confirmation open and shows an error when deletion fails', async () => {
    jest.spyOn(api, 'delete').mockRejectedValue(new Error('Verwijderen mislukt'));
    await act(async () => renderPage());
    await act(async () => host.querySelector('[data-testid="tenant-delete-tenant-1"]').click());
    await act(async () => document.querySelector('[data-testid="tenant-delete-confirm"]').click());
    const confirmation = document.querySelector('[data-testid="tenant-delete-modal"]');
    expect(confirmation.querySelector('[role="alert"]').textContent).toContain('Verwijderen mislukt');
    expect(confirmation.querySelector('[data-testid="tenant-delete-confirm"]').disabled).toBe(false);
    expect(api.delete).toHaveBeenCalledWith('/tenants/tenant-1');
  });
});
