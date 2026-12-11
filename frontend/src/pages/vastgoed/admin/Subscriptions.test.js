import { act } from 'react';
import { createRoot } from 'react-dom/client';
import Subscriptions from './Subscriptions';
import { api } from '../../../lib/api';

jest.mock('../../../lib/api', () => ({ api: { get: jest.fn(), post: jest.fn(), delete: jest.fn() }, formatError: String }));
jest.mock('../../../lib/auth', () => ({ useAuth: () => ({ activeCompanyId: 'company-1' }) }));
jest.mock('react-router-dom', () => ({ useNavigate: () => jest.fn() }));

beforeEach(() => jest.clearAllMocks());
afterEach(() => jest.restoreAllMocks());

test('payment topbar filters scoped payments on desktop and mobile', async () => {
  const payments = [
    { id: 'cash', company_id: 'company-1', company_name: 'Cash', method: 'contant', amount: 10 },
    { id: 'bank', company_id: 'company-1', company_name: 'Bank', method: 'bank', source: 'ocr', amount: 20 },
    { id: 'other', company_id: 'company-2', company_name: 'Other', method: 'bank', amount: 30 },
  ];
  api.get.mockImplementation((url) => Promise.resolve({
    data: url === '/superadmin/overview' ? {} : url === '/superadmin/subscription-payments' ? payments : [],
  }));
  const host = document.createElement('div');
  const desktop = document.createElement('div');
  const mobile = document.createElement('div');
  document.body.append(host, desktop, mobile);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(
      <Subscriptions viewMode="payments" paymentTopbar={desktop} paymentMobileTopbar={mobile} paymentTopbarActive />,
    ));
    expect(desktop.querySelector('[data-testid="saas-pay-filter-all"]').textContent).toContain('2');
    expect(mobile.querySelector('[data-testid="saas-pay-mobile-filter-ocr"]').textContent).toContain('1');
    expect(host.textContent).not.toContain('Ontvangen betalingen van klanten.');
    await act(async () => desktop.querySelector('[data-testid="saas-pay-filter-contant"]').click());
    expect(host.querySelector('[data-testid="sub-payment-cash"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="sub-payment-bank"]')).toBeNull();
    await act(async () => mobile.querySelector('[data-testid="saas-pay-mobile-filter-ocr"]').click());
    expect(host.querySelector('[data-testid="sub-payment-cash"]')).toBeNull();
    expect(host.querySelector('[data-testid="sub-payment-bank"]')).not.toBeNull();
    await act(async () => root.render(
      <Subscriptions viewMode="payments" paymentTopbar={desktop} paymentMobileTopbar={mobile} paymentTopbarActive={false} />,
    ));
    expect(desktop.textContent).toBe('');
    expect(mobile.textContent).toBe('');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    desktop.remove();
    mobile.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('invoice topbar filters scoped invoices and opens the create dialog', async () => {
  const invoices = [
    { id: 'open', company_id: 'company-1', company_name: 'Open', status: 'open', due_date: '2099-12-10', amount: 10, paid_amount: 4, balance_due: 6, currency: 'EUR' },
    { id: 'paid', company_id: 'company-1', company_name: 'Paid', status: 'paid', amount: 20 },
    { id: 'late', company_id: 'company-1', company_name: 'Late', status: 'open', due_date: '2020-12-10', amount: 30 },
    { id: 'other', company_id: 'company-2', company_name: 'Other', status: 'paid', amount: 40 },
  ];
  api.get.mockImplementation((url) => Promise.resolve({
    data: url === '/superadmin/overview' ? {} : url === '/superadmin/subscription-invoices' ? invoices : [],
  }));
  const host = document.createElement('div');
  const desktop = document.createElement('div');
  const mobile = document.createElement('div');
  document.body.append(host, desktop, mobile);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(
      <Subscriptions viewMode="invoices" invoiceTopbar={desktop} invoiceMobileTopbar={mobile} invoiceTopbarActive />,
    ));
    expect(desktop.querySelector('[data-testid="saas-inv-filter-all"]').textContent).toContain('3');
    expect(desktop.querySelector('[data-testid="saas-inv-filter-open"]').textContent).toContain('1');
    expect(mobile.querySelector('[data-testid="saas-inv-mobile-filter-overdue"]').textContent).toContain('1');
    expect(host.querySelector('[data-testid="invoice-summary-all"] strong').textContent).toBe('3');
    expect(host.querySelector('[data-testid="invoice-summary-open"] strong').textContent).toBe('1');
    expect(host.querySelector('[data-testid="invoice-summary-overdue"] strong').textContent).toBe('1');
    expect(host.querySelector('[data-testid="invoice-summary-paid"] strong').textContent).toBe('1');
    expect(host.querySelector('[data-testid="sub-invoice-open"]').textContent).toContain('EUR 10');
    expect(host.querySelector('[data-testid="sub-invoice-open"]').textContent).toContain('Betaald: EUR 4');
    expect(host.querySelector('[data-testid="sub-invoice-open"]').textContent).toContain('Openstaand: EUR 6');
    expect(host.textContent).not.toContain('Facturen die SuriRent N.V. uitstuurt aan klanten.');
    await act(async () => desktop.querySelector('[data-testid="saas-inv-filter-paid"]').click());
    expect(host.querySelector('[data-testid="sub-invoice-paid"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="sub-invoice-open"]')).toBeNull();
    await act(async () => mobile.querySelector('[data-testid="saas-inv-mobile-filter-overdue"]').click());
    expect(host.querySelector('[data-testid="sub-invoice-late"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="sub-invoice-paid"]')).toBeNull();
    await act(async () => desktop.querySelector('[data-testid="new-invoice-btn"]').click());
    expect(host.querySelector('[data-testid="new-invoice-modal"]')).not.toBeNull();
    await act(async () => host.querySelector('[data-testid="new-inv-close"]').click());
    await act(async () => mobile.querySelector('[data-testid="new-invoice-mobile-btn"]').click());
    expect(host.querySelector('[data-testid="new-invoice-modal"]')).not.toBeNull();
    await act(async () => root.render(
      <Subscriptions viewMode="invoices" invoiceTopbar={desktop} invoiceMobileTopbar={mobile} invoiceTopbarActive={false} />,
    ));
    expect(desktop.textContent).toBe('');
    expect(mobile.textContent).toBe('');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    desktop.remove();
    mobile.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each([
  ['2026-12-04', '2026-11-01', '2026-11-30', '10 dec 2026'],
  ['2026-12-28', '2026-12-01', '2026-12-31', '10 jan 2027'],
])('manual monthly SaaS invoices on %s default to the last 28th cycle and its correct deadline', async (today, start, end, due) => {
  jest.useFakeTimers().setSystemTime(new Date(`${today}T12:00:00Z`));
  api.get.mockImplementation((url) => Promise.resolve({ data:
    url === '/superadmin/overview' ? {} : url === '/companies'
      ? [{ id: 'company-1', name: 'Testbedrijf', plan: 'professional', plan_interval: 'month', monthly_amount: 150, currency: 'SRD' }]
      : [],
  }));
  api.post.mockResolvedValue({ data: {} });
  const host = document.createElement('div');
  const topbar = document.createElement('div');
  document.body.append(host, topbar);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<Subscriptions viewMode="invoices" invoiceTopbar={topbar} invoiceTopbarActive />));
    await act(async () => topbar.querySelector('[data-testid="new-invoice-btn"]').click());
    const dates = host.querySelectorAll('[data-testid="new-invoice-modal"] input[type="date"]');
    expect(dates[0].value).toBe(start);
    expect(dates[1].value).toBe(end);
    expect(host.querySelector('[data-testid="new-inv-due-date"]').textContent).toContain(due);
    await act(async () => host.querySelector('[data-testid="new-inv-submit"]').click());
    expect(api.post).toHaveBeenCalledWith('/superadmin/subscription-invoices', expect.objectContaining({
      amount: 150, period_start: `${start}T00:00:00.000Z`, period_end: `${end}T00:00:00.000Z`,
    }));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    topbar.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    jest.useRealTimers();
  }
});

async function setupInvoiceDeletion(status = 'open') {
  let invoices = [{
    id: 'target', invoice_number: 'INV-TARGET', company_id: 'company-1', company_name: 'Testbedrijf',
    status, amount: 150, paid_amount: status === 'paid' ? 150 : 0,
    period_start: '2027-01-01', period_end: '2027-01-31', due_date: '2027-02-10',
  }];
  api.get.mockImplementation((url) => Promise.resolve({
    data: url === '/superadmin/overview' ? {} : url === '/superadmin/subscription-invoices' ? invoices : [],
  }));
  api.delete.mockImplementation(async () => { invoices = []; return { data: { ok: true, invoice_id: 'target' } }; });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  await act(async () => root.render(<Subscriptions viewMode="invoices" />));
  return { host, cleanup: async () => {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  } };
}

test.each(['open', 'paid'])('superadmin explicitly confirms deleting a %s invoice with its payment records', async (status) => {
  const confirm = jest.spyOn(window, 'confirm').mockReturnValue(true);
  const { host, cleanup } = await setupInvoiceDeletion(status);
  try {
    await act(async () => host.querySelector('[data-testid="inv-delete-target"]').click());
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('INV-TARGET'));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Factuur januari 2027'));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('niet ongedaan'));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('betaalregistraties'));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('GEEN terugbetaling'));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('kasoverzichten'));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('OOK voor gedeelde betaalregistraties'));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Andere facturen zelf blijven staan'));
    expect(api.delete).toHaveBeenCalledTimes(1);
    expect(api.delete).toHaveBeenCalledWith('/superadmin/subscription-invoices/target', {
      params: { delete_payments: true, delete_shared_payments: true },
    });
    expect(host.querySelector('[data-testid="sub-invoice-target"]')).toBeNull();
    expect(host.textContent).toContain('Geen facturen');
  } finally { await cleanup(); }
});

test('cancelling invoice deletion never calls the API or removes the invoice', async () => {
  jest.spyOn(window, 'confirm').mockReturnValue(false);
  const { host, cleanup } = await setupInvoiceDeletion('paid');
  try {
    await act(async () => host.querySelector('[data-testid="inv-delete-target"]').click());
    expect(api.delete).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="sub-invoice-target"]')).not.toBeNull();
  } finally { await cleanup(); }
});

test('in-flight processing errors are visible and the invoice remains in the list', async () => {
  jest.spyOn(window, 'confirm').mockReturnValue(true);
  const { host, cleanup } = await setupInvoiceDeletion('paid');
  api.delete.mockRejectedValue(new Error('De factuur wordt momenteel verwerkt.'));
  try {
    await act(async () => host.querySelector('[data-testid="inv-delete-target"]').click());
    expect(host.querySelector('[role="alert"]').textContent).toContain('momenteel verwerkt');
    expect(host.querySelector('[data-testid="sub-invoice-target"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="inv-delete-target"]').disabled).toBe(false);
  } finally { await cleanup(); }
});

test('delete actions stay disabled while the delete request is in flight', async () => {
  jest.spyOn(window, 'confirm').mockReturnValue(true);
  const { host, cleanup } = await setupInvoiceDeletion();
  let reject;
  api.delete.mockImplementation(() => new Promise((resolve, fail) => { reject = fail; }));
  try {
    const button = host.querySelector('[data-testid="inv-delete-target"]');
    await act(async () => button.click());
    expect(button.disabled).toBe(true);
    await act(async () => button.click());
    expect(api.delete).toHaveBeenCalledTimes(1);
    await act(async () => reject(new Error('Verzoek mislukt')));
    expect(button.disabled).toBe(false);
  } finally { await cleanup(); }
});
