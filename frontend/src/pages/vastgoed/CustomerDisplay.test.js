import { act } from 'react';
import { createRoot } from 'react-dom/client';
import CustomerDisplay from './CustomerDisplay';
import { customerDisplayRequest } from '../../lib/customer-display';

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

test('paired customer chooses a method but cannot change amount or confirm cash received', async () => {
  await act(async () => root.render(<CustomerDisplay />));
  expect(host.textContent).toContain('Jan Pieterse');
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
  expect(host.querySelector('.cd-invoices').querySelectorAll('button, input')).toHaveLength(0);
});
