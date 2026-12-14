import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../lib/api';
import KioskInvoicesPage from './KioskInvoicesPage';
import { KioskAdminPopup } from './KioskAdminPopup';

const mockReloadCredits = jest.fn();

jest.mock('./KioskFx', () => ({
  KioskFxCtx: require('react').createContext(false),
  TenantPhoto: () => <span />,
  FxRow: ({ testId, title, onClick }) => <button data-testid={testId} onClick={onClick}>{title}</button>,
  FxTabs: () => null,
  FxSearch: () => null,
}));
jest.mock('../pages/vastgoed/admin/invoices/InvoiceForm', () => ({ onCancel, portalToBody, inline, initialTenantId }) => {
  const form = <div data-testid="mock-invoice-form" data-inline={String(!!inline)} data-tenant={initialTenantId}>
    Factuurformulier<button type="button" onClick={onCancel}>Formulier sluiten</button>
  </div>;
  return portalToBody ? require('react-dom').createPortal(form, globalThis.document.body) : form;
});
jest.mock('../pages/vastgoed/admin/invoices/QuickPayModal', () => ({ invoice, onClose }) => <button onClick={onClose}>Betaal {invoice.invoice_number}</button>);
jest.mock('../pages/vastgoed/admin/invoices/ReminderModal', () => ({ onClose }) => <button onClick={onClose}>Herinnering sluiten</button>);
jest.mock('../pages/vastgoed/admin/invoices/PaidHistorySection', () => () => <div>Betalingen</div>);
jest.mock('./KioskInvoiceExtras', () => ({
  SeverityPills: ({ onChange }) => <div>{['all', 'critical', 'late', 'ok'].map((value) =>
    <button key={value} data-testid={`severity-${value}`} onClick={() => onChange(value)}>{value}</button>)}</div>,
  useTenantCredits: () => [{}, mockReloadCredits],
  creditOf: () => 0,
  CreditBadge: () => null,
  InvoiceExtraActions: ({ inv }) => <button>Document {inv.invoice_number}</button>,
}));

const invoices = [
  { id: 1, tenant_id: 7, tenant_name: 'Ada', apartment_number: 'A1', location_name: 'Centrum', currency: 'SRD', status: 'partial', amount: 100, remaining_amount: 40, bucket: 'overdue', period_month: 1, period_year: 2025, invoice_number: 'F1' },
  { id: 2, tenant_id: 7, tenant_name: 'Ada', apartment_number: 'A1', currency: 'SRD', status: 'paid', amount: 100, period_month: 2, period_year: 2025, invoice_number: 'F2' },
];

test('desktop invoice rows open a separate detail view and retain invoice actions', async () => {
  const width = window.innerWidth;
  const actEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  const get = jest.spyOn(api, 'get').mockImplementation((url) => Promise.resolve({ data:
    url === '/invoices/grouped' ? { invoices, tenant_ids: [7], has_more: false, summary: { allCount: 1 } } : [{ id: 7, name: 'Ada', avatar_url: '/api/avatar-7' }],
  }));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const click = async (id) => act(async () => host.querySelector(`[data-testid="${id}"]`).click());
  try {
    await act(async () => { root.render(<KioskInvoicesPage embedded />); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    expect(host.querySelector('[data-testid="kiosk-inv-table"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="severity-late"]')).not.toBeNull();
    expect(host.querySelectorAll('[data-testid^="kiosk-inv-tile-"]')).toHaveLength(1);
    expect(host.querySelector('[data-testid="kiosk-inv-tile-7"]').textContent).toContain('F2');
    expect(host.querySelector('[data-testid="kiosk-inv-tile-7"] [data-testid="kiosk-inv-avatar-7"]').getAttribute('src')).toBe('/api/avatar-7');
    expect(host.querySelector('[data-testid="kiosk-inv-tile-7"]').textContent).toContain('1 maand achter');
    expect(host.querySelector('[data-testid="kiosk-inv-total-7"]').textContent).toContain('40');
    expect(host.querySelector('[data-testid="kiosk-inv-pay-7"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-inv-remind-7"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-inv-summary"]')).toBeNull();
    const openTenant = jest.fn();
    window.addEventListener('kiosk-open-tenant', openTenant);
    await click('kiosk-inv-pay-7');
    window.removeEventListener('kiosk-open-tenant', openTenant);
    expect(openTenant.mock.calls[0][0].detail.tenant_id).toBe(7);
    expect(host.querySelector('[data-testid="kiosk-inv-detail"]')).toBeNull();
    await click('kiosk-inv-remind-7');
    expect(host.textContent).toContain('Herinnering sluiten');
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Herinnering sluiten').click());
    expect(host.querySelector('[data-testid="kiosk-inv-detail"]')).toBeNull();
    await click('kiosk-inv-tab-paid');
    expect(host.querySelector('[data-testid="kiosk-inv-tile-7"]')).toBeNull();
    await click('kiosk-inv-tab-all');
    const search = host.querySelector('[data-testid="kiosk-inv-search"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'F1');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('kiosk-inv-tab-open');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    expect(get).toHaveBeenCalledWith('/invoices/grouped', { params: { tab: 'all', severity: 'all', q: '', offset: 0, limit: 100, include_receipts: true } });
    expect(host.querySelector('[data-testid="kiosk-inv-tile-7"]').textContent).toContain('F1');
    expect(host.querySelector('[data-testid="kiosk-inv-tile-7"]').textContent).toContain('1 maand achter');
    expect(host.querySelector('[data-testid="kiosk-inv-tile-7"]').textContent).toContain('40');
    expect(host.querySelector('[data-testid="kiosk-inv-tile-7"]').textContent).toContain('100');

    await click('kiosk-inv-open-7');
    expect(host.querySelector('[data-testid="kiosk-inv-table"]')).toBeNull();
    expect(host.querySelector('[data-testid="kiosk-inv-detail"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-inv-detail-overview"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-inv-detail-pay"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-inv-detail-new"]')).not.toBeNull();
    const header = host.querySelector('[data-testid="kiosk-inv-detail-header"]');
    expect(header.querySelector('[data-testid="kiosk-inv-detail-summary"]')).toBeNull();
    expect(header.querySelector('[data-testid="kiosk-inv-detail-back"]')).not.toBeNull();
    const summary = host.querySelector('[data-testid="kiosk-inv-detail-summary"]');
    expect(summary.querySelector('[data-testid="kiosk-inv-detail-total"]').textContent).toContain('40');
    expect(header.textContent).toContain('1 maand achter');
    expect(summary.querySelector('[data-testid="kiosk-inv-detail-remind"]')).not.toBeNull();
    expect(summary.querySelector('[data-testid="kiosk-inv-detail-rebalance"]')).not.toBeNull();
    await click('kiosk-inv-detail-remind');
    expect(host.textContent).toContain('Herinnering sluiten');
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Herinnering sluiten').click());
    await click('kiosk-inv-detail-tab-facturen');
    expect(host.querySelectorAll('[data-testid^="kiosk-inv-line-"]')).toHaveLength(2);
    expect(host.querySelector('[data-testid="kiosk-inv-line-1"]').textContent).toContain('40');
    expect(host.querySelector('[data-testid="kiosk-inv-line-1"]').textContent).toContain('Gedeeltelijk');
    expect(host.querySelector('[data-testid="kiosk-inv-line-2"]').textContent).toContain('Betaald');
    expect(host.querySelector('[data-testid="kiosk-inv-pay-one-2"]')).toBeNull();
    expect(host.textContent).toContain('Document F2');
    expect(host.textContent).toContain('Document F1');
    expect(host.querySelector('[data-testid="kiosk-inv-share-1"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-inv-delete-1"]')).not.toBeNull();
    await click('kiosk-inv-pay-one-1');
    expect(host.textContent).toContain('Betaal F1');
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Betaal F1').click());
    await click('kiosk-inv-detail-tab-geschiedenis');
    expect(host.textContent).toContain('Betalingen');
    await click('kiosk-inv-detail-back');
    await click('kiosk-inv-new');
    expect(document.querySelector('[data-testid="mock-invoice-form"]').parentElement).toBe(document.body);
    expect(host.querySelector('[data-testid="kiosk-inv-table"]')).not.toBeNull();
    await act(async () => document.querySelector('[data-testid="mock-invoice-form"] button').click());
    expect(document.querySelector('[data-testid="mock-invoice-form"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
  }
});

test('desktop toont het openstaande totaal per huurder zoals in de details', async () => {
  const width = window.innerWidth;
  const actEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  const tenantInvoices = [
    invoices[0],
    { ...invoices[0], id: 3, invoice_number: 'F3', amount: 200, remaining_amount: 150, bucket: 'current', period_month: 3 },
    { ...invoices[0], id: 4, invoice_number: 'F4', amount: 300, remaining_amount: 300, bucket: 'future', period_month: 4 },
    { ...invoices[1], id: 5, tenant_id: 8, tenant_name: 'Bo', invoice_number: 'F5' },
  ];
  const get = jest.spyOn(api, 'get').mockImplementation((url) => Promise.resolve({ data:
    url === '/invoices/grouped' ? { invoices: tenantInvoices, tenant_ids: [7, 8], has_more: false } : [],
  }));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<KioskInvoicesPage embedded />));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    const total = host.querySelector('[data-testid="kiosk-inv-total-7"]').textContent;
    expect(total).toContain('190');
    expect(host.querySelector('[data-testid="kiosk-inv-tile-7"]').textContent).toContain('F4');
    expect(host.querySelector('[data-testid="kiosk-inv-total-8"]').textContent).toContain('0');
    expect(host.querySelector('[data-testid="kiosk-inv-tile-8"]').textContent).toContain('Alles betaald');
    await act(async () => host.querySelector('[data-testid="severity-late"]').click());
    expect(host.querySelector('[data-testid="kiosk-inv-tile-7"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-inv-tile-8"]')).toBeNull();
    await act(async () => host.querySelector('[data-testid="severity-ok"]').click());
    expect(host.querySelector('[data-testid="kiosk-inv-tile-7"]')).toBeNull();
    expect(host.querySelector('[data-testid="kiosk-inv-tile-8"]')).not.toBeNull();
    await act(async () => host.querySelector('[data-testid="severity-all"]').click());
    await act(async () => host.querySelector('[data-testid="kiosk-inv-open-7"]').click());
    expect(host.querySelector('[data-testid="kiosk-inv-detail-total"]').textContent).toBe(total);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
  }
});

test('desktop facturen toont initialen bij ontbrekende of onbruikbare huurdersfoto', async () => {
  const width = window.innerWidth;
  const actEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  const get = jest.spyOn(api, 'get').mockImplementation((url) => Promise.resolve({ data:
    url === '/invoices/grouped' ? { invoices, tenant_ids: [7], has_more: false } : [{ id: 7, name: 'Ada', avatar_url: '/stuk.png', id_photo_url: '/identiteitsbewijs.png' }],
  }));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<KioskInvoicesPage embedded />));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    const row = host.querySelector('[data-testid="kiosk-inv-tile-7"]');
    await act(async () => row.querySelector('[data-testid="kiosk-inv-avatar-7"]').dispatchEvent(new Event('error')));
    expect(row.querySelector('[data-testid="kiosk-inv-initials-7"]').textContent).toBe('A');
    expect(row.querySelector('img')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
  }
});

test('desktop popup replaces its close control with a back button in tenant details', async () => {
  const width = window.innerWidth;
  const actEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  const get = jest.spyOn(api, 'get').mockImplementation((url) => Promise.resolve({ data:
    url === '/invoices/grouped' ? { invoices, tenant_ids: [7], has_more: false } : [],
  }));
  const onClose = jest.fn();
  const Shell = ({ children, headerAction }) => (
    <div><header>{headerAction || <button onClick={onClose}>Sluiten</button>}</header>{children}</div>
  );
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<KioskAdminPopup id="facturen" Shell={Shell} onClose={onClose} />); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
    expect(host.querySelector('header').textContent).toContain('Sluiten');
    await act(async () => host.querySelector('[data-testid="kiosk-inv-open-7"]').click());
    expect(host.querySelector('header [data-testid="kiosk-inv-detail-back"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-inv-detail-header"] [data-testid="kiosk-inv-detail-back"]')).toBeNull();
    await act(async () => host.querySelector('header [data-testid="kiosk-inv-detail-back"]').click());
    expect(host.querySelector('[data-testid="kiosk-inv-table"]')).not.toBeNull();
    expect(host.querySelector('header').textContent).toContain('Sluiten');
    expect(onClose).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
  }
});

test('desktop tenant invoice details paginate individual invoices', async () => {
  const width = window.innerWidth;
  const actEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  const tenantInvoices = Array.from({ length: 10 }, (_, index) => ({
    ...invoices[0], id: index + 10, invoice_number: `F${index + 10}`, period_month: index + 1,
  }));
  const get = jest.spyOn(api, 'get').mockImplementation((url) => Promise.resolve({ data:
    url === '/invoices/grouped' ? { invoices: tenantInvoices, tenant_ids: [7], has_more: false } : [],
  }));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<KioskInvoicesPage embedded />); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    await act(async () => host.querySelector('[data-testid="kiosk-inv-open-7"]').click());
    await act(async () => host.querySelector('[data-testid="kiosk-inv-detail-tab-facturen"]').click());
    expect(host.querySelectorAll('[data-testid^="kiosk-inv-line-"]')).toHaveLength(8);
    expect(host.textContent).toContain('Toont 1 tot 8 van 10 facturen');
    await act(async () => host.querySelector('[aria-label="Pagina 2"]').click());
    expect(host.querySelectorAll('[data-testid^="kiosk-inv-line-"]')).toHaveLength(2);
    expect(host.textContent).toContain('Toont 9 tot 10 van 10 facturen');
    expect(host.querySelector('[data-testid="kiosk-inv-line-10"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
  }
});

test('desktop paginates tenants, searches paid invoices and loads all tenant pages', async () => {
  const width = window.innerWidth;
  const actEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  const first = Array.from({ length: 9 }, (_, i) => ({
    ...invoices[1], id: i + 10, tenant_id: i + 10, invoice_number: `F${i + 10}`, period_month: i + 1,
  }));
  const last = { ...invoices[0], id: 99, tenant_id: 99, tenant_name: 'Bo', invoice_number: 'F99' };
  const get = jest.spyOn(api, 'get').mockImplementation((url, options) => {
    if (url !== '/invoices/grouped') return Promise.resolve({ data: [] });
    return Promise.resolve({ data: options.params.offset === 0
      ? { invoices: first, tenant_ids: first.map((invoice) => invoice.tenant_id), has_more: true }
      : { invoices: [last], tenant_ids: [99], has_more: false } });
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<KioskInvoicesPage embedded />); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    expect(get).toHaveBeenCalledWith('/invoices/grouped', { params: { tab: 'all', severity: 'all', q: '', offset: 9, limit: 100, include_receipts: true } });
    expect(host.querySelectorAll('[data-testid^="kiosk-inv-tile-"]')).toHaveLength(8);
    expect(host.textContent).toContain('Toont 1 tot 8 van 10 huurders');
    await act(async () => host.querySelector('[aria-label="Pagina 2"]').click());
    expect(host.querySelectorAll('[data-testid^="kiosk-inv-tile-"]')).toHaveLength(2);
    expect(host.textContent).toContain('Toont 9 tot 10 van 10 huurders');
    const search = host.querySelector('[data-testid="kiosk-inv-search"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'F10');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelectorAll('[data-testid^="kiosk-inv-tile-"]')).toHaveLength(1);
    expect(host.querySelector('[data-testid="kiosk-inv-tile-10"]')).not.toBeNull();
    expect(host.textContent).toContain('Toont 1 tot 1 van 1 huurders');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
  }
});

test('desktop reports a failed later tenant page instead of showing an incomplete list', async () => {
  const width = window.innerWidth;
  const actEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  const get = jest.spyOn(api, 'get').mockImplementation((url, options) => {
    if (url !== '/invoices/grouped') return Promise.resolve({ data: [] });
    if (options.params.offset === 0) return Promise.resolve({ data: { invoices, tenant_ids: [7], has_more: true } });
    return Promise.reject(new Error('Pagina laden mislukt'));
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<KioskInvoicesPage embedded />); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    expect(host.querySelector('[data-testid="kiosk-inv-error"]').textContent).toContain('Pagina laden mislukt');
    expect(host.querySelectorAll('[data-testid^="kiosk-inv-tile-"]')).toHaveLength(0);
    expect(host.textContent).not.toContain('Geen facturen gevonden.');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
  }
});

test('receipt search keeps one row per tenant and opens every linked invoice', async () => {
  const width = window.innerWidth;
  const actEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  const get = jest.spyOn(api, 'get').mockImplementation((url) => Promise.resolve({ data:
    url === '/invoices/grouped' ? {
      invoices, tenant_ids: [7], has_more: false,
      receipt_numbers: { 1: ['KW-123'], 2: ['KW-123', 'KW-456'] },
      ambiguous_receipts: ['KW-OLD'],
    } : [{ id: 7, name: 'Ada' }],
  }));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const setSearch = async (value) => act(async () => {
    const search = host.querySelector('[data-testid="kiosk-inv-search"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, value);
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  try {
    await act(async () => { root.render(<KioskInvoicesPage embedded />); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    await setSearch('kw-123');
    const rows = host.querySelectorAll('[data-testid^="kiosk-inv-tile-"]');
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain('F1');
    expect(rows[0].textContent).toContain('F2');
    await act(async () => host.querySelector('[data-testid="kiosk-inv-open-7"]').click());
    expect(host.querySelector('[data-testid="kiosk-inv-detail-invoices"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-inv-line-1"]').textContent).toContain('Gekoppeld aan de gezochte kwitantie');
    expect(host.querySelector('[data-testid="kiosk-inv-line-2"]').textContent).toContain('Gekoppeld aan de gezochte kwitantie');
    await act(async () => host.querySelector('[data-testid="kiosk-inv-detail-back"]').click());
    await setSearch('KW-456');
    expect(host.querySelector('[data-testid="kiosk-inv-tile-7"]').textContent).toContain('F2');
    expect(host.querySelector('[data-testid="kiosk-inv-tile-7"]').textContent).not.toContain('F1');
    await setSearch('KW-NOT-LINKED');
    expect(host.querySelector('[data-testid="kiosk-inv-empty"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-inv-tile-7"]')).toBeNull();
    await setSearch('KW-OLD');
    expect(host.querySelector('[role="alert"]').textContent).toContain('niet vastgelegd');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
  }
});

test('receipt search reports an older server without receipt data', async () => {
  const width = window.innerWidth;
  const actEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  const get = jest.spyOn(api, 'get').mockImplementation((url) => Promise.resolve({ data:
    url === '/invoices/grouped' ? { invoices, tenant_ids: [7], has_more: false } : [],
  }));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<KioskInvoicesPage embedded />); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    await act(async () => {
      const search = host.querySelector('[data-testid="kiosk-inv-search"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'KW-123');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelector('[role="alert"]').textContent).toContain('niet beschikbaar');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
  }
});

test('invalid receipt data is reported instead of silently omitting results', async () => {
  const width = window.innerWidth;
  const actEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  const get = jest.spyOn(api, 'get').mockImplementation((url) => Promise.resolve({ data:
    url === '/invoices/grouped' ? {
      invoices, tenant_ids: [7], has_more: false, receipt_numbers: { 1: 'KW-123' }, ambiguous_receipts: [],
    } : [],
  }));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<KioskInvoicesPage embedded />); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    expect(host.querySelector('[data-testid="kiosk-inv-error"]').textContent).toContain('ongeldige kwitantiegegevens');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
  }
});

test('embedded mobile invoices retain their existing list', async () => {
  const width = window.innerWidth;
  const actEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 400 });
  const get = jest.spyOn(api, 'get').mockImplementation((url) => Promise.resolve({ data:
    url === '/invoices/grouped' ? { invoices, tenant_ids: [7], summary: {} } : [],
  }));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<KioskInvoicesPage embedded />); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    expect(host.querySelector('[data-testid="kiosk-inv-table"]')).toBeNull();
    expect(host.querySelector('[data-testid="kiosk-inv-tile-7"]')).not.toBeNull();
    await act(async () => host.querySelector('[data-testid="kiosk-inv-tile-7"]').click());
    expect(host.querySelector('[data-testid="kiosk-inv-detail-pay"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-inv-detail-new"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-inv-detail-header"] [data-testid="kiosk-inv-detail-summary"]')).toBeNull();
    await act(async () => host.querySelector('[data-testid="kiosk-inv-detail-new"]').click());
    const form = host.querySelector('[data-testid="mock-invoice-form"]');
    expect(form.getAttribute('data-inline')).toBe('true');
    expect(form.getAttribute('data-tenant')).toBe('7');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
  }
});

test('mobiel kioskoverzicht pagineert op de server en begint bij zoeken weer op pagina 1', async () => {
  const width = window.innerWidth;
  const actEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 400 });
  const tenantInvoices = Array.from({ length: 6 }, (_, index) => ({
    ...invoices[0], id: index + 10, tenant_id: index + 10, tenant_name: `Huurder ${index + 1}`,
  }));
  const get = jest.spyOn(api, 'get').mockImplementation((url, options) => {
    if (url !== '/invoices/grouped') return Promise.resolve({ data: [] });
    const { offset, limit, q } = options.params;
    const matches = tenantInvoices.filter((invoice) => invoice.tenant_name.toLowerCase().includes(q.toLowerCase()));
    const result = matches.slice(offset, offset + limit);
    return Promise.resolve({ data: { invoices: result, tenant_ids: result.map((invoice) => invoice.tenant_id), total: matches.length, summary: {} } });
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<KioskInvoicesPage embedded ui />));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    expect(host.querySelectorAll('[data-testid^="kiosk-inv-tile-"]')).toHaveLength(4);
    await act(async () => host.querySelector('[aria-label="Pagina 2"]').click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    expect(host.querySelectorAll('[data-testid^="kiosk-inv-tile-"]')).toHaveLength(2);
    expect(get).toHaveBeenCalledWith('/invoices/grouped', { params: { tab: 'all', severity: 'all', q: '', offset: 4, limit: 4 } });
    const search = host.querySelector('[data-testid="kiosk-inv-search-mobile"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'Huurder 1');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    expect(get).toHaveBeenCalledWith('/invoices/grouped', { params: { tab: 'all', severity: 'all', q: 'Huurder 1', offset: 0, limit: 4 } });
    expect(host.querySelector('[data-testid="kiosk-inv-tile-10"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
  }
});
