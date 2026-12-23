import { act } from 'react';
import { createRoot } from 'react-dom/client';
import PosInvoiceSnapshot from './PosInvoiceSnapshot';
import { api } from '../../lib/api';

jest.mock('../../lib/api', () => ({
  api: { post: jest.fn(), get: jest.fn() },
  formatError: error => error.message,
}));

const connector = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
const key = 'surirent.pos.connectorPreference:company';
const valid = {
  state: 'snapshot_only', dispatch_allowed: false, connector_id: connector,
  invoice_id: 'invoice', amount_cents: 10015, currency: 'SRD',
  warnings: {
    invoice_reservation: false, rent_claim: false, online_checkout: false, unconfirmed_payment: false,
    provider_history: false, pos_operation: false, pos_preparation: false,
  },
};
let host, root, previous;

beforeEach(() => {
  jest.clearAllMocks();
  api.get.mockResolvedValue({ data: { online: false, fresh_for_ms: 0 } });
  window.localStorage.clear();
  window.sessionStorage.clear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  jest.restoreAllMocks();
  await act(async () => root.unmount());
  jest.useRealTimers();
  host.remove();
  globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
});

test('requires explicit acknowledgement before PIN beside online payment history', async () => {
  window.localStorage.setItem(key, connector);
  const confirm = jest.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  const original = Object.getOwnPropertyDescriptor(window, 'crypto');
  Object.defineProperty(window, 'crypto', { configurable: true, value: {
    randomUUID: () => '3b4cf0de-03f5-4cce-a3ec-e23359a4c02c',
  } });
  try {
    api.post.mockResolvedValueOnce({ data: {
      ...valid, authorization_available: true, trial_only: true, partial_authorization_available: true,
      online_review_authorization_available: true, online_review_claim_allowed: true,
      warnings: { ...valid.warnings, rent_claim: true, provider_history: true },
    } }).mockResolvedValueOnce({ data: {
      state: 'authorized_queued', connector_id: connector, invoice_id: 'invoice',
      amount_cents: 100, currency: 'SRD', transaction_id: 'transaction-1',
      authorization_expires_at: '2030-01-01T00:02:00Z',
    } });
    await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice"
      expectedAmountCents={100} expectedCurrency="SRD" />));
    await act(async () => host.querySelector('button').click());
    await act(async () => host.querySelector('[data-testid="pos-authorize-invoice"]').click());
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0][0]).toContain('dubbele betaling');
    await act(async () => host.querySelector('[data-testid="pos-authorize-invoice"]').click());
    expect(api.post.mock.calls[1][1].acknowledge_online_review).toBe(true);
  } finally {
    if (original) Object.defineProperty(window, 'crypto', original);
    else delete window.crypto;
  }
});

test.each([
  { online_review_claim_allowed: false, warnings: { rent_claim: true, provider_history: true } },
  { online_review_claim_allowed: true, warnings: { unconfirmed_payment: true, provider_history: true } },
  { online_review_claim_allowed: true, warnings: { online_checkout: true, provider_history: true } },
])('keeps unresolved payment conflicts blocked even with online review enabled', async changes => {
  window.localStorage.setItem(key, connector);
  api.post.mockResolvedValueOnce({ data: {
    ...valid, authorization_available: true, trial_only: true, partial_authorization_available: true,
    online_review_authorization_available: true, online_review_claim_allowed: changes.online_review_claim_allowed,
    warnings: { ...valid.warnings, ...changes.warnings },
  } });
  await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice"
    expectedAmountCents={100} expectedCurrency="SRD" />));
  await act(async () => host.querySelector('button').click());
  expect(host.querySelector('[data-testid="pos-authorize-invoice"]')).toBeNull();
});

test('automatically follows an authorized command without sending another payment', async () => {
  jest.useFakeTimers();
  window.localStorage.setItem(key, connector);
  jest.spyOn(window, 'confirm').mockReturnValue(true);
  const original = Object.getOwnPropertyDescriptor(window, 'crypto');
  Object.defineProperty(window, 'crypto', { configurable: true, value: {
    randomUUID: () => '3b4cf0de-03f5-4cce-a3ec-e23359a4c02c',
  } });
  const issued = { state: 'authorized_queued', connector_id: connector, invoice_id: 'invoice',
    amount_cents: 10015, currency: 'SRD', transaction_id: 'transaction-1',
    authorization_expires_at: '2030-01-01T00:02:00Z' };
  try {
    api.post.mockResolvedValueOnce({ data: { ...valid, authorization_available: true } })
      .mockResolvedValueOnce({ data: issued })
      .mockResolvedValueOnce({ data: { ...issued, status: 'waiting' } })
      .mockResolvedValueOnce({ data: { ...issued, status: 'dispatched' } })
      .mockResolvedValueOnce({ data: { ...issued, status: 'review' } });
    await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice"
      expectedAmountCents={10015} expectedCurrency="SRD" />));
    await act(async () => host.querySelector('button').click());
    await act(async () => host.querySelector('[data-testid="pos-authorize-invoice"]').click());
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('geen nieuwe betaalopdracht');
    await act(async () => jest.advanceTimersByTime(5000));
    expect(host.textContent).toContain('wacht op de connector');
    await act(async () => jest.advanceTimersByTime(5000));
    expect(host.textContent).toContain('terminaluitkomst is onzeker');
    await act(async () => jest.advanceTimersByTime(5000));
    expect(host.textContent).toContain('vereist handmatige controle');
    expect(host.textContent).toContain('geen betaalbewijs');
    expect(host.textContent).not.toContain('wordt kort automatisch opgehaald');
    await act(async () => jest.advanceTimersByTime(30000));
    expect(api.post).toHaveBeenCalledTimes(5);
    for (const [url, body] of api.post.mock.calls.slice(2)) {
      expect(url).toBe(`/kiosk/pos-live-connectors/${connector}/invoice-authorization-status`);
      expect(body).toEqual({ tenant_id: 'tenant', invoice_id: 'invoice', transaction_id: 'transaction-1' });
    }
  } finally {
    if (original) Object.defineProperty(window, 'crypto', original);
    else delete window.crypto;
  }
});

test('stops automatic status checks on error but permits a manual read-only recovery', async () => {
  jest.useFakeTimers();
  window.localStorage.setItem(key, connector);
  window.sessionStorage.setItem('surirent.pos.authorization:["company","tenant","invoice"]', JSON.stringify({
    version: 1, connector_id: connector, authorization_id: '3b4cf0de-03f5-4cce-a3ec-e23359a4c02c',
    amount_cents: 10015, currency: 'SRD',
  }));
  api.post.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ data: {
    invoice_id: 'invoice', connector_id: connector, transaction_id: 'transaction-1',
    amount_cents: 10015, currency: 'SRD', status: 'dispatched',
  } });
  await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice" />));
  await act(async () => jest.advanceTimersByTime(5000));
  expect(host.textContent).toContain('Status niet bevestigd');
  expect(host.textContent).toContain('Start geen andere betaling');
  await act(async () => jest.advanceTimersByTime(30000));
  expect(api.post).toHaveBeenCalledTimes(1);
  await act(async () => host.querySelector('[data-testid="pos-authorization-status"]').click());
  expect(host.textContent).toContain('terminaluitkomst is onzeker');
  expect(api.post).toHaveBeenCalledTimes(2);
  expect(api.post.mock.calls.every(([url]) => url.endsWith('/invoice-authorization-recover'))).toBe(true);
});

test('a manual error permanently stops the current automatic check even after a later manual success', async () => {
  jest.useFakeTimers();
  window.localStorage.setItem(key, connector);
  window.sessionStorage.setItem('surirent.pos.authorization:["company","tenant","invoice"]', JSON.stringify({
    version: 1, connector_id: connector, authorization_id: '3b4cf0de-03f5-4cce-a3ec-e23359a4c02c',
    amount_cents: 10015, currency: 'SRD',
  }));
  api.post.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ data: {
    invoice_id: 'invoice', connector_id: connector, transaction_id: 'transaction-1',
    amount_cents: 10015, currency: 'SRD', status: 'waiting',
  } });
  await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice" />));
  await act(async () => host.querySelector('[data-testid="pos-authorization-status"]').click());
  await act(async () => host.querySelector('[data-testid="pos-authorization-status"]').click());
  await act(async () => jest.advanceTimersByTime(30000));
  expect(api.post).toHaveBeenCalledTimes(2);
  expect(host.textContent).not.toContain('wordt kort automatisch opgehaald');
});

test('does not continue polling after the kiosk closes during a status request', async () => {
  jest.useFakeTimers();
  window.localStorage.setItem(key, connector);
  window.sessionStorage.setItem('surirent.pos.authorization:["company","tenant","invoice"]', JSON.stringify({
    version: 1, connector_id: connector, authorization_id: '3b4cf0de-03f5-4cce-a3ec-e23359a4c02c',
    amount_cents: 10015, currency: 'SRD',
  }));
  let finish;
  api.post.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice" />));
  await act(async () => jest.advanceTimersByTime(5000));
  await act(async () => root.render(null));
  await act(async () => finish({ data: {
    invoice_id: 'invoice', connector_id: connector, transaction_id: 'transaction-1',
    amount_cents: 10015, currency: 'SRD', status: 'waiting',
  } }));
  await act(async () => jest.advanceTimersByTime(30000));
  expect(api.post).toHaveBeenCalledTimes(1);
});

test('does not overlap automatic and manual status checks', async () => {
  jest.useFakeTimers();
  window.localStorage.setItem(key, connector);
  window.sessionStorage.setItem('surirent.pos.authorization:["company","tenant","invoice"]', JSON.stringify({
    version: 1, connector_id: connector, authorization_id: '3b4cf0de-03f5-4cce-a3ec-e23359a4c02c',
    amount_cents: 10015, currency: 'SRD',
  }));
  let finish;
  api.post.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice" />));
  await act(async () => jest.advanceTimersByTime(5000));
  expect(host.querySelector('[data-testid="pos-authorization-status"]').disabled).toBe(true);
  await act(async () => {
    host.querySelector('[data-testid="pos-authorization-status"]').click();
    jest.advanceTimersByTime(20000);
  });
  expect(api.post).toHaveBeenCalledTimes(1);
  await act(async () => finish({ data: {
    invoice_id: 'invoice', connector_id: connector, transaction_id: 'transaction-1',
    amount_cents: 10015, currency: 'SRD', status: 'review',
  } }));
  await act(async () => jest.advanceTimersByTime(30000));
  expect(api.post).toHaveBeenCalledTimes(1);
});

test('limits automatic status checks to two minutes and stops when the kiosk closes', async () => {
  jest.useFakeTimers();
  window.localStorage.setItem(key, connector);
  window.sessionStorage.setItem('surirent.pos.authorization:["company","tenant","invoice"]', JSON.stringify({
    version: 1, connector_id: connector, authorization_id: '3b4cf0de-03f5-4cce-a3ec-e23359a4c02c',
    amount_cents: 10015, currency: 'SRD',
  }));
  api.post.mockResolvedValue({ data: {
    invoice_id: 'invoice', connector_id: connector, transaction_id: 'transaction-1',
    amount_cents: 10015, currency: 'SRD', status: 'waiting',
  } });
  await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice" />));
  for (let i = 0; i < 24; i++) await act(async () => jest.advanceTimersByTime(5000));
  expect(api.post).toHaveBeenCalledTimes(23);
  expect(host.textContent).not.toContain('wordt kort automatisch opgehaald');
  expect(host.textContent).toContain('Automatische controle gestopt');
  await act(async () => root.render(null));
  await act(async () => jest.advanceTimersByTime(30000));
  expect(api.post).toHaveBeenCalledTimes(23);
});

test('reads the selected invoice through the saved connector without starting a payment', async () => {
  window.localStorage.setItem(key, connector);
  api.post.mockResolvedValue({ data: valid });
  await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice" />));
  expect(api.post).not.toHaveBeenCalled();
  await act(async () => host.querySelector('button').click());
  expect(api.post).toHaveBeenCalledWith(`/kiosk/pos-live-connectors/${connector}/invoice-snapshot`,
    { tenant_id: 'tenant', invoice_id: 'invoice' }, { timeout: 10000 });
  expect(host.textContent).toContain('SRD 100,15');
  expect(host.textContent).toContain('Momentopname; het saldo kan veranderen');
  expect(host.textContent).toContain('geen reservering of betaling');
  expect(host.textContent).toContain('bewijst niet dat betalen veilig is');
});

test.each([
  { ...valid, dispatch_allowed: true },
  { ...valid, state: 'queued' },
  { ...valid, invoice_id: 'other' },
  { ...valid, connector_id: 'other' },
  { ...valid, amount_cents: 1.5 },
  { ...valid, currency: 'XXX' },
  { ...valid, warnings: undefined },
  { ...valid, warnings: { ...valid.warnings, online_checkout: null } },
  { ...valid, warnings: { ...valid.warnings, pos_operation: 'onbekend' } },
  { ...valid, reservation_available: 'true' },
  { ...valid, authorization_available: 'true' },
  { ...valid, trial_only: 'true' },
])('rejects an invalid or mismatched response', async data => {
  window.localStorage.setItem(key, connector);
  api.post.mockResolvedValue({ data });
  await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice" />));
  await act(async () => host.querySelector('button').click());
  expect(host.textContent).toContain('Factuurcontrole niet beschikbaar');
  expect(host.textContent).not.toContain('Openstaand factuursaldo');
});

test('shows known payment history and incomplete checks without treating them as proof', async () => {
  window.localStorage.setItem(key, connector);
  api.post.mockResolvedValue({ data: {
    ...valid,
    warnings: { ...valid.warnings, online_checkout: true, provider_history: true, pos_operation: null },
  } });
  await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice" />));
  await act(async () => host.querySelector('button').click());
  expect(host.textContent).toContain('online betaalpoging loopt of vereist controle');
  expect(host.textContent).toContain('providerregistratie');
  expect(host.textContent).toContain('kan al zijn afgerond');
  expect(host.textContent).toContain('POS-historie is onvolledig');
  expect(host.textContent).toContain('bewijst niet dat betalen veilig is');
  expect(host.textContent).not.toContain('Binnen deze beperkte controle zijn geen registraties aangetroffen');
});

test('ignores a late response when the connector preference changes', async () => {
  window.localStorage.setItem(key, connector);
  let resolve;
  api.post.mockReturnValue(new Promise(res => { resolve = res; }));
  await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice" />));
  await act(async () => { host.querySelector('button').click(); });
  await act(async () => {
    window.localStorage.removeItem(key);
    window.dispatchEvent(new StorageEvent('storage', { key, newValue: null }));
  });
  await act(async () => resolve({ data: valid }));
  expect(host.textContent).not.toContain('Openstaand factuursaldo');
  expect(host.textContent).toContain('Kies eerst een POS-connector');
  expect(host.querySelector('[data-testid="pos-authorize-invoice"]')).toBeNull();
});

test('does not use a preference changed in the same browser tab', async () => {
  window.localStorage.setItem(key, connector);
  api.post.mockResolvedValue({ data: valid });
  await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice" />));
  window.localStorage.removeItem(key);
  await act(async () => host.querySelector('button').click());
  expect(api.post).not.toHaveBeenCalled();
  expect(host.textContent).toContain('connectorvoorkeur is gewijzigd');
});

test('only offers preparation when explicitly enabled and all history checks are complete', async () => {
  window.localStorage.setItem(key, connector);
  api.post.mockResolvedValueOnce({ data: valid })
    .mockResolvedValueOnce({ data: { ...valid, reservation_available: true, warnings: { ...valid.warnings, pos_operation: null } } })
    .mockResolvedValueOnce({ data: { ...valid, reservation_available: true, warnings: { ...valid.warnings, online_checkout: true } } })
    .mockResolvedValueOnce({ data: { ...valid, reservation_available: true } });
  await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice" />));
  for (let i = 0; i < 3; i++) {
    await act(async () => host.querySelector('button').click());
    expect(host.querySelector('[data-testid="pos-prepare-invoice"]')).toBeNull();
  }
  await act(async () => host.querySelector('button').click());
  expect(host.querySelector('[data-testid="pos-prepare-invoice"]')).not.toBeNull();
});

test('prepares an invoice once only after confirmation and makes clear that no payment was made', async () => {
  window.localStorage.setItem(key, connector);
  const confirm = jest.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  api.post.mockResolvedValueOnce({ data: { ...valid, reservation_available: true } })
    .mockResolvedValueOnce({ data: {
      state: 'coordinated_not_dispatchable', dispatch_allowed: false, connector_id: connector,
      invoice_id: 'invoice', amount_cents: 10015, currency: 'SRD',
    } });
  await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice" />));
  await act(async () => host.querySelector('button').click());
  await act(async () => host.querySelector('[data-testid="pos-prepare-invoice"]').click());
  expect(api.post).toHaveBeenCalledTimes(1);
  await act(async () => host.querySelector('[data-testid="pos-prepare-invoice"]').click());
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(confirm.mock.calls[0][0]).toContain('beheerder');
  expect(confirm.mock.calls[0][0]).toContain('SRD 100,15');
  expect(api.post).toHaveBeenLastCalledWith(`/kiosk/pos-live-connectors/${connector}/invoice-reservation`,
    { tenant_id: 'tenant', invoice_id: 'invoice', confirmation: 'prepare_without_payment',
      expected_amount_cents: 10015, expected_currency: 'SRD' }, { timeout: 10000 });
  expect(host.textContent).toContain('Voorbereid: SRD 100,15');
  expect(host.textContent).toContain('geen betaling gestart of geboekt');
  expect(host.querySelector('[data-testid="pos-prepare-invoice"]')).toBeNull();
  expect(host.querySelector('button').disabled).toBe(true);
});

test.each([
  null,
  { state: 'queued', dispatch_allowed: true, connector_id: connector, invoice_id: 'invoice', amount_cents: 10015, currency: 'SRD' },
  { state: 'coordinated_not_dispatchable', dispatch_allowed: false, connector_id: connector, invoice_id: 'invoice', amount_cents: 9000, currency: 'SRD' },
  { state: 'coordinated_not_dispatchable', dispatch_allowed: false, connector_id: connector, invoice_id: 'invoice', amount_cents: 10015, currency: 'USD' },
])('does not retry or report success for an uncertain or invalid preparation response', async data => {
  window.localStorage.setItem(key, connector);
  jest.spyOn(window, 'confirm').mockReturnValue(true);
  api.post.mockResolvedValueOnce({ data: { ...valid, reservation_available: true } });
  if (data === null) api.post.mockRejectedValueOnce(new Error('timeout'));
  else api.post.mockResolvedValueOnce({ data });
  await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice" />));
  await act(async () => host.querySelector('button').click());
  await act(async () => host.querySelector('[data-testid="pos-prepare-invoice"]').click());
  expect(host.textContent).toContain('kan zijn aangemaakt');
  expect(host.textContent).toContain('probeer niet opnieuw');
  expect(host.querySelector('[data-testid="pos-prepare-invoice"]')).toBeNull();
  expect(host.querySelector('button').disabled).toBe(true);
  expect(api.post).toHaveBeenCalledTimes(2);
});

test('keeps the uncertainty visible if the connector preference changes during preparation', async () => {
  window.localStorage.setItem(key, connector);
  jest.spyOn(window, 'confirm').mockReturnValue(true);
  let resolve;
  api.post.mockResolvedValueOnce({ data: { ...valid, reservation_available: true } })
    .mockReturnValueOnce(new Promise(res => { resolve = res; }));
  await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice" />));
  await act(async () => host.querySelector('button').click());
  await act(async () => { host.querySelector('[data-testid="pos-prepare-invoice"]').click(); });
  await act(async () => {
    window.localStorage.removeItem(key);
    window.dispatchEvent(new StorageEvent('storage', { key, newValue: null }));
  });
  await act(async () => resolve({ data: {
    state: 'coordinated_not_dispatchable', dispatch_allowed: false, connector_id: connector,
    invoice_id: 'invoice', amount_cents: 10015, currency: 'SRD',
  } }));
  expect(host.textContent).toContain('kan zijn aangemaakt');
  expect(host.textContent).not.toContain('Voorbereid:');
});

test('does not prepare if the connector changes while confirmation is open', async () => {
  window.localStorage.setItem(key, connector);
  jest.spyOn(window, 'confirm').mockImplementation(() => {
    window.localStorage.removeItem(key);
    return true;
  });
  api.post.mockResolvedValueOnce({ data: { ...valid, reservation_available: true } });
  await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice" />));
  await act(async () => host.querySelector('button').click());
  await act(async () => host.querySelector('[data-testid="pos-prepare-invoice"]').click());
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain('connectorvoorkeur is gewijzigd');
});

test('does not submit overlapping preparations', async () => {
  window.localStorage.setItem(key, connector);
  jest.spyOn(window, 'confirm').mockReturnValue(true);
  let resolve;
  api.post.mockResolvedValueOnce({ data: { ...valid, reservation_available: true } })
    .mockReturnValueOnce(new Promise(res => { resolve = res; }));
  await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice" />));
  await act(async () => host.querySelector('button').click());
  await act(async () => {
    const button = host.querySelector('[data-testid="pos-prepare-invoice"]');
    button.click();
    button.click();
  });
  expect(api.post).toHaveBeenCalledTimes(2);
  await act(async () => resolve({ data: {
    state: 'coordinated_not_dispatchable', dispatch_allowed: false, connector_id: connector,
    invoice_id: 'invoice', amount_cents: 10015, currency: 'SRD',
  } }));
  expect(host.textContent).toContain('Voorbereid:');
});

test('only offers PIN authorization when enabled and all warnings are clear', async () => {
  window.localStorage.setItem(key, connector);
  api.post.mockResolvedValueOnce({ data: valid })
    .mockResolvedValueOnce({ data: { ...valid, authorization_available: true, warnings: { ...valid.warnings, pos_operation: null } } })
    .mockResolvedValueOnce({ data: { ...valid, authorization_available: true } });
  await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice"
    expectedAmountCents={10015} expectedCurrency="SRD" />));
  for (let i = 0; i < 2; i++) {
    await act(async () => host.querySelector('button').click());
    expect(host.querySelector('[data-testid="pos-authorize-invoice"]')).toBeNull();
  }
  await act(async () => host.querySelector('button').click());
  expect(host.querySelector('[data-testid="pos-authorize-invoice"]')).not.toBeNull();
});

test('authorizes a PIN command once after confirmation without claiming payment', async () => {
  window.localStorage.setItem(key, connector);
  const confirm = jest.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  const uuid = '3b4cf0de-03f5-4cce-a3ec-e23359a4c02c';
  const original = Object.getOwnPropertyDescriptor(window, 'crypto');
  Object.defineProperty(window, 'crypto', { configurable: true, value: { randomUUID: () => uuid } });
  try {
    api.post.mockResolvedValueOnce({ data: { ...valid, authorization_available: true } })
      .mockResolvedValueOnce({ data: {
        state: 'authorized_queued', connector_id: connector, invoice_id: 'invoice',
        amount_cents: 10015, currency: 'SRD', transaction_id: 'transaction-1',
        authorization_expires_at: '2030-01-01T00:02:00Z',
      } });
    await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice"
      expectedAmountCents={10015} expectedCurrency="SRD" />));
    await act(async () => host.querySelector('button').click());
    await act(async () => host.querySelector('[data-testid="pos-authorize-invoice"]').click());
    expect(api.post).toHaveBeenCalledTimes(1);
    await act(async () => host.querySelector('[data-testid="pos-authorize-invoice"]').click());
    expect(confirm.mock.calls[1][0]).toContain('echte betaling');
    expect(api.post).toHaveBeenLastCalledWith(`/kiosk/pos-live-connectors/${connector}/invoice-authorization`, {
      tenant_id: 'tenant', invoice_id: 'invoice', confirmation: 'authorize_terminal_payment',
      authorization_id: uuid, expected_amount_cents: 10015, expected_balance_cents: 10015, expected_currency: 'SRD',
    }, { timeout: 10000 });
    expect(host.textContent).toContain('PIN-opdracht toegestaan');
    expect(host.textContent).toContain('geen bevestiging van betaling of boeking');
    expect(host.querySelector('[data-testid="pos-authorize-invoice"]')).toBeNull();
    expect(host.querySelector('button').disabled).toBe(true);
  } finally {
    if (original) Object.defineProperty(window, 'crypto', original);
    else delete window.crypto;
  }
});

test('authorizes a partial amount against the separately confirmed invoice balance', async () => {
  window.localStorage.setItem(key, connector);
  jest.spyOn(window, 'confirm').mockReturnValue(true);
  const uuid = '3b4cf0de-03f5-4cce-a3ec-e23359a4c02c';
  const original = Object.getOwnPropertyDescriptor(window, 'crypto');
  Object.defineProperty(window, 'crypto', { configurable: true, value: { randomUUID: () => uuid } });
  try {
    api.post.mockResolvedValueOnce({ data: { ...valid, authorization_available: true, partial_authorization_available: true } })
      .mockResolvedValueOnce({ data: {
        state: 'authorized_queued', connector_id: connector, invoice_id: 'invoice',
        amount_cents: 100, currency: 'SRD', transaction_id: 'transaction-1',
        authorization_expires_at: '2030-01-01T00:02:00Z',
      } });
    await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice"
      expectedAmountCents={100} expectedCurrency="SRD" />));
    await act(async () => host.querySelector('button').click());
    await act(async () => host.querySelector('[data-testid="pos-authorize-invoice"]').click());
    expect(window.confirm.mock.calls[0][0]).toContain('SRD 1,00');
    expect(api.post.mock.calls[1][1]).toMatchObject({
      expected_amount_cents: 100, expected_balance_cents: 10015, expected_currency: 'SRD',
    });
  } finally {
    if (original) Object.defineProperty(window, 'crypto', original);
    else delete window.crypto;
  }
});

test.each([
  [undefined, 100, 'SRD'],
  [false, 100, 'SRD'],
  [true, 200, 'SRD'],
  [true, 100, 'USD'],
])('does not offer an unavailable or out-of-scope partial PIN payment', async (enabled, amount, currency) => {
  window.localStorage.setItem(key, connector);
  api.post.mockResolvedValueOnce({ data: { ...valid, currency, authorization_available: true,
    partial_authorization_available: enabled } });
  await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice"
    expectedAmountCents={amount} expectedCurrency={currency} />));
  await act(async () => host.querySelector('button').click());
  expect(host.querySelector('[data-testid="pos-authorize-invoice"]')).toBeNull();
  expect(host.textContent).toContain('Deze PIN-deelbetaling is niet beschikbaar');
  expect(api.post).toHaveBeenCalledTimes(1);
});

test('does not offer a full invoice payment when trial-only mode is active', async () => {
  window.localStorage.setItem(key, connector);
  api.post.mockResolvedValueOnce({ data: { ...valid, authorization_available: true,
    partial_authorization_available: true, trial_only: true } });
  await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice"
    expectedAmountCents={10015} expectedCurrency="SRD" />));
  await act(async () => host.querySelector('button').click());
  expect(host.querySelector('[data-testid="pos-authorize-invoice"]')).toBeNull();
  expect(host.textContent).toContain('Deze PIN-deelbetaling is niet beschikbaar');
});

test('recovers an uncertain authorization after remount without sending it again', async () => {
  window.localStorage.setItem(key, connector);
  jest.spyOn(window, 'confirm').mockReturnValue(true);
  const original = Object.getOwnPropertyDescriptor(window, 'crypto');
  const authorizationId = '3b4cf0de-03f5-4cce-a3ec-e23359a4c02c';
  Object.defineProperty(window, 'crypto', { configurable: true, value: { randomUUID: () => authorizationId } });
  const onAuthorizationStarted = jest.fn();
  const props = { companyId: 'company', tenantId: 'tenant', invoiceId: 'invoice',
    expectedAmountCents: 10015, expectedCurrency: 'SRD', onAuthorizationStarted };
  try {
    api.post.mockResolvedValueOnce({ data: { ...valid, authorization_available: true } })
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ data: { invoice_id: 'invoice', connector_id: connector, transaction_id: 'transaction-1',
        amount_cents: 10015, currency: 'SRD', status: 'dispatched' } });
    await act(async () => root.render(<PosInvoiceSnapshot {...props} />));
    await act(async () => host.querySelector('button').click());
    await act(async () => host.querySelector('[data-testid="pos-authorize-invoice"]').click());
    expect(host.textContent).toContain('kan zijn aangemaakt of gestart');
    await act(async () => root.render(null));
    await act(async () => root.render(<PosInvoiceSnapshot {...props} />));
    expect(onAuthorizationStarted).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('kan zijn aangemaakt of gestart');
    expect(host.querySelector('[data-testid="pos-authorize-invoice"]')).toBeNull();
    await act(async () => host.querySelector('[data-testid="pos-authorization-status"]').click());
    expect(api.post).toHaveBeenLastCalledWith(`/kiosk/pos-live-connectors/${connector}/invoice-authorization-recover`, {
      tenant_id: 'tenant', invoice_id: 'invoice', authorization_id: authorizationId,
    }, { timeout: 10000 });
    expect(host.textContent).toContain('terminaluitkomst is onzeker');
    expect(host.textContent).toContain('geen betaalbewijs');
    expect(api.post).toHaveBeenCalledTimes(3);
  } finally {
    if (original) Object.defineProperty(window, 'crypto', original);
    else delete window.crypto;
  }
});

test('does not send an authorization when the recovery reference cannot be saved', async () => {
  window.localStorage.setItem(key, connector);
  jest.spyOn(window, 'confirm').mockReturnValue(true);
  const crypto = Object.getOwnPropertyDescriptor(window, 'crypto');
  const storage = Object.getOwnPropertyDescriptor(window, 'sessionStorage');
  Object.defineProperty(window, 'crypto', { configurable: true, value: {
    randomUUID: () => '3b4cf0de-03f5-4cce-a3ec-e23359a4c02c',
  } });
  Object.defineProperty(window, 'sessionStorage', { configurable: true, value: {
    getItem: () => null, setItem: () => { throw new Error('storage unavailable'); },
  } });
  try {
    api.post.mockResolvedValueOnce({ data: { ...valid, authorization_available: true } });
    await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice"
      expectedAmountCents={10015} expectedCurrency="SRD" />));
    await act(async () => host.querySelector('button').click());
    await act(async () => host.querySelector('[data-testid="pos-authorize-invoice"]').click());
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('niet veilig worden voorbereid');
    expect(host.querySelector('[data-testid="pos-authorize-invoice"]')).toBeNull();
  } finally {
    if (crypto) Object.defineProperty(window, 'crypto', crypto);
    else delete window.crypto;
    if (storage) Object.defineProperty(window, 'sessionStorage', storage);
    else delete window.sessionStorage;
  }
});

test('blocks a malformed saved authorization without trying another payment', async () => {
  window.localStorage.setItem(key, connector);
  window.sessionStorage.setItem('surirent.pos.authorization:["company","tenant","invoice"]', '{invalid');
  const onAuthorizationStarted = jest.fn();
  await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice"
    expectedAmountCents={10015} expectedCurrency="SRD" onAuthorizationStarted={onAuthorizationStarted} />));
  expect(onAuthorizationStarted).toHaveBeenCalledTimes(1);
  expect(host.querySelector('button').disabled).toBe(true);
  expect(host.querySelector('[data-testid="pos-authorization-status"]')).toBeNull();
  expect(host.textContent).toContain('onleesbaar');
  expect(api.post).not.toHaveBeenCalled();
});

test.each(['timeout', 'invalid', 'preference'])('does not retry an uncertain PIN authorization: %s', async mode => {
  window.localStorage.setItem(key, connector);
  jest.spyOn(window, 'confirm').mockReturnValue(true);
  const original = Object.getOwnPropertyDescriptor(window, 'crypto');
  Object.defineProperty(window, 'crypto', {
    configurable: true, value: { randomUUID: () => '3b4cf0de-03f5-4cce-a3ec-e23359a4c02c' },
  });
  try {
    let resolve;
    api.post.mockResolvedValueOnce({ data: { ...valid, authorization_available: true } });
    if (mode === 'timeout') api.post.mockRejectedValueOnce(new Error('timeout'));
    else if (mode === 'invalid') api.post.mockResolvedValueOnce({ data: { state: 'authorized_queued' } });
    else api.post.mockReturnValueOnce(new Promise(res => { resolve = res; }));
    await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice"
      expectedAmountCents={10015} expectedCurrency="SRD" />));
    await act(async () => host.querySelector('button').click());
    await act(async () => {
      const button = host.querySelector('[data-testid="pos-authorize-invoice"]');
      button.click();
      button.click();
    });

    if (mode === 'preference') {
      await act(async () => {
        window.localStorage.removeItem(key);
        window.dispatchEvent(new StorageEvent('storage', { key, newValue: null }));
      });
      await act(async () => resolve({ data: { state: 'authorized_queued' } }));
    }
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('kan zijn aangemaakt of gestart');
    expect(host.textContent).toContain('probeer niet opnieuw');
    expect(host.querySelector('[data-testid="pos-authorize-invoice"]')).toBeNull();
  } finally {
    if (original) Object.defineProperty(window, 'crypto', original);
    else delete window.crypto;
  }
});

test.each([[10016, 'SRD'], [10015, 'USD'], [null, 'SRD'], [0, 'SRD']])(
  'does not offer PIN for an invalid amount or currency', async (amount, currency) => {
    window.localStorage.setItem(key, connector);
    api.post.mockResolvedValueOnce({ data: { ...valid, authorization_available: true } });
    await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice"
      expectedAmountCents={amount} expectedCurrency={currency} />));
    await act(async () => host.querySelector('button').click());
    expect(host.querySelector('[data-testid="pos-authorize-invoice"]')).toBeNull();
    expect(host.textContent).toContain('niet hoger dan het openstaande factuursaldo');
    expect(api.post).toHaveBeenCalledTimes(1);
  },
);

test.each([
  ['waiting', 'wacht op de connector'],
  ['dispatched', 'terminaluitkomst is onzeker'],
  ['review', 'vereist handmatige controle'],
  ['cancelled', 'autorisatie geannuleerd'],
  ['invalid', 'Status niet bevestigd'],
  ['timeout', 'Status niet bevestigd'],
])('checks existing authorization without treating %s as payment proof', async (status, message) => {
  window.localStorage.setItem(key, connector);
  jest.spyOn(window, 'confirm').mockReturnValue(true);
  const original = Object.getOwnPropertyDescriptor(window, 'crypto');
  Object.defineProperty(window, 'crypto', { configurable: true, value: {
    randomUUID: () => '3b4cf0de-03f5-4cce-a3ec-e23359a4c02c',
  } });
  const issued = { state: 'authorized_queued', connector_id: connector, invoice_id: 'invoice',
    amount_cents: 10015, currency: 'SRD', transaction_id: 'transaction-1',
    authorization_expires_at: '2030-01-01T00:02:00Z' };
  try {
    api.post.mockResolvedValueOnce({ data: { ...valid, authorization_available: true } })
      .mockResolvedValueOnce({ data: issued });
    if (status === 'timeout') api.post.mockRejectedValueOnce(new Error('timeout'));
    else api.post.mockResolvedValueOnce({ data: {
      ...issued, status, ...(status === 'invalid' ? { amount_cents: 1 } : {}),
    } });
    await act(async () => root.render(<PosInvoiceSnapshot companyId="company" tenantId="tenant" invoiceId="invoice"
      expectedAmountCents={10015} expectedCurrency="SRD" />));
    await act(async () => host.querySelector('button').click());
    await act(async () => host.querySelector('[data-testid="pos-authorize-invoice"]').click());
    await act(async () => host.querySelector('[data-testid="pos-authorization-status"]').click());
    expect(api.post).toHaveBeenLastCalledWith(`/kiosk/pos-live-connectors/${connector}/invoice-authorization-status`,
      { tenant_id: 'tenant', invoice_id: 'invoice', transaction_id: 'transaction-1' }, { timeout: 10000 });
    expect(host.textContent).toContain(message);
    expect(host.textContent).toContain('geen bevestiging van betaling of boeking');
    expect(host.textContent).toContain('Start geen andere betaling');
    expect(host.querySelector('[data-testid="pos-authorize-invoice"]')).toBeNull();
    expect(api.post).toHaveBeenCalledTimes(3);
  } finally {
    if (original) Object.defineProperty(window, 'crypto', original);
    else delete window.crypto;
  }
});
