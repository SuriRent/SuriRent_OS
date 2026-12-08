import { act } from 'react';
import { createRoot } from 'react-dom/client';
import CustomerDisplay from './CustomerDisplay';
import { customerDisplayRequest } from '../../lib/customer-display';
import { Html5Qrcode } from 'html5-qrcode';

jest.mock('html5-qrcode', () => ({ Html5Qrcode: jest.fn() }));
jest.mock('../../lib/customer-display', () => ({
  ...jest.requireActual('../../lib/customer-display'), customerDisplayRequest: jest.fn(),
}));
jest.mock('../../components/StripePayElements', () => ({
  StripePayElements: ({ amountLabel }) => <div data-testid="customer-card-form">Kaartformulier {amountLabel}</div>,
}));

const id = 'a'.repeat(32);
const financialState = {
  revision: 'checkout-1', stage: 'method', tenant_name: 'Jan Pieterse', apartment: 'HUIS 1A',
  currency: 'SRD', total: 6000, lines: [{ key: 'inv-1', label: 'Huur augustus', amount: 6000, selected: true }],
  methods: ['contant', 'uni5pay_qr'], payment: null,
};
const reply = (state = financialState) => ({
  company_name: 'Kewalbansing', name: 'Kassa 1', connected: true, choosing: false, state,
});
let root, host, previous;
let scanner, scan;

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  sessionStorage.clear();
  localStorage.clear();
  window.history.replaceState({}, '', `/kiosk/klant?display=${id}#token=limited-token`);
  previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  customerDisplayRequest.mockResolvedValue(reply());
  scanner = {
    isScanning: true,
    start: jest.fn((camera, config, onScan) => { scan = onScan; return Promise.resolve(); }),
    stop: jest.fn(() => Promise.resolve()),
  };
  Html5Qrcode.mockImplementation(() => scanner);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  jest.useRealTimers();
  jest.restoreAllMocks();
  sessionStorage.clear();
  localStorage.clear();
  window.history.replaceState({}, '', '/');
  globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
});

test('fixed address scans the account QR and restores the verified pairing after reopening', async () => {
  window.history.replaceState({}, '', '/klantenscherm');
  await act(async () => root.render(<CustomerDisplay />));
  expect(host.querySelector('[data-testid="customer-display-setup"]')).not.toBeNull();
  await act(async () => host.querySelector('button').click());
  expect(scanner.start).toHaveBeenCalledTimes(1);
  customerDisplayRequest.mockResolvedValue(reply({
    ...financialState, payment: { kind: 'qr', method: 'uni5pay_qr', qr_image: 'data:image/png;base64,fixture' },
  }));
  await act(async () => scan(`https://app.surirent.sr/bedrijf/kiosk/klant?display=${id}#token=limited-token`));
  expect(scanner.stop).toHaveBeenCalledTimes(1);
  expect(localStorage.getItem('customer_display_active_id')).toBe(id);
  expect(host.querySelector('[data-testid="uni5pay-qr"]').getAttribute('src')).toBe('data:image/png;base64,fixture');
  expect(window.location.pathname).toBe('/klantenscherm');
  expect(window.location.search + window.location.hash).toBe('');
  await act(async () => root.unmount());
  customerDisplayRequest.mockClear();
  root = createRoot(host);
  await act(async () => root.render(<CustomerDisplay />));
  expect(customerDisplayRequest.mock.calls[0].slice(0, 2)).toEqual([id, 'limited-token']);
  expect(host.textContent).toContain('Kewalbansing');
});

test('invalid or revoked pairing is not saved and can be retried', async () => {
  window.history.replaceState({}, '', '/klantenscherm');
  await act(async () => root.render(<CustomerDisplay />));
  await act(async () => host.querySelector('button').click());
  await act(async () => scan('https://example.com/other'));
  expect(host.querySelector('[role="alert"]').textContent).toContain('geen geldige');
  expect(customerDisplayRequest).not.toHaveBeenCalled();
  customerDisplayRequest.mockRejectedValueOnce(new Error('Koppeling niet geldig.'));
  await act(async () => scan(`https://app.surirent.sr/kiosk/klant?display=${id}#token=bad-token`));
  expect(host.querySelector('[role="alert"]').textContent).toContain('Koppeling niet geldig');
  expect(localStorage.getItem('customer_display_active_id')).toBeNull();
  expect(localStorage.getItem(`customer_display_token_${id}`)).toBeNull();
  customerDisplayRequest.mockResolvedValue(reply());
  await act(async () => scan(`https://app.surirent.sr/kiosk/klant?display=${id}#token=valid-token`));
  expect(localStorage.getItem(`customer_display_token_${id}`)).toBe('valid-token');
});

test('camera failure offers manual pairing without exposing the token in the URL', async () => {
  window.history.replaceState({}, '', '/klantenscherm');
  scanner.start.mockRejectedValue(new Error('Permission denied'));
  await act(async () => root.render(<CustomerDisplay />));
  await act(async () => host.querySelector('button').click());
  expect(host.querySelector('[role="alert"]').textContent).toContain('Camera niet beschikbaar');
  const input = host.querySelector('#customer-display-pair-link');
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  await act(async () => {
    setValue.call(input, `https://app.surirent.sr/kiosk/klant?display=${id}#token=limited-token`);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => host.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  expect(host.textContent).toContain('Kewalbansing');
  expect(window.location.href).not.toContain('limited-token');
});

test('connection errors do not erase a saved pairing, and explicit re-pairing clears it', async () => {
  window.history.replaceState({}, '', '/klantenscherm');
  localStorage.setItem('customer_display_active_id', id);
  localStorage.setItem(`customer_display_token_${id}`, 'limited-token');
  customerDisplayRequest.mockRejectedValue(new Error('Offline'));
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  await act(async () => root.render(<CustomerDisplay />));
  expect(localStorage.getItem('customer_display_active_id')).toBe(id);
  await act(async () => host.querySelector('.cd-repair').click());
  expect(localStorage.getItem('customer_display_active_id')).toBeNull();
  expect(host.querySelector('[data-testid="customer-display-setup"]')).not.toBeNull();
});

test('paired customer chooses a method but cannot change amount or confirm cash received', async () => {
  await act(async () => root.render(<CustomerDisplay />));
  expect(host.textContent).toContain('Jan Pieterse');
  expect(host.querySelector('.cd-method-amount').textContent).toBe(host.querySelector('.cd-amount').textContent);
  expect(window.location.hash).toBe('');
  expect(customerDisplayRequest.mock.calls[0].slice(0, 2)).toEqual([id, 'limited-token']);
  expect(host.querySelector('[data-testid="customer-method-bank"]')).toBeNull();
  customerDisplayRequest.mockResolvedValueOnce({ accepted: true });
  await act(async () => host.querySelector('[data-testid="customer-method-contant"]').click());
  expect(customerDisplayRequest).toHaveBeenLastCalledWith(id, 'limited-token', '/method', {
    method: 'POST', body: JSON.stringify({ revision: 'checkout-1', method: 'contant' }),
  });
  expect(host.textContent).not.toContain('Betaling ontvangen');
  expect(host.querySelectorAll('input')).toHaveLength(0);
  expect(host.querySelector('[data-testid="customer-method-contant"]').disabled).toBe(true);
  customerDisplayRequest.mockResolvedValue(reply({ ...financialState, stage: 'confirm', revision: 'cash-confirm' }));
  await act(async () => jest.advanceTimersByTime(500));
  expect(host.textContent).toContain('Dit is nog geen betaalbewijs');
  expect(host.textContent).not.toContain('Betaling ontvangen');
  customerDisplayRequest.mockResolvedValue(reply({ ...financialState, stage: 'receipt', revision: 'receipt', receipt_number: 'KW-123' }));
  await act(async () => jest.advanceTimersByTime(500));
  expect(host.textContent).toContain('Betaling ontvangen');
  expect(host.textContent).toContain('KW-123');
});

test('customer receives the current checkout card form, not a second payment request', async () => {
  customerDisplayRequest.mockResolvedValue(reply({
    ...financialState, payment: { kind: 'card', method: 'creditcard', publishable_key: 'pk_test_fixture', client_secret: 'pi_fixture_secret', amount_label: '€100.00' },
  }));
  await act(async () => root.render(<CustomerDisplay />));
  expect(host.querySelector('[data-testid="customer-card-form"]').textContent).toContain('€100.00');
  expect(customerDisplayRequest).toHaveBeenCalledTimes(1);
  expect(customerDisplayRequest.mock.calls[0][2]).toBe('');
  expect(host.textContent).not.toContain('Betaling ontvangen');
});

test('paired display reopens with the same link after its browser session ends', async () => {
  await act(async () => root.render(<CustomerDisplay />));
  expect(window.location.hash).toBe('');
  expect(localStorage.getItem(`customer_display_token_${id}`)).toBe('limited-token');
  await act(async () => root.unmount());
  sessionStorage.clear();
  customerDisplayRequest.mockClear();
  root = createRoot(host);
  await act(async () => root.render(<CustomerDisplay />));
  expect(customerDisplayRequest.mock.calls[0].slice(0, 2)).toEqual([id, 'limited-token']);
  expect(host.textContent).toContain('Jan Pieterse');
});

test('existing session pairing is preserved in durable browser storage', async () => {
  window.history.replaceState({}, '', `/kiosk/klant?display=${id}`);
  sessionStorage.setItem(`customer_display_token_${id}`, 'existing-token');
  await act(async () => root.render(<CustomerDisplay />));
  expect(customerDisplayRequest.mock.calls[0].slice(0, 2)).toEqual([id, 'existing-token']);
  expect(localStorage.getItem(`customer_display_token_${id}`)).toBe('existing-token');
  expect(sessionStorage.getItem(`customer_display_token_${id}`)).toBeNull();
});

test('network loss immediately removes tenant and checkout data instead of showing an old QR', async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  await act(async () => root.render(<CustomerDisplay />));
  customerDisplayRequest.mockRejectedValue(new Error('Offline'));
  await act(async () => jest.advanceTimersByTime(500));
  expect(host.textContent).not.toContain('Jan Pieterse');
  expect(host.textContent).not.toContain('HUIS 1A');
  expect(host.textContent).toContain('betaal niet opnieuw');
  expect(host.querySelector('[data-testid="customer-method-contant"]')).toBeNull();
});

test('controller idle state returns to the company welcome screen without previous tenant details', async () => {
  customerDisplayRequest.mockResolvedValue(reply({ stage: 'idle', revision: 'idle' }));
  await act(async () => root.render(<CustomerDisplay />));
  expect(host.textContent).toContain('Welkom bij Kewalbansing');
  expect(host.textContent).not.toContain('Jan Pieterse');
});

test('company identity belongs to the paired business on every stage, never to the platform', async () => {
  const branded = { ...reply(), company_name: 'Eigen Woonbeheer N.V.' };
  customerDisplayRequest.mockResolvedValue(branded);
  await act(async () => root.render(<CustomerDisplay />));
  expect(host.querySelector('header h1').textContent).toBe('Eigen Woonbeheer N.V.');
  expect(host.querySelector('footer').textContent).toContain('Eigen Woonbeheer N.V.');
  expect(host.querySelector('.cd-thanks').textContent).toContain('Eigen Woonbeheer N.V.');
  expect(host.textContent).not.toContain('SuriRent');
  customerDisplayRequest.mockResolvedValue({ ...branded, state: { stage: 'idle', revision: 'idle' } });
  await act(async () => jest.advanceTimersByTime(500));
  expect(host.textContent).toContain('Welkom bij Eigen Woonbeheer N.V.');
});

test('invoice cards show actual dates and status, sorted oldest first without customer selection controls', async () => {
  customerDisplayRequest.mockResolvedValue(reply({ ...financialState, stage: 'overview', lines: [
    { key: 'future', label: 'Huur december 2026', amount: 8000, due_date: '2026-12-10', status: 'future' },
    { key: 'old', label: 'Huur oktober 2026', amount: 6000, due_date: '2026-10-10', status: 'overdue' },
    { key: 'current', label: 'Huur november 2026', amount: 8000, due_date: '2026-11-10', status: 'due' },
  ] }));
  await act(async () => root.render(<CustomerDisplay />));
  const cards = [...host.querySelectorAll('.cd-invoice')];
  expect(cards[0].textContent).toContain('Huur oktober 2026');
  expect(cards[0].textContent).toContain('Vervallen op 10 okt');
  expect(cards[0].textContent).toContain('Achterstallig');
  expect(cards[2].textContent).toContain('Komende termijn');
  expect(host.querySelector('.cd-amount-subtitle').textContent).toBe('2 openstaande posten');
  expect(host.querySelector('.cd-invoices').querySelectorAll('input, [aria-pressed], [role="checkbox"]')).toHaveLength(0);
  await act(async () => host.querySelector('.cd-invoice-open').click());
  expect(host.querySelector('.cd-invoice-list').textContent).toContain('Huur oktober 2026');
  expect(customerDisplayRequest.mock.calls.every((call) => call[2] === '')).toBe(true);
});

test('financial overview and amount card show the cashier total, without adding future invoices or portal actions', async () => {
  customerDisplayRequest.mockResolvedValue(reply({ ...financialState, stage: 'overview', total: 12000, lines: [
    { key: 'old-1', label: 'Augustus 2026', amount: 6000, status: 'overdue' },
    { key: 'old-2', label: 'September 2026', amount: 6000, status: 'overdue' },
    { key: 'future', label: 'Januari 2027', amount: 6000, status: 'future' },
  ] }));
  await act(async () => root.render(<CustomerDisplay />));
  expect(host.querySelector('#cd-invoices-title').textContent).toBe('Financieel overzicht');
  const total = host.querySelector('.cd-amount').textContent;
  expect(total).toContain('12.000');
  expect(host.querySelector('.cd-invoice-total strong').textContent).toBe(total);
  expect(host.querySelector('.cd-tenant-heading').textContent).toContain('Appt. HUIS 1A');
  expect(host.querySelector('.cd-amount-subtitle').textContent).toBe('2 openstaande posten');
  expect(host.textContent).not.toContain('Betalingsgeschiedenis');
  expect(host.textContent).not.toContain('Uitloggen');
  expect(customerDisplayRequest.mock.calls.every((call) => call[2] === '')).toBe(true);
});

test('all invoice pages remain reachable and capacity follows available height without changing checkout', async () => {
  let height = 196;
  jest.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function () {
    return this.classList.contains('cd-invoice-list') ? height : 0;
  });
  customerDisplayRequest.mockResolvedValue(reply({ ...financialState, stage: 'pay',
    lines: Array.from({ length: 7 }, (_, index) => ({ key: `line-${index}`, label: `Factuur ${index + 1}`, amount: 100, selected: true })),
  }));
  await act(async () => root.render(<CustomerDisplay />));
  expect(host.querySelectorAll('.cd-invoice')).toHaveLength(2);
  const seen = new Set();
  for (let page = 0; page < 4; page += 1) {
    host.querySelectorAll('.cd-invoice-title').forEach((label) => seen.add(label.textContent));
    if (page < 3) await act(async () => host.querySelector('[aria-label="Volgende facturen"]').click());
  }
  expect(seen.size).toBe(7);
  expect(host.querySelector('[aria-label="Volgende facturen"]').disabled).toBe(true);
  height = 98;
  await act(async () => window.dispatchEvent(new Event('resize')));
  expect(host.querySelectorAll('.cd-invoice')).toHaveLength(1);
  expect(host.querySelector('.cd-pagination').textContent).toContain('van 7');
  expect(customerDisplayRequest).toHaveBeenCalledTimes(1);
});

test('viewing invoice details keeps the same card form mounted and returning never creates another payment', async () => {
  customerDisplayRequest.mockResolvedValue(reply({ ...financialState, payment: {
    kind: 'card', method: 'creditcard', publishable_key: 'pk_test_fixture', client_secret: 'pi_fixture_secret',
  } }));
  await act(async () => root.render(<CustomerDisplay />));
  const form = host.querySelector('[data-testid="customer-card-form"]');
  await act(async () => host.querySelector('.cd-actions button').click());
  expect(host.querySelector('.cd-invoices')).not.toBeNull();
  expect(host.querySelector('.cd-payment-host').hidden).toBe(true);
  await act(async () => host.querySelector('.cd-actions button').click());
  expect(host.querySelector('[data-testid="customer-card-form"]')).toBe(form);
  expect(host.querySelector('.cd-payment-host').hidden).toBe(false);
  expect(customerDisplayRequest).toHaveBeenCalledTimes(1);
});

test('Uni5Pay QR opens in the branded view and can be reopened without starting another payment', async () => {
  const qr = 'data:image/png;base64,fixture';
  const payment = { kind: 'qr', method: 'uni5pay_qr', qr_image: qr, mode: 'test',
    url: 'https://payment.uni5pay.sr/pay/test', deep_link: 'uni5pay+://payment?qrcode=000201fixture' };
  customerDisplayRequest.mockResolvedValue(reply({ ...financialState, payment }));
  await act(async () => root.render(<CustomerDisplay />));
  expect(host.querySelector('[data-testid="uni5pay-qr"]').getAttribute('src')).toBe(qr);
  expect(host.querySelector('[data-testid="uni5pay-qr-card"]').textContent).toContain('Wij accepteren');
  expect(host.textContent).toContain('Testmodus');
  expect(host.querySelector('.cd-uni5pay-amount').textContent).toContain('6.000');
  expect(host.querySelector('.cd-uni5pay-links a').getAttribute('href')).toBe(payment.deep_link);
  expect(host.querySelector('.cd-uni5pay-links a:last-child').getAttribute('href')).toBe(payment.url);
  expect(host.textContent).not.toContain('SuriRent');
  expect(host.textContent).not.toContain('Betaling ontvangen');
  expect(document.activeElement).toBe(host.querySelector('.cd-uni5pay-close'));
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  expect(host.querySelector('.cd-payment-host').hidden).toBe(true);
  expect(host.textContent).toContain('Uw betaalverzoek blijft actief');
  await act(async () => host.querySelector('.cd-actions button').click());
  expect(host.querySelector('.cd-payment-host').hidden).toBe(false);
  expect(host.querySelector('[data-testid="uni5pay-qr"]').getAttribute('src')).toBe(qr);
  expect(customerDisplayRequest).toHaveBeenCalledTimes(1);
});

test('long provider messages remain fully accessible without showing another payment code or making requests', async () => {
  const message = 'Wacht op de verificatie van de provider en betaal niet opnieuw. '.repeat(9).slice(0, 600);
  customerDisplayRequest.mockResolvedValue(reply({ ...financialState, payment: {
    kind: 'error', method: 'mope', message, url: 'https://example.invalid/do-not-retry',
  } }));
  await act(async () => root.render(<CustomerDisplay />));
  let shown = '';
  for (let index = 0; index < 2; index += 1) {
    shown += host.querySelector('.cd-payment-error-message > p').textContent;
    const next = host.querySelector('[aria-label="Volgend deel van betaalmelding"]');
    if (next && !next.disabled) await act(async () => next.click());
  }
  expect(shown).toBe(message);
  expect(host.querySelector('.cd-qr-paper')).toBeNull();
  expect(host.querySelector('.cd-payment-link')).toBeNull();
  expect(customerDisplayRequest).toHaveBeenCalledTimes(1);
});
