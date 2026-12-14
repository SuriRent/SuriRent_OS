import { act } from 'react';
import { createRoot } from 'react-dom/client';
import Locations from './Locations';
import { useApiSWR } from '../../../lib/swr';
import { ModalHostContext } from '../../../components/KeyboardSafeModal';

jest.mock('../../../lib/swr', () => ({ useApiSWR: jest.fn() }));

const locations = Array.from({ length: 10 }, (_, index) => ({
  id: `loc-${index + 1}`,
  name: `Locatie ${index + 1}`,
  address: `Straat ${index + 1}`,
  apartments_total: index % 2 === 0 ? 2 : 0,
  apartments_occupied: index % 2 === 0 ? 1 : 0,
}));

function setValue(input, value) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('locations in the desktop kiosk popup', () => {
  let host;
  let root;
  let modalHost;
  let previousAct;
  let previousWidth;

  beforeEach(() => {
    previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
    previousWidth = window.innerWidth;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    window.innerWidth = 1280;
    host = document.createElement('div');
    document.body.appendChild(host);
    modalHost = document.createElement('div');
    document.body.appendChild(modalHost);
    root = createRoot(host);
    useApiSWR.mockImplementation((key) => ({
      data: key === '/locations' ? locations : [], mutate: jest.fn(), isLoading: false,
    }));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    modalHost.remove();
    window.innerWidth = previousWidth;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
    jest.clearAllMocks();
  });

  test('paginates, searches and filters the locations table', async () => {
    await act(async () => root.render(<Locations embedded desktopPopup />));
    const table = () => host.querySelector('[data-testid="kiosk-locations-table"]');
    expect(table().querySelectorAll('[data-testid^="loc-row-"]')).toHaveLength(8);
    expect(table().textContent).toContain('Locatie 1');
    expect(table().textContent).not.toContain('Locatie 10');
    await act(async () => host.querySelector('[aria-label="Pagina 2"]').click());
    expect(table().textContent).toContain('Locatie 10');
    await act(async () => host.querySelector('[data-testid="loc-filter-active"]').click());
    expect(table().querySelectorAll('[data-testid^="loc-row-"]')).toHaveLength(5);
    expect(table().textContent).not.toContain('Locatie 10');
    await act(async () => setValue(host.querySelector('[data-testid="loc-search"]'), 'Straat 9'));
    expect(table().querySelectorAll('[data-testid^="loc-row-"]')).toHaveLength(1);
    expect(table().textContent).toContain('Locatie 9');
    await act(async () => setValue(host.querySelector('[data-testid="loc-search"]'), 'bestaat niet'));
    expect(host.querySelector('[data-testid="loc-empty"]')).not.toBeNull();
  });

  test('keeps new location and detail actions available', async () => {
    await act(async () => root.render(<Locations embedded desktopPopup />));
    await act(async () => host.querySelector('[data-testid="loc-row-loc-1"]').click());
    expect(host.querySelector('[data-testid="loc-detail-page"]').textContent).toContain('Locatie 1');
    await act(async () => host.querySelector('[data-testid="loc-detail-back"]').click());
    await act(async () => host.querySelector('[data-testid="loc-new-btn"]').click());
    expect(document.querySelector('[data-testid="loc-name"]')).not.toBeNull();
  });

  test('opens the new location form as a desktop popup above the location overview', async () => {
    await act(async () => root.render(
      <ModalHostContext.Provider value={modalHost}><Locations embedded desktopPopup /></ModalHostContext.Provider>
    ));
    await act(async () => host.querySelector('[data-testid="loc-new-btn"]').click());
    const modal = document.querySelector('[data-testid="loc-form-modal"]');
    expect(modal.parentElement).toBe(document.body);
    expect(modalHost.querySelector('[data-testid="loc-form-modal"]')).toBeNull();
    expect(modal.querySelector('[data-testid="loc-name"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-locations-table"]')).not.toBeNull();
    await act(async () => modal.querySelector('[data-testid="loc-form-close"]').click());
    expect(document.querySelector('[data-testid="loc-form-modal"]')).toBeNull();
  });

  test('keeps the existing hosted form on mobile', async () => {
    window.innerWidth = 375;
    await act(async () => root.render(
      <ModalHostContext.Provider value={modalHost}><Locations embedded desktopPopup /></ModalHostContext.Provider>
    ));
    await act(async () => window.dispatchEvent(new CustomEvent('kiosk-loc-new')));
    expect(modalHost.querySelector('[data-testid="loc-form-modal"]')).not.toBeNull();
  });

  test('preserves the mobile popup layout', async () => {
    await act(async () => root.render(<Locations embedded desktopPopup />));
    expect(host.querySelector('[data-testid="kiosk-locations-table"]')).not.toBeNull();
    await act(async () => {
      window.innerWidth = 375;
      window.dispatchEvent(new Event('resize'));
    });
    expect(host.querySelector('[data-testid="kiosk-locations-table"]')).toBeNull();
    expect(host.querySelector('[data-testid="loc-list-panel"]')).not.toBeNull();
  });

  test('shows a loading failure rather than an empty table', async () => {
    useApiSWR.mockImplementation((key) => key === '/locations'
      ? { error: new Error('Locaties niet bereikbaar'), mutate: jest.fn(), isLoading: false }
      : { data: [], mutate: jest.fn(), isLoading: false });
    await act(async () => root.render(<Locations embedded desktopPopup />));
    expect(host.querySelector('[role="alert"]').textContent).toContain('Locaties niet bereikbaar');
    expect(host.querySelector('[data-testid="loc-empty"]')).toBeNull();
  });
});
