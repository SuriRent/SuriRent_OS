import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../lib/api';
import KioskInvoicesPage from './KioskInvoicesPage';

const mockReloadCredits = jest.fn();

jest.mock('./KioskFx', () => ({
  TenantPhoto: () => <span />,
  FxRow: ({ testId, title }) => <div data-testid={testId}>{title}</div>,
  FxTabs: () => null,
  FxSearch: () => null,
}));
jest.mock('../pages/vastgoed/admin/invoices/InvoiceForm', () => () => <div>Factuurformulier</div>);
jest.mock('../pages/vastgoed/admin/invoices/QuickPayModal', () => ({ invoice, onClose }) => <button onClick={onClose}>Betaal {invoice.invoice_number}</button>);
jest.mock('../pages/vastgoed/admin/invoices/ReminderModal', () => ({ onClose }) => <button onClick={onClose}>Herinnering sluiten</button>);
jest.mock('../pages/vastgoed/admin/invoices/PaidHistorySection', () => () => <div>Betalingen</div>);
jest.mock('./KioskInvoiceExtras', () => ({
  SeverityPills: ({ onChange }) => <button onClick={() => onChange('late')}>Te laat</button>,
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
    url === '/invoices/grouped' ? { invoices, tenant_ids: [7], summary: { allCount: 1 } } : [{ id: 7, name: 'Ada' }],
  }));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const click = async (id) => act(async () => host.querySelector(`[data-testid="${id}"]`).click());
  try {
    await act(async () => { root.render(<KioskInvoicesPage embedded />); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    expect(host.querySelector('[data-testid="kiosk-inv-table"]')).not.toBeNull();
    expect(host.textContent).not.toContain('Te laat');
    expect(host.querySelector('[data-testid="kiosk-inv-tile-7"]').textContent).toContain('F2');
    expect(host.querySelector('[data-testid="kiosk-inv-tile-7"]').textContent).toContain('Betaald');
    expect(host.querySelector('[data-testid="kiosk-inv-tile-7"]').textContent).toContain('40');
    expect(host.querySelector('[data-testid="kiosk-inv-pay-7"]')).toBeNull();
    expect(host.querySelector('[data-testid="kiosk-inv-remind-7"]')).toBeNull();
    expect(host.querySelector('[data-testid="kiosk-inv-summary"]')).toBeNull();
    const search = host.querySelector('[data-testid="kiosk-inv-search"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'F1');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('kiosk-inv-tab-open');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    expect(get).toHaveBeenCalledWith('/invoices/grouped', { params: { tab: 'open', severity: 'all', q: 'F1', offset: 0, limit: 500 } });
    expect(host.querySelector('[data-testid="kiosk-inv-tile-7"]').textContent).toContain('F1');
    expect(host.querySelector('[data-testid="kiosk-inv-tile-7"]').textContent).toContain('Gedeeltelijk');

    await click('kiosk-inv-open-7');
    expect(host.querySelector('[data-testid="kiosk-inv-table"]')).toBeNull();
    expect(host.querySelector('[data-testid="kiosk-inv-detail"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-inv-detail-pay"]')).not.toBeNull();
    await click('kiosk-inv-detail-remind');
    expect(host.textContent).toContain('Herinnering sluiten');
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Herinnering sluiten').click());
    await click('kiosk-inv-detail-tab-facturen');
    expect(host.querySelectorAll('[data-testid^="kiosk-inv-line-"]')).toHaveLength(2);
    expect(host.querySelector('[data-testid="kiosk-inv-line-1"]').textContent).toContain('40');
    expect(host.querySelector('[data-testid="kiosk-inv-line-2"]').textContent).toContain('Betaald');
    expect(host.querySelector('[data-testid="kiosk-inv-pay-one-2"]')).toBeNull();
    await click('kiosk-inv-pay-one-1');
    expect(host.textContent).toContain('Betaal F1');
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Betaal F1').click());
    await click('kiosk-inv-detail-tab-geschiedenis');
    expect(host.textContent).toContain('Betalingen');
    await click('kiosk-inv-detail-back');
    await click('kiosk-inv-new');
    expect(host.textContent).toContain('Factuurformulier');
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
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
  }
});
