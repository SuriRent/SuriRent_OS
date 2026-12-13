import { act } from 'react';
import { createRoot } from 'react-dom/client';
import BankReconciliation from './BankReconciliation';
import { KioskAdminPopup } from '../../../components/KioskAdminPopup';
import { api } from '../../../lib/api';
import { parseBankStatementFile } from '../../../lib/bankStatementImport';

jest.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({}));
jest.mock('tesseract.js', () => ({ createWorker: jest.fn() }));
jest.mock('../../../lib/bankStatementImport', () => ({ parseBankStatementFile: jest.fn() }));
jest.mock('../../../lib/api', () => ({
  api: { get: jest.fn(), post: jest.fn() },
  formatError: (error) => error.message,
  fmtMoney: (amount, currency) => `${currency} ${amount}`,
  MONTHS_NL: ['Jan', 'Feb', 'Mrt', 'Apr', 'Mei', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dec'],
}));
jest.mock('../../../components/KioskAdminInvoices', () => ({
  KIOSK_ADMIN_PAGES: {
    bankreconciliatie: {
      Page: require('./BankReconciliation').default,
      label: 'Bankreconciliatie',
      Icon: () => null,
    },
  },
}));

const Shell = ({ children, testId }) => <div data-testid={`${testId}-form`}>{children}</div>;

describe('bankreconciliatie in de kioskpopup', () => {
  let host;
  let root;
  let previousAct;
  let previousCreateObjectURL;
  let previousRevokeObjectURL;

  beforeEach(() => {
    previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    previousCreateObjectURL = URL.createObjectURL;
    previousRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = jest.fn(() => 'blob:statement');
    URL.revokeObjectURL = jest.fn();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    api.get.mockResolvedValue({ data: [{ id: 'tenant-1', name: 'Jane Doe' }] });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    URL.createObjectURL = previousCreateObjectURL;
    URL.revokeObjectURL = previousRevokeObjectURL;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
    jest.clearAllMocks();
  });

  test('maakt de inhoud alleen in de kioskpopup op desktop breder', async () => {
    await act(async () => root.render(<KioskAdminPopup id="bankreconciliatie" Shell={Shell} onClose={() => {}} />));
    const page = host.querySelector('[data-testid="bank-reconciliation-page"]');
    expect(page.firstChild.className).toContain('lg:max-w-none');
    expect(host.querySelector('[data-testid="kiosk-popup-bankreconciliatie-form"]')).not.toBeNull();
    await act(async () => root.render(<BankReconciliation embedded />));
    expect(host.querySelector('[data-testid="bank-reconciliation-page"]').firstChild.className).not.toContain('lg:max-w-none');
  });

  test('behoudt importeren en registreren van een transactie', async () => {
    const transaction = { date: '2025-11-16', amount: 125, currency: 'SRD', description: 'Huur Jane Doe', payer_name: 'Jane Doe', reference: 'PAY-1' };
    parseBankStatementFile.mockResolvedValue({ transactions: [transaction], skippedCount: 0 });
    api.post.mockImplementation((path) => {
      if (path === '/bank-reconciliation/uploads') return Promise.resolve({ data: { id: 'statement-1' } });
      if (path === '/bank-reconciliation/statement-1/transactions') return Promise.resolve({ data: { transactions: [{ id: 'item-1', transaction }] } });
      if (path === '/bank-reconciliation/item-1/register') return Promise.resolve({ data: { amount: 125, currency: 'SRD', tenant_name: 'Jane Doe' } });
      return Promise.reject(new Error(`Onverwachte aanvraag: ${path}`));
    });

    await act(async () => root.render(<KioskAdminPopup id="bankreconciliatie" Shell={Shell} onClose={() => {}} />));
    const input = host.querySelector('[data-testid="bank-reconciliation-file"]');
    Object.defineProperty(input, 'files', { configurable: true, value: [new File(['test'], 'afschrift.csv', { type: 'text/csv' })] });
    await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
    expect(host.querySelector('[data-testid="bank-reconciliation-amount"]').value).toBe('125');
    expect(host.querySelector('[data-testid="bank-reconciliation-tenant"]').value).toBe('tenant-1');
    expect(api.post).not.toHaveBeenCalledWith('/bank-reconciliation/item-1/register', expect.anything());
    await act(async () => host.querySelector('[data-testid="bank-reconciliation-register"]').click());
    expect(api.post).toHaveBeenCalledWith('/bank-reconciliation/item-1/register', expect.objectContaining({
      tenant_id: 'tenant-1', amount: 125, currency: 'SRD', bank_reference: 'PAY-1',
    }));
    expect(host.querySelector('[data-testid="bank-reconciliation-success"]')).not.toBeNull();
  });
});
