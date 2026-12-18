import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../../../lib/api';
import { ModalHostContext } from '../../../components/KeyboardSafeModal';
import { KioskAdminPopup } from '../../../components/KioskAdminPopup';
import Deposits from './Deposits';

const mockRefetch = jest.fn().mockResolvedValue(undefined);
let mockDeposits;
let mockError;
let mockUser;
const mockTenants = [{ id: 'tenant-a', name: 'Ada', apartment_number: 'A1' }];

jest.mock('../../../lib/swr', () => ({
  useApiSWR: (url) => ({ data: url === '/deposits' ? mockDeposits : mockTenants, error: url === '/deposits' ? mockError : null, mutate: mockRefetch }),
}));
jest.mock('../../../lib/auth', () => ({ useAuth: () => ({ user: mockUser }) }));
jest.mock('../../../lib/use-visual-viewport-position', () => () => {});
jest.mock('../../../components/TenantMoveOut', () => ({
  TenantMoveOutModal: ({ tenant, onClose, portalToBody }) => <button data-testid="moveout-mock" data-portal={String(!!portalToBody)} onClick={onClose}>Restitutie {tenant.name}</button>,
}));
jest.mock('../../../components/KasgeldReceipt', () => ({
  DepositReceiptScreen: ({ onDone }) => <button onClick={onDone}>Bon sluiten</button>,
}));

beforeEach(() => {
  mockRefetch.mockClear();
  mockError = null;
  mockUser = { role: 'admin' };
  mockDeposits = [
    { id: 'one', tenant_id: 'tenant-a', tenant_name: 'Ada', apartment_number: 'A1', amount: 100, currency: 'SRD', status: 'held', receipt_no: 'BB-123', created_at: '2026-01-01' },
    { id: 'two', tenant_id: 'tenant-a', tenant_name: 'Ada', apartment_number: 'A1', amount: 50, currency: 'SRD', status: 'held', created_at: '2026-01-02' },
    { id: 'three', tenant_id: 'tenant-b', tenant_name: 'Bo', apartment_number: 'B2', amount: 20, currency: 'USD', status: 'refunded', refund_amount: 15, created_at: '2026-01-03' },
    ...Array.from({ length: 7 }, (_, index) => ({
      id: `other-${index}`, tenant_id: `other-${index}`, tenant_name: `Persoon ${index}`, apartment_number: `C${index}`,
      amount: 10, currency: 'EUR', status: 'held', created_at: '2026-01-04',
    })),
  ];
});

test('beheerder kan een oude borg na bevestiging uitsluiten en weer meetellen', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const put = jest.spyOn(api, 'put')
    .mockResolvedValueOnce({ data: { ...mockDeposits[0], cash_excluded: true } })
    .mockResolvedValueOnce({ data: { ...mockDeposits[0], cash_excluded: false } });
  const click = async (id) => act(async () => host.querySelector(`[data-testid="${id}"]`).click());
  try {
    await act(async () => root.render(<ModalHostContext.Provider value={host}><Deposits embedded /></ModalHostContext.Provider>));
    await click('dep-row-one');
    expect(host.querySelector('[data-testid="deposit-cash-status"]').textContent).toContain('Telt mee');
    await click('deposit-cash-status-toggle');
    expect(put).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="embed-confirm"]').textContent).toContain('al in het saldo');
    await click('embed-confirm-cancel');
    expect(put).not.toHaveBeenCalled();
    await click('deposit-cash-status-toggle');
    await click('embed-confirm-ok');
    expect(put).toHaveBeenLastCalledWith('/deposits/one/cash-status', { excluded: true });
    expect(host.querySelector('[data-testid="deposit-cash-status"]').textContent).toContain('Niet in saldo');
    await click('deposit-cash-status-toggle');
    await click('embed-confirm-ok');
    expect(put).toHaveBeenLastCalledWith('/deposits/one/cash-status', { excluded: false });
    expect(host.querySelector('[data-testid="deposit-cash-status"]').textContent).toContain('Telt mee');
    expect(mockRefetch).toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    put.mockRestore();
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('wijziging toont fouten en is niet beschikbaar voor medewerkers', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const put = jest.spyOn(api, 'put').mockRejectedValue(new Error('Opslaan mislukt'));
  const click = async (id) => act(async () => host.querySelector(`[data-testid="${id}"]`).click());
  try {
    await act(async () => root.render(<ModalHostContext.Provider value={host}><Deposits embedded /></ModalHostContext.Provider>));
    await click('dep-row-one');
    await click('deposit-cash-status-toggle');
    await click('embed-confirm-ok');
    expect(host.querySelector('[role="alert"]').textContent).toContain('Opslaan mislukt');
    expect(host.querySelector('[data-testid="deposit-cash-status"]').textContent).toContain('Telt mee');
    mockUser = { role: 'admin', staff: true };
    await act(async () => root.render(<ModalHostContext.Provider value={host}><Deposits embedded /></ModalHostContext.Provider>));
    expect(host.querySelector('[data-testid="deposit-cash-status-toggle"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    put.mockRestore();
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('desktop toont borgtotalen, zoeken, filters en details in de kasgeldstijl', async () => {
  const width = window.innerWidth;
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const click = async (id) => act(async () => host.querySelector(`[data-testid="${id}"]`).click());
  try {
    await act(async () => root.render(<ModalHostContext.Provider value={host}><Deposits embedded /></ModalHostContext.Provider>));
    expect(host.querySelector('[data-testid="dep-total-SRD"]').textContent).toContain('150');
    expect(host.querySelector('[data-testid="dep-total-USD"]').textContent).toContain('0');
    expect(host.querySelector('[data-testid="dep-total-EUR"]').textContent).toContain('70');
    expect(host.querySelectorAll('[data-testid^="dep-row-"]')).toHaveLength(8);
    expect(host.querySelector('[data-testid="dep-row-one"] [data-testid="tenant-photo"]').textContent).toBe('A');
    await act(async () => host.querySelector('[aria-label="Pagina 2"]').click());
    expect(host.querySelectorAll('[data-testid^="dep-row-"]')).toHaveLength(1);
    await click('dep-filter-closed');
    expect(host.querySelectorAll('[data-testid^="dep-row-"]')).toHaveLength(1);
    expect(host.querySelector('[data-testid="dep-row-three"]').textContent).toContain('Gerestitueerd');
    await click('dep-filter-all');
    const search = host.querySelector('[data-testid="dep-search"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'BB-123');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelectorAll('[data-testid^="dep-row-"]')).toHaveLength(1);
    await click('dep-row-one');
    expect(host.querySelector('[data-testid="deposit-detail-page-one"]')).not.toBeNull();
    await click('dep-refund-one');
    expect(host.textContent).toContain('Restitutie Ada');
    expect(host.querySelector('[data-testid="moveout-mock"]').dataset.portal).toBe('true');
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Restitutie Ada').click());
    await click('deposit-detail-back');
    expect(host.querySelector('[data-testid="dep-table"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each([400, 1280])('afgehandelde borgen staan alleen onder Afgehandeld bij breedte %s', async (width) => {
  const originalWidth = window.innerWidth;
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  mockDeposits = [
    { id: 'active', tenant_name: 'Actief', amount: 100, currency: 'SRD', status: 'held' },
    { id: 'settled', tenant_name: 'Vertrokken', amount: 100, currency: 'SRD', status: 'partial' },
    { id: 'refunded', tenant_name: 'Terugbetaald', amount: 100, currency: 'SRD', status: 'refunded' },
  ];
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const click = async (id) => act(async () => host.querySelector(`[data-testid="${id}"]`).click());
  try {
    await act(async () => root.render(<Deposits embedded />));
    expect(host.querySelector('[data-testid="dep-row-active"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="dep-row-settled"]')).toBeNull();
    expect(host.querySelector('[data-testid="dep-row-refunded"]')).toBeNull();
    expect(host.querySelector('[data-testid="dep-filter-all"]').textContent).toMatch(/Alle\s*1/);
    expect(host.querySelector('[data-testid="dep-filter-closed"]').textContent).toMatch(/Afgehandeld\s*2/);
    await click('dep-filter-held');
    expect(host.querySelector('[data-testid="dep-row-active"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="dep-row-settled"]')).toBeNull();
    await click('dep-filter-closed');
    expect(host.querySelector('[data-testid="dep-row-active"]')).toBeNull();
    expect(host.querySelector('[data-testid="dep-row-settled"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="dep-row-refunded"]')).not.toBeNull();
    await click('dep-filter-all');
    expect(host.querySelector('[data-testid="dep-row-active"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="dep-row-settled"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('desktop opent nieuwe borg als popup en bewaart de registratie', async () => {
  const width = window.innerWidth;
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const post = jest.spyOn(api, 'post').mockResolvedValue({ data: { id: 'new-deposit' } });
  try {
    await act(async () => root.render(<ModalHostContext.Provider value={host}><Deposits embedded /></ModalHostContext.Provider>));
    await act(async () => host.querySelector('[data-testid="dep-new-btn"]').click());
    const modal = document.querySelector('[data-testid="deposit-modal"]');
    expect(modal.parentElement).toBe(document.body);
    expect(host.querySelector('[data-testid="dep-table"]')).not.toBeNull();
    expect(modal.querySelector('[data-testid="dep-save"]').disabled).toBe(true);
    await act(async () => {
      const tenant = modal.querySelector('[data-testid="dep-tenant"]');
      tenant.value = 'tenant-a';
      tenant.dispatchEvent(new Event('change', { bubbles: true }));
    });
    for (const value of ['0', '-10']) {
      await act(async () => {
        const amount = modal.querySelector('[data-testid="dep-amount"]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(amount, value);
        amount.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(modal.querySelector('[data-testid="dep-save"]').disabled).toBe(true);
    }
    await act(async () => {
      const amount = modal.querySelector('[data-testid="dep-amount"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(amount, '250');
      amount.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => modal.querySelector('[data-testid="dep-save"]').click());
    expect(post).toHaveBeenCalledWith('/deposits', expect.objectContaining({ tenant_id: 'tenant-a', amount: 250, currency: 'SRD' }));
    expect(document.querySelector('[data-testid="deposit-modal"]')).toBeNull();
    expect(mockRefetch).toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    post.mockRestore();
    host.remove();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('kioskpopup verbergt de dubbele toevoegknop op desktop', async () => {
  const width = window.innerWidth;
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const Shell = ({ children, footer, footerClassName }) => <div><main>{children}</main><footer className={footerClassName}>{footer}</footer></div>;
  try {
    await act(async () => root.render(<ModalHostContext.Provider value={host}><KioskAdminPopup id="borg" Shell={Shell} onClose={() => {}} /></ModalHostContext.Provider>));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(host.querySelector('footer').className).toContain('md:hidden');
    await act(async () => host.querySelector('[data-testid="dep-new-btn"]').click());
    expect(document.querySelector('[data-testid="deposit-modal"]').parentElement).toBe(document.body);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('mobiele borglijst en ingebedde formulier blijven behouden', async () => {
  const width = window.innerWidth;
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 400 });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: mockTenants });
  try {
    await act(async () => root.render(<ModalHostContext.Provider value={host}><Deposits embedded /></ModalHostContext.Provider>));
    expect(host.querySelector('[data-testid="dep-table"]')).toBeNull();
    expect(host.querySelector('[data-testid="dep-row-one"]')).not.toBeNull();
    await act(async () => host.querySelector('[data-testid="dep-row-one"]').click());
    await act(async () => host.querySelector('[data-testid="dep-refund-one"]').click());
    expect(host.querySelector('[data-testid="moveout-mock"]').dataset.portal).toBe('false');
    await act(async () => host.querySelector('[data-testid="moveout-mock"]').click());
    await act(async () => host.querySelector('[data-testid="deposit-detail-back"]').click());
    await act(async () => window.dispatchEvent(new Event('kiosk-dep-new')));
    expect(host.querySelector('[data-testid="deposit-modal"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    get.mockRestore();
    host.remove();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('desktop toont laadfouten in plaats van lege borgtotalen', async () => {
  const width = window.innerWidth;
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  mockDeposits = undefined;
  mockError = new Error('Laden mislukt');
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Deposits embedded />));
    expect(host.querySelector('[role="alert"]').textContent).toContain('Laden mislukt');
    expect(host.querySelector('[data-testid="dep-total-SRD"]').textContent).toBe('—');
    expect(host.querySelector('[data-testid="dep-table"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
