import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../../../lib/api';
import { KioskAdminPopup } from '../../../components/KioskAdminPopup';
import { ModalHostContext } from '../../../components/KeyboardSafeModal';
import Maintenance from './Maintenance';

const mockRefetch = jest.fn().mockResolvedValue(undefined);
let mockItems = [];
let mockApartments = [];
let mockError;
let mockDeepLink;
jest.mock('../../../lib/swr', () => ({
  useApiSWR: (url) => ({ data: url === '/maintenance' ? mockItems : mockApartments, error: url === '/maintenance' ? mockError : null, mutate: mockRefetch }),
}));
jest.mock('../../../lib/deep-link', () => ({
  useDeepLink: (_, callback) => { mockDeepLink = callback; },
  flashElement: jest.fn(),
}));
jest.mock('../../../components/KioskFx', () => ({
  KioskFxCtx: require('react').createContext(false),
  FxEmpty: ({ text }) => <p>{text}</p>,
  FxRow: ({ testId, title, actions }) => <div data-testid={testId}>{title}{actions}</div>,
  FxIconBtn: ({ children, onClick, testId }) => <button data-testid={testId} onClick={onClick}>{children}</button>,
}));
jest.mock('../../../lib/use-visual-viewport-position', () => () => {});

const tickets = [
  ...Array.from({ length: 10 }, (_, index) => ({
    id: `a${index}`, apartment_id: 'a', apartment_number: 'A1', title: `Kraan ${index}`,
    status: index === 8 ? 'done' : 'open', priority: 'medium', description: 'Keuken',
    created_at: '2026-12-01T12:00:00Z', cost: 0, currency: 'SRD',
  })),
  ...Array.from({ length: 8 }, (_, index) => ({
    id: `b${index}`, apartment_id: `b${index}`, apartment_number: `B${index}`,
    title: 'Reparatie', status: 'in_progress', priority: 'high', created_at: '2026-12-01T12:00:00Z',
  })),
];
const apartments = [{ id: 'a', number: 'A1', tenant_name: 'Ada' }];

beforeEach(() => { mockItems = tickets; mockApartments = apartments; mockError = null; });

test('desktop opent een apart ticketvenster en behoudt het overzicht', async () => {
  const width = window.innerWidth;
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  const host = document.createElement('div');
  const modalHost = document.createElement('div');
  document.body.append(host, modalHost);
  const root = createRoot(host);
  const post = jest.spyOn(api, 'post').mockResolvedValue({ data: { id: 'new-ticket' } });
  try {
    await act(async () => root.render(<ModalHostContext.Provider value={modalHost}><Maintenance embedded /></ModalHostContext.Provider>));
    await act(async () => host.querySelector('[data-testid="maint-new-btn"]').click());
    const modal = document.querySelector('[data-testid="maint-modal"]');
    expect(modal.parentElement).toBe(document.body);
    expect(modalHost.querySelector('[data-testid="maint-modal"]')).toBeNull();
    expect(host.querySelector('[data-testid="kiosk-maint-table"]')).not.toBeNull();
    expect(modal.querySelector('[data-testid="maint-save"]').disabled).toBe(true);
    await act(async () => {
      const apartment = modal.querySelector('[data-testid="maint-apt"]');
      apartment.value = 'a';
      apartment.dispatchEvent(new Event('change', { bubbles: true }));
      const title = modal.querySelector('[data-testid="maint-title"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(title, 'Lekkende kraan');
      title.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => modal.querySelector('[data-testid="maint-save"]').click());
    expect(post).toHaveBeenCalledWith('/maintenance', expect.objectContaining({ apartment_id: 'a', title: 'Lekkende kraan' }));
    expect(document.querySelector('[data-testid="maint-modal"]')).toBeNull();
    expect(mockRefetch).toHaveBeenCalled();
    await act(async () => host.querySelector('[data-testid="maint-new-btn"]').click());
    await act(async () => document.querySelector('[data-testid="maint-modal"] [aria-label="Sluiten"]').click());
    expect(document.querySelector('[data-testid="maint-modal"]')).toBeNull();
    expect(host.querySelector('[data-testid="kiosk-maint-table"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    post.mockRestore();
    host.remove();
    modalHost.remove();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('desktop groups by apartment, searches tickets and keeps ticket actions in details', async () => {
  const width = window.innerWidth;
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  const post = jest.spyOn(api, 'post').mockResolvedValue({});
  const remove = jest.spyOn(api, 'delete').mockRejectedValue(new Error('Verwijderen mislukt'));
  const onClose = jest.fn();
  const Shell = ({ children, headerAction }) => <div><header>{headerAction || <button onClick={onClose}>Sluiten</button>}</header>{children}</div>;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const click = async (id) => act(async () => host.querySelector(`[data-testid="${id}"]`).click());
  try {
    await act(async () => root.render(<KioskAdminPopup id="onderhoud" Shell={Shell} onClose={onClose} />));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(host.querySelectorAll('[data-testid^="maint-apartment-"]')).toHaveLength(8);
    await act(async () => host.querySelector('[aria-label="Pagina 2"]').click());
    expect(host.querySelectorAll('[data-testid^="maint-apartment-"]')).toHaveLength(1);
    const search = host.querySelector('[data-testid="maint-search"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'Kraan 8');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelectorAll('[data-testid^="maint-apartment-"]')).toHaveLength(1);
    await click('maint-open-apartment:a');
    expect(host.querySelector('header [data-testid="kiosk-maint-detail-back"]')).not.toBeNull();
    expect(host.querySelectorAll('[data-testid^="maint-card-"]')).toHaveLength(8);
    expect(host.querySelector('[data-testid="kiosk-maint-detail-table"] tbody tr').textContent).toContain('Kraan 8');
    await click('maint-actions-a8');
    await click('maint-reopen-a8');
    expect(post).toHaveBeenCalledWith('/maintenance/a8/status', { status: 'open' });
    await click('maint-delete-a8');
    expect(host.querySelector('[data-testid="embed-confirm"]')).not.toBeNull();
    await click('embed-confirm-ok');
    expect(remove).toHaveBeenCalledWith('/maintenance/a8');
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    await act(async () => host.querySelector('[aria-label="Pagina 2"]').click());
    expect(host.querySelectorAll('[data-testid^="maint-card-"]')).toHaveLength(2);
    await click('kiosk-maint-detail-back');
    expect(host.querySelector('[data-testid="kiosk-maint-table"]')).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    post.mockRestore(); remove.mockRestore();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('mobile embedded maintenance keeps the ticket list', async () => {
  const width = window.innerWidth;
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 400 });
  const host = document.createElement('div');
  const modalHost = document.createElement('div');
  document.body.append(host, modalHost);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ModalHostContext.Provider value={modalHost}><Maintenance embedded /></ModalHostContext.Provider>));
    expect(host.querySelector('[data-testid="maint-card-a0"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-maint-table"]')).toBeNull();
    expect(host.querySelector('[data-testid="maint-start-a0"]')).not.toBeNull();
    await act(async () => window.dispatchEvent(new Event('kiosk-maint-new')));
    expect(modalHost.querySelector('[data-testid="maint-modal"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    modalHost.remove();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('desktop deep links open the right page and loading errors are visible', async () => {
  const width = window.innerWidth;
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Maintenance embedded />));
    await act(async () => mockDeepLink('a9'));
    expect(host.querySelector('[data-testid="maint-card-a9"]')).not.toBeNull();
    expect(host.querySelector('[aria-label="Pagina 2"]').getAttribute('aria-current')).toBe('page');
    mockError = new Error('Laden mislukt');
    await act(async () => root.render(<Maintenance embedded />));
    expect(host.querySelector('[role="alert"]').textContent).toContain('Laden mislukt');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
