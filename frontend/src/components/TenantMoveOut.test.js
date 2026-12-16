import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../lib/api';
import { ArchivedTenants, OutstandingDebtsModal, TenantMoveOutModal } from './TenantMoveOut';
import { DepositReceiptScreen } from './KasgeldReceipt';
import { useApiSWR } from '../lib/swr';
import { useAuth } from '../lib/auth';
import * as embedConfirm from './EmbedConfirm';

Object.defineProperty(globalThis, 'crypto', { value: require('crypto').webcrypto, configurable: true });

jest.mock('../lib/api', () => ({
  api: { get: jest.fn(), post: jest.fn() },
  formatError: (error) => error.message,
  fmtMoney: (amount, currency) => `${currency} ${Number(amount).toFixed(2)}`,
}));
jest.mock('../lib/swr', () => ({ useApiSWR: jest.fn() }));
jest.mock('../lib/auth', () => ({ useAuth: jest.fn() }));
jest.mock('./PrintChoiceMenu', () => ({
  PrintChoiceMenu: () => null,
  usePrintOptions: () => ({ builtIn: false, bt: false, others: [{ id: 'printer-1', name: 'Testprinter' }] }),
}));
jest.mock('../lib/kiosk-print', () => ({ apkBridge: jest.fn(), apkPrintMessage: jest.fn() }));
jest.mock('../lib/bt-printer', () => ({ printLinesBluetooth: jest.fn() }));
jest.mock('./KtpPrintToast', () => ({ trackKtpJob: jest.fn() }));
jest.mock('./KioskUni5PayPanel', () => ({
  __esModule: true, default: ({ onPaid }) => <button data-testid="mock-online-paid" onClick={() => onPaid('verified-id')}>Betaald</button>,
}));
jest.mock('./KioskOnlinePaymentPanels', () => ({
  KioskMopePanel: ({ onPaid }) => <button data-testid="mock-online-paid" onClick={() => onPaid('verified-id')}>Betaald</button>,
  KioskStripePanel: ({ onPaid }) => <button data-testid="mock-online-paid" onClick={() => onPaid('verified-id')}>Betaald</button>,
}));
jest.mock('./KioskEmployee', () => ({ getKioskEmployee: () => null }));
jest.mock('./KeyboardSafeModal', () => {
  const Modal = ({ children, testId }) => <div data-testid={testId}>{children}</div>;
  Modal.Header = Modal.Body = Modal.Footer = ({ children }) => <div>{children}</div>;
  return { __esModule: true, default: Modal };
});
jest.mock('./KasgeldReceipt', () => ({
  DepositReceiptScreen: jest.fn(),
}));
jest.mock('../pages/vastgoed/admin/Deposits', () => ({
  DamageRows: () => null,
  SumRow: ({ label, value }) => <p>{label}: {value}</p>,
}));

const find = (id) => document.querySelector(`[data-testid="${id}"]`);
const click = async (node) => act(async () => node.click());
const tenant = { id: 'tenant-1', name: 'Testhuurder', apartment_number: 'HUIS 3A' };
const disabledPaymentConfigs = {
  '/kiosk/stripe/config': { enabled: false, methods: [] },
  '/kiosk/mope/config': { enabled: false },
  '/kiosk/uni5pay/config': { enabled: false, methods: [] },
};
const enabledPaymentConfigs = {
  '/kiosk/stripe/config': { enabled: true, methods: ['card', 'ideal'] },
  '/kiosk/mope/config': { enabled: true },
  '/kiosk/uni5pay/config': { enabled: true, methods: ['qr', 'link'], hosted_qr_supported: true },
};

beforeEach(() => {
  jest.clearAllMocks();
  useAuth.mockReturnValue({ user: { role: 'admin' } });
  useApiSWR.mockImplementation((key) => ({ data: disabledPaymentConfigs[key] }));
  DepositReceiptScreen.mockImplementation(({ onDone }) => <button data-testid="deposit-receipt-done" onClick={onDone}>Klaar</button>);
  api.get.mockImplementation(async (path) => path === '/kiosk/debt-payment-options' ? { data: { online_supported: true } } : { data: {
    deposit_amount: 6000, currency: 'SRD',
    arrears_items: [{ invoice_id: 'invoice-1', label: 'Huur', amount: 15000 }],
  } });
});

async function setup({ amountDue = 8750, refundAmount = 0, currency = 'SRD' } = {}) {
  api.post.mockImplementation((path) => {
    if (path === '/tenants/tenant-1/move-out') return Promise.resolve({ data: {
      deposit: { id: 'deposit-1', currency, amount_due: amountDue, refund_amount: refundAmount },
    } });
    if (path === '/kiosk/tenants/tenant-1/settle-debt') return Promise.resolve({ data: {
      payment_id: 'payment-1', amount: amountDue, currency,
    } });
    return Promise.reject(new Error(`Unexpected request: ${path}`));
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const onDone = jest.fn();
  await act(async () => root.render(<TenantMoveOutModal tenant={tenant} onClose={jest.fn()} onDone={onDone} />));
  return {
    onDone,
    cleanup: async () => {
      await act(async () => root.unmount());
      host.remove();
      globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    },
  };
}

async function completeMoveOut() {
  expect(find('moveout-collect-debt')).toBeNull();
  await click(find('moveout-next'));
  expect(api.post).not.toHaveBeenCalled();
  await click(find('moveout-submit'));
}

test('collects the server-confirmed remaining debt directly after move-out, only on explicit payment confirmation', async () => {
  const { onDone, cleanup } = await setup({ currency: 'USD' });
  try {
    await completeMoveOut();
    await click(find('moveout-collect-debt'));
    expect(find('settle-debt-amount').textContent).toBe('USD 8750.00');
    expect(find('settle-debt-modal').textContent).toContain(tenant.name);
    expect(api.post).toHaveBeenCalledTimes(1);
    await click(find('settle-debt-method-bank'));
    expect(api.post).toHaveBeenCalledTimes(1);
    await click(find('settle-debt-confirm'));
    expect(api.post).toHaveBeenLastCalledWith('/kiosk/tenants/tenant-1/settle-debt', {
      method: 'bank', operator_name: null,
    });
    expect(find('settle-debt-paid-amount').textContent).toBe('USD 8750.00');
    expect(onDone).not.toHaveBeenCalled();
    await click(find('settle-debt-done'));
    expect(onDone).toHaveBeenCalledTimes(1);
  } finally { await cleanup(); }
});

test('cancelling debt collection returns to the departure receipt without recording payment or repeating move-out', async () => {
  const { onDone, cleanup } = await setup();
  try {
    await completeMoveOut();
    expect(DepositReceiptScreen.mock.calls.at(-1)[0].autoPrint).toBe(true);
    await click(find('moveout-collect-debt'));
    await click([...find('settle-debt-modal').querySelectorAll('button')].find((button) => button.textContent === 'Annuleren'));
    expect(find('moveout-receipt-modal')).not.toBeNull();
    expect(find('moveout-collect-debt')).not.toBeNull();
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(onDone).not.toHaveBeenCalled();
    expect(DepositReceiptScreen.mock.calls.at(-1)[0].autoPrint).toBe(false);
    await click(find('moveout-collect-debt'));
    expect(find('settle-debt-amount').textContent).toBe('SRD 8750.00');
    expect(api.post).toHaveBeenCalledTimes(1);
  } finally { await cleanup(); }
});

test.each([0, 1000])('does not offer debt collection when no debt remains (refund %s)', async (refundAmount) => {
  const { onDone, cleanup } = await setup({ amountDue: 0, refundAmount });
  try {
    await completeMoveOut();
    expect(find('moveout-receipt-modal')).not.toBeNull();
    expect(find('moveout-collect-debt')).toBeNull();
    await click(find('deposit-receipt-done'));
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledTimes(1);
  } finally { await cleanup(); }
});

test('returning to a receipt can suppress automatic printing while preserving manual printing', async () => {
  const ActualReceipt = jest.requireActual('./KasgeldReceipt').DepositReceiptScreen;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const createObjectURL = URL.createObjectURL;
  const revokeObjectURL = URL.revokeObjectURL;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  URL.createObjectURL = jest.fn(() => 'blob:receipt');
  URL.revokeObjectURL = jest.fn();
  jest.useFakeTimers();
  api.get.mockResolvedValue({ data: new Blob() });
  api.post.mockResolvedValue({ data: { job_id: 'job-1' } });
  const deposit = { id: 'deposit-1', currency: 'SRD', amount_due: 8750, status: 'settled' };
  try {
    await act(async () => root.render(<ActualReceipt deposit={deposit} />));
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenLastCalledWith('/kiosk/deposits/deposit-1/remote-print', { printer_id: 'printer-1' });
    await act(async () => root.render(null));
    await act(async () => root.render(<ActualReceipt deposit={deposit} autoPrint={false} />));
    expect(api.post).toHaveBeenCalledTimes(1);
    await click(find('deposit-print-ktp'));
    expect(api.post).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    jest.clearAllTimers();
    jest.useRealTimers();
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

const archivedTenants = [
  { id: 'old-debt', name: 'Eerdere huurder', archived_apartment_number: 'HUIS 1A', move_out_date: '2026-10-01', outstanding_after_move_out: 9000, currency_at_move_out: 'SRD' },
  { id: 'other-debt', name: 'Andere huurder', archived_apartment_number: 'HUIS 2B', outstanding_after_move_out: 125, currency_at_move_out: 'USD' },
  { id: 'paid', name: 'Betaalde huurder', outstanding_after_move_out: 0 },
  { id: 'no-debt', name: 'Zonder schuld' },
];

async function setupOutstanding({ data = archivedTenants, error, archive = false, user = { role: 'admin' }, configs = disabledPaymentConfigs } = {}) {
  const mutate = jest.fn();
  useApiSWR.mockImplementation((key) => key === '/tenants/archived' ? { data, error, mutate } : { data: configs[key] });
  useAuth.mockReturnValue({ user });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const onClose = jest.fn();
  const render = async () => act(async () => root.render(archive
    ? <ArchivedTenants />
    : <OutstandingDebtsModal onClose={onClose} />));
  await render();
  return {
    mutate, render,
    cleanup: async () => {
      await act(async () => root.unmount());
      host.remove();
      globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    },
  };
}

async function searchOutstanding(value) {
  await act(async () => {
    const input = find('outstanding-debts-search');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

test('lists only outstanding former tenants, including old departures, and searches by name or previous apartment', async () => {
  const { cleanup } = await setupOutstanding();
  try {
    expect(useApiSWR).toHaveBeenCalledWith('/tenants/archived');
    expect(find('archived-tenant-old-debt').textContent).toContain('SRD 9000.00');
    expect(find('archived-tenant-other-debt').textContent).toContain('USD 125.00');
    expect(find('archived-tenant-paid')).toBeNull();
    expect(find('archived-tenant-no-debt')).toBeNull();
    expect(find('archived-reactivate-old-debt')).toBeNull();
    expect(find('archived-delete-old-debt')).toBeNull();
    await searchOutstanding(' huis 1a ');
    expect(find('archived-tenant-old-debt')).not.toBeNull();
    expect(find('archived-tenant-other-debt')).toBeNull();
    await searchOutstanding('ANDERE');
    expect(find('archived-tenant-old-debt')).toBeNull();
    expect(find('archived-tenant-other-debt')).not.toBeNull();
    await searchOutstanding('Onbekend');
    expect(find('archived-empty').textContent).toBe('Geen huurders gevonden.');
    expect(api.post).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('SMS sends only after confirmation, keeps the debt open and prevents repeated sends in the same form', async () => {
  const { cleanup, mutate } = await setupOutstanding({
    data: [{ ...archivedTenants[0], phone: '+5978123456' }], configs: enabledPaymentConfigs,
  });
  try {
    api.post.mockResolvedValue({ data: { ok: true, message: 'De SMS is aangeboden voor verzending.' } });
    await click(find('archived-settle-old-debt'));
    await click(find('settle-debt-sms'));
    expect(api.post).not.toHaveBeenCalled();
    expect(find('settle-debt-modal').textContent).toContain('+5978123456');
    expect(find('settle-debt-confirm').disabled).toBe(true);
    await click(find('settle-debt-sms-confirm'));
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/tenants/old-debt/debt-checkout/sms');
    expect(find('settle-debt-sms-sent').textContent).toContain('blijft open');
    expect(find('settle-debt-sms')).toBeNull();
    expect(find('settle-debt-receipt')).toBeNull();
    expect(find('settle-debt-amount').textContent).toBe('SRD 9000.00');
    expect(mutate).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('SMS delivery uncertainty blocks another send and never clears the debt', async () => {
  const { cleanup } = await setupOutstanding({
    data: [{ ...archivedTenants[0], phone: '+5978123456' }], configs: enabledPaymentConfigs,
  });
  try {
    api.post.mockRejectedValue(new Error('SMS niet bevestigd'));
    await click(find('archived-settle-old-debt'));
    await click(find('settle-debt-sms'));
    await click(find('settle-debt-sms-confirm'));
    expect(find('settle-debt-error').textContent).toContain('SMS niet bevestigd');
    expect(find('settle-debt-modal').textContent).toContain('Controleer eerst de SMS-geschiedenis');
    expect(find('settle-debt-sms')).toBeNull();
    expect(find('settle-debt-sms-confirm')).toBeNull();
    expect(find('settle-debt-receipt')).toBeNull();
    expect(api.post).toHaveBeenCalledTimes(1);
  } finally { await cleanup(); }
});

test('repeated clicks while sending cannot create duplicate SMS requests', async () => {
  const { cleanup } = await setupOutstanding({
    data: [{ ...archivedTenants[0], phone: '+5978123456' }], configs: enabledPaymentConfigs,
  });
  let finish;
  api.post.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  try {
    await click(find('archived-settle-old-debt'));
    await click(find('settle-debt-sms'));
    await act(async () => {
      find('settle-debt-sms-confirm').click();
      find('settle-debt-sms-confirm').click();
    });
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(find('settle-debt-sms-confirm').disabled).toBe(true);
    await act(async () => finish({ data: { message: 'De SMS is aangeboden voor verzending.' } }));
    expect(find('settle-debt-sms-sent')).not.toBeNull();
  } finally { await cleanup(); }
});

test.each([
  { phone: null, configs: enabledPaymentConfigs },
  { phone: '+5978123456', configs: disabledPaymentConfigs },
])('SMS requires a saved phone and configured online payment method (%j)', async ({ phone, configs }) => {
  const { cleanup } = await setupOutstanding({ data: [{ ...archivedTenants[0], phone }], configs });
  try {
    await click(find('archived-settle-old-debt'));
    expect(find('settle-debt-sms').disabled).toBe(true);
    expect(api.post).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('collects an old debt from the shortcut and refreshes the list after completing the receipt', async () => {
  const { mutate, render, cleanup } = await setupOutstanding();
  api.post.mockResolvedValue({ data: { payment_id: 'paid-old-debt', amount: 9000, currency: 'SRD' } });
  try {
    await click(find('archived-settle-old-debt'));
    expect(find('settle-debt-amount').textContent).toBe('SRD 9000.00');
    expect(api.post).not.toHaveBeenCalled();
    await click(find('settle-debt-confirm'));
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/kiosk/tenants/old-debt/settle-debt', {
      method: 'contant', operator_name: null, cash_request_id: expect.any(String), expected_amount: 9000,
    });
    expect(mutate).not.toHaveBeenCalled();
    await click(find('settle-debt-done'));
    expect(mutate).toHaveBeenCalledTimes(1);
    useApiSWR.mockReturnValue({ data: [{ ...archivedTenants[0], outstanding_after_move_out: 0 }], mutate });
    await render();
    expect(find('settle-debt-receipt')).toBeNull();
    expect(find('archived-tenant-old-debt')).toBeNull();
    expect(find('archived-empty').textContent).toBe('Geen openstaande restschulden.');
  } finally { await cleanup(); }
});

test('asks before collecting cash while an online debt payment is pending', async () => {
  const { cleanup } = await setupOutstanding();
  const confirm = jest.spyOn(embedConfirm, 'hostConfirm').mockResolvedValue(true);
  api.post.mockRejectedValueOnce({ response: { status: 409, data: { detail: {
    code: 'online_payment_risk', message: 'Online betaling loopt nog.',
  } } } }).mockResolvedValueOnce({ data: { payment_id: 'paid-old-debt', amount: 9000, currency: 'SRD' } });
  try {
    await click(find('archived-settle-old-debt'));
    await click(find('settle-debt-confirm'));
    expect(confirm).toHaveBeenCalledWith('Online betaling loopt nog.');
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(api.post.mock.calls[1][1]).toEqual({
      ...api.post.mock.calls[0][1], acknowledge_online_payment_risk: true,
    });
    expect(find('settle-debt-receipt')).not.toBeNull();
  } finally { confirm.mockRestore(); await cleanup(); }
});

test('does not collect cash when the online payment warning is declined', async () => {
  const { cleanup } = await setupOutstanding();
  const confirm = jest.spyOn(embedConfirm, 'hostConfirm').mockResolvedValue(false);
  api.post.mockRejectedValueOnce({ response: { status: 409, data: { detail: {
    code: 'online_payment_risk', message: 'Online betaling loopt nog.',
  } } } });
  try {
    await click(find('archived-settle-old-debt'));
    await click(find('settle-debt-confirm'));
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(find('settle-debt-error').textContent).toContain('niet geregistreerd');
    expect(find('settle-debt-receipt')).toBeNull();
  } finally { confirm.mockRestore(); await cleanup(); }
});

test('cancelling old-debt collection keeps the outstanding tenant in the list without a payment', async () => {
  const { mutate, cleanup } = await setupOutstanding();
  try {
    await click(find('archived-settle-old-debt'));
    await click([...find('settle-debt-modal').querySelectorAll('button')].find((button) => button.textContent === 'Annuleren'));
    expect(find('outstanding-debts-modal')).not.toBeNull();
    expect(find('archived-settle-old-debt')).not.toBeNull();
    expect(find('settle-debt-modal')).toBeNull();
    expect(api.post).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('shows a loading failure instead of an empty debt list', async () => {
  const { cleanup } = await setupOutstanding({ data: null, error: new Error('Restschulden niet bereikbaar') });
  try {
    expect(document.querySelector('[role="alert"]').textContent).toBe('Restschulden niet bereikbaar');
    expect(find('archived-empty')).toBeNull();
  } finally { await cleanup(); }
});

test('the normal archive still includes paid tenants and its existing management actions', async () => {
  const { cleanup } = await setupOutstanding({ archive: true });
  try {
    expect(find('archived-tenant-paid')).not.toBeNull();
    expect(find('archived-tenant-no-debt')).not.toBeNull();
    expect(find('archived-reactivate-old-debt')).not.toBeNull();
    expect(find('archived-delete-old-debt')).not.toBeNull();
    expect(find('outstanding-debts-search')).toBeNull();
  } finally { await cleanup(); }
});

async function fillWriteOffReason(value) {
  await act(async () => {
    const input = find('writeoff-reason');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const writeOffEntry = {
  id: 'write-off-1', amount: 9000, currency: 'SRD', reason: 'Herinneringen zonder reactie',
  created_at: '2026-12-04T17:00:00Z', created_by: 'admin-1', created_by_name: 'Beheerder',
};

test('requires a reason and a separate confirmation before writing off, then refreshes the debt list', async () => {
  const { mutate, render, cleanup } = await setupOutstanding();
  api.post.mockResolvedValue({ data: { ok: true, write_off: writeOffEntry } });
  try {
    await click(find('archived-writeoff-old-debt'));
    expect(find('writeoff-debt-modal').textContent).toContain('SRD 9000.00');
    expect(find('writeoff-debt-modal').textContent).toContain('geen betaling of kasuitgave');
    expect(find('writeoff-next').disabled).toBe(true);
    await fillWriteOffReason('  ');
    expect(find('writeoff-next').disabled).toBe(true);
    await fillWriteOffReason('  Herinneringen zonder reactie  ');
    await click(find('writeoff-next'));
    expect(find('writeoff-confirmation')).not.toBeNull();
    expect(api.post).not.toHaveBeenCalled();
    await click(find('writeoff-confirm'));
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/tenants/old-debt/write-off-debt', {
      expected_amount: 9000, reason: 'Herinneringen zonder reactie',
    });
    expect(find('writeoff-debt-modal')).toBeNull();
    expect(find('writeoff-success').textContent).toContain('SRD 9000.00 voor Eerdere huurder afgeboekt als oninbaar');
    expect(mutate).toHaveBeenCalledTimes(1);
    useApiSWR.mockReturnValue({ data: [{ ...archivedTenants[0], outstanding_after_move_out: 0, debt_write_offs: [writeOffEntry] }], mutate });
    await render();
    expect(find('archived-tenant-old-debt')).toBeNull();
    expect(find('archived-empty').textContent).toBe('Geen openstaande restschulden.');
  } finally { await cleanup(); }
});

test('can go back and cancel writing off without changing the debt or recording a payment', async () => {
  const { mutate, cleanup } = await setupOutstanding();
  try {
    await click(find('archived-writeoff-old-debt'));
    await fillWriteOffReason('Nog niet besluiten');
    await click(find('writeoff-next'));
    await click(find('writeoff-back'));
    expect(find('writeoff-reason').value).toBe('Nog niet besluiten');
    await click(find('writeoff-back'));
    expect(find('writeoff-debt-modal')).toBeNull();
    expect(find('archived-settle-old-debt')).not.toBeNull();
    expect(api.post).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('a failed write-off stays visible and does not remove the debt or show success', async () => {
  const { mutate, cleanup } = await setupOutstanding();
  api.post.mockRejectedValue(new Error('De restschuld is ondertussen gewijzigd.'));
  try {
    await click(find('archived-writeoff-old-debt'));
    await fillWriteOffReason('Herinneringen zonder reactie');
    await click(find('writeoff-next'));
    await click(find('writeoff-confirm'));
    expect(find('writeoff-error').textContent).toBe('De restschuld is ondertussen gewijzigd.');
    expect(find('writeoff-confirm').disabled).toBe(false);
    expect(find('archived-tenant-old-debt')).not.toBeNull();
    expect(find('writeoff-success')).toBeNull();
    expect(mutate).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test.each([
  { role: 'admin' }, { role: 'superadmin' }, { role: 'boekhouder' }, { role: 'admin', staff: true },
])('allows the write-off action for $role', async (user) => {
  const { cleanup } = await setupOutstanding({ user });
  try {
    expect(find('archived-writeoff-old-debt')).not.toBeNull();
    expect(find('archived-writeoff-paid')).toBeNull();
  } finally { await cleanup(); }
});

test.each([
  { role: 'staff' }, { role: 'kiosk' },
])('does not expose writing off to employees or kiosk-only sessions: %j', async (user) => {
  const { cleanup } = await setupOutstanding({ user });
  try {
    expect(find('archived-writeoff-old-debt')).toBeNull();
  } finally { await cleanup(); }
});

test('retains the write-off amount, reason and responsible user in the archive and prevents deletion', async () => {
  const data = [{ ...archivedTenants[0], outstanding_after_move_out: 0, debt_write_offs: [writeOffEntry] }];
  const { cleanup } = await setupOutstanding({ archive: true, data });
  useApiSWR.mockImplementation((key) => ({ data: key === '/tenants/archived' ? data : [] }));
  try {
    expect(find('archived-delete-old-debt')).toBeNull();
    expect(find('archived-settle-old-debt')).toBeNull();
    await click(find('archived-toggle-old-debt'));
    const history = find('archived-writeoff-record-write-off-1');
    expect(history.textContent).toContain('Afgeboekt als oninbaar: SRD 9000.00');
    expect(history.textContent).toContain(writeOffEntry.reason);
    expect(history.textContent).toContain('Door Beheerder');
    expect(history.textContent).toContain('Geen betaling of kasbeweging');
  } finally { await cleanup(); }
});

test('debt collection follows configured methods and does not offer unconfigured PIN payments', async () => {
  const { cleanup } = await setupOutstanding({ configs: enabledPaymentConfigs });
  try {
    await click(find('archived-settle-old-debt'));
    for (const method of ['contant', 'bank', 'creditcard', 'ideal', 'mope', 'uni5pay_qr', 'uni5pay_link']) {
      expect(find(`settle-debt-method-${method}`)).not.toBeNull();
    }
    expect(find('settle-debt-method-pin')).toBeNull();
  } finally { await cleanup(); }
});

test('disabled online providers are hidden and Uni5Pay is not offered for USD', async () => {
  const { cleanup } = await setupOutstanding({ configs: enabledPaymentConfigs });
  try {
    await click(find('archived-settle-other-debt'));
    expect(find('settle-debt-method-creditcard')).not.toBeNull();
    expect(find('settle-debt-method-uni5pay_qr')).toBeNull();
    expect(find('settle-debt-method-uni5pay_link')).toBeNull();
  } finally { await cleanup(); }
  const disabled = await setupOutstanding();
  try {
    await click(find('archived-settle-old-debt'));
    expect(find('settle-debt-method-creditcard')).toBeNull();
    expect(find('settle-debt-method-mope')).toBeNull();
    expect(find('settle-debt-method-uni5pay_qr')).toBeNull();
  } finally { await disabled.cleanup(); }
});

test.each([
  ['creditcard', 'stripe_payment_intent_id'], ['ideal', 'stripe_payment_intent_id'],
  ['mope', 'mope_payment_request_id'], ['uni5pay_qr', 'uni5pay_transaction_id'], ['uni5pay_link', 'uni5pay_transaction_id'],
])('books %s only after online confirmation and passes its provider proof', async (method, proofField) => {
  const { cleanup } = await setupOutstanding({ configs: enabledPaymentConfigs });
  api.post.mockResolvedValue({ data: { payment_id: 'payment-1', amount: 9000, currency: 'SRD' } });
  try {
    await click(find('archived-settle-old-debt'));
    await click(find(`settle-debt-method-${method}`));
    await click(find('settle-debt-confirm'));
    expect(api.post).not.toHaveBeenCalled();
    await click(find('mock-online-paid'));
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/kiosk/tenants/old-debt/settle-debt', {
      method, [proofField]: 'verified-id', operator_name: null,
    });
    expect(find('settle-debt-receipt')).not.toBeNull();
  } finally { await cleanup(); }
});

test('never starts charging online when the connected backend has not been upgraded', async () => {
  const { cleanup } = await setupOutstanding({ configs: enabledPaymentConfigs });
  api.get.mockRejectedValue({ response: { status: 404 } });
  try {
    await click(find('archived-settle-old-debt'));
    await click(find('settle-debt-method-uni5pay_qr'));
    await click(find('settle-debt-confirm'));
    expect(find('mock-online-paid')).toBeNull();
    expect(find('settle-debt-error').textContent).toContain('backend moet worden bijgewerkt');
    expect(api.post).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('retries booking an online payment with the same proof rather than charging again', async () => {
  const { cleanup } = await setupOutstanding({ configs: enabledPaymentConfigs });
  api.post.mockRejectedValueOnce(new Error('Netwerkfout')).mockResolvedValueOnce({ data: { payment_id: 'payment-1', amount: 9000, currency: 'SRD' } });
  try {
    await click(find('archived-settle-old-debt'));
    await click(find('settle-debt-method-uni5pay_qr'));
    await click(find('settle-debt-confirm'));
    await click(find('mock-online-paid'));
    expect(find('settle-debt-error').textContent).toContain('Online betaald, maar nog niet verwerkt');
    expect(find('settle-debt-method-bank').disabled).toBe(true);
    await click(find('settle-debt-confirm'));
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(api.post.mock.calls[0]).toEqual(api.post.mock.calls[1]);
    expect(find('settle-debt-receipt')).not.toBeNull();
  } finally { await cleanup(); }
});

test('an online payment already in progress survives settings changes without switching its method', async () => {
  const configs = { ...enabledPaymentConfigs };
  const { cleanup, render } = await setupOutstanding({ configs });
  api.post.mockResolvedValue({ data: { payment_id: 'payment-1', amount: 9000, currency: 'SRD' } });
  try {
    await click(find('archived-settle-old-debt'));
    await click(find('settle-debt-method-uni5pay_qr'));
    await click(find('settle-debt-confirm'));
    configs['/kiosk/uni5pay/config'] = { enabled: false, methods: [] };
    await render();
    expect(find('settle-debt-method-uni5pay_qr')).toBeNull();
    await click(find('mock-online-paid'));
    expect(api.post).toHaveBeenCalledWith('/kiosk/tenants/old-debt/settle-debt', {
      method: 'uni5pay_qr', uni5pay_transaction_id: 'verified-id', operator_name: null,
    });
  } finally { await cleanup(); }
});

test('a provider-config failure is visible without blocking standard cash collection or exposing that provider', async () => {
  const { cleanup } = await setupOutstanding();
  useApiSWR.mockImplementation((key) => key === '/tenants/archived'
    ? { data: archivedTenants }
    : { error: new Error('Betaalinstellingen niet bereikbaar') });
  try {
    await click(find('archived-settle-old-debt'));
    expect(find('settle-debt-modal').textContent).toContain('Betaalinstellingen niet bereikbaar');
    expect(find('settle-debt-method-contant')).not.toBeNull();
    expect(find('settle-debt-method-bank')).not.toBeNull();
    expect(find('settle-debt-confirm').disabled).toBe(false);
    expect(find('settle-debt-method-uni5pay_qr')).toBeNull();
  } finally { await cleanup(); }
});
