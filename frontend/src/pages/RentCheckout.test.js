import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../lib/api';
import { setIosStatusBar } from '../lib/ios-status-bar';
import { createRentCheckoutReceipt } from '../lib/rentCheckoutReceipt';
import RentCheckout from './RentCheckout';
import RentCheckoutSmsDialog from '../components/RentCheckoutSmsDialog';

jest.mock('react-router-dom', () => ({ useParams: () => ({ token: 'a'.repeat(32) }) }));
jest.mock('../lib/api', () => ({
  api: { get: jest.fn(), post: jest.fn() },
  fmtMoney: (amount, currency) => `${currency} ${amount}`,
  formatError: (error) => error.message,
  MONTHS_NL: ['jan', 'feb', 'mrt', 'apr', 'mei', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'],
}));
jest.mock('../components/StripePayElements', () => ({
  StripePayElements: ({ onPaid }) => <button onClick={onPaid}>Provider zegt betaald</button>,
}));
jest.mock('../lib/ios-status-bar', () => ({
  setIosStatusBar: jest.fn(),
}));
jest.mock('../lib/rentCheckoutReceipt', () => ({
  createRentCheckoutReceipt: jest.fn(),
}));

const invoice = { id: 'invoice-a', invoice_number: 'F001', period_month: 12, period_year: 2026, remaining_amount: 100, currency: 'SRD' };
const open = { status: 'open', company_name: 'Landlord A', amount: 100, currency: 'SRD',
  invoices: [invoice], methods: [{ id: 'creditcard', label: 'Creditcard', mode: 'test' }] };
const pending = { ...open, status: 'pending', methods: [],
  payment: { client_secret: 'fixture-secret', publishable_key: 'pk_test_fixture', amount_eur_cents: 250, mode: 'test' } };
const tokenPath = `/public/rent-checkouts/${'a'.repeat(32)}`;
let host, root, previousAct;

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  api.get.mockResolvedValue({ data: open });
  api.post.mockResolvedValue({ data: pending });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
  jest.useRealTimers();
});

const render = async (component = <RentCheckout />) => act(async () => root.render(<StrictMode>{component}</StrictMode>));
const click = async (button) => act(async () => button.click());
const button = (text) => [...document.querySelectorAll('button')].find((item) => item.textContent.includes(text));

test('opening a personal checkout never starts a payment automatically', async () => {
  await render();
  expect(host.textContent).toContain('Landlord A');
  expect(host.textContent).toContain('SRD 100');
  expect(host.textContent).toContain('Testmodus');
  expect(host.textContent).toContain('afgerekend in EUR');
  expect(api.get).toHaveBeenCalledWith(tokenPath, { headers: { 'Cache-Control': 'no-cache' } });
  expect(api.post).not.toHaveBeenCalled();
});

test('checkout uses its own browser background and restores the previous page colors', async () => {
  const htmlColor = document.documentElement.style.backgroundColor;
  const bodyColor = document.body.style.backgroundColor;
  const meta = document.createElement('meta');
  meta.name = 'theme-color';
  meta.content = '#ff5c00';
  document.head.appendChild(meta);
  setIosStatusBar.mockImplementation((color) => {
    document.querySelectorAll('meta[name="theme-color"]').forEach((item) => item.setAttribute('content', color));
  });
  document.documentElement.style.backgroundColor = '#ff5c00';
  document.body.style.backgroundColor = '#ff5c00';
  try {
    await render();
    expect(document.documentElement.style.backgroundColor).toBe('rgb(11, 47, 96)');
    expect(document.body.style.backgroundColor).toBe('rgb(11, 47, 96)');
    expect(setIosStatusBar).toHaveBeenCalledWith('#0b2f60');
    expect(meta.content).toBe('#0b2f60');
    await render(<div />);
    expect(document.documentElement.style.backgroundColor).toBe('rgb(255, 92, 0)');
    expect(document.body.style.backgroundColor).toBe('rgb(255, 92, 0)');
    expect(meta.content).toBe('#ff5c00');
  } finally {
    document.documentElement.style.backgroundColor = htmlColor;
    document.body.style.backgroundColor = bodyColor;
    meta.remove();
  }
});

test.each([
  ['open', 'Uw restschuld betalen'],
  ['paid', 'Restschuldbetaling ontvangen'],
  ['settled', 'Deze restschuld staat niet meer open'],
])('residual debt checkout displays the right context for %s without active rent invoices', async (status, text) => {
  api.get.mockResolvedValue({ data: { ...open, kind: 'restschuld', status, invoices: [], receipt_number: 'B002' } });
  await render();
  expect(host.textContent).toContain(text);
  expect(host.textContent).toContain('Restschuld na vertrek');
  expect(host.textContent).not.toContain('Deze huurfacturen zijn inmiddels voldaan');
  expect(api.post).not.toHaveBeenCalled();
});

test('installment checkout shows only the overdue terms and their total', async () => {
  api.get.mockResolvedValue({ data: {
    ...open, kind: 'termijnen', amount: 30, invoices: [],
    installments: [{ sequence: 1, due_date: '2026-01-01', amount: 30 }],
  } });
  await render();
  expect(host.textContent).toContain('Achterstallige termijnen betalen');
  expect(host.textContent).toContain('toekomstige termijnen niet');
  expect(host.textContent).toContain('Termijn 1');
  expect(host.textContent).toContain('SRD 30');
  expect(api.post).not.toHaveBeenCalled();
});

test('only the backend can confirm payment and polling never creates another request', async () => {
  await render();
  await click(button('Betalen met Creditcard'));
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(api.post).toHaveBeenCalledWith(`${tokenPath}/payment`, { method: 'creditcard', invoice_ids: ['invoice-a'] });
  api.get.mockResolvedValue({ data: pending });
  await click(button('Provider zegt betaald'));
  expect(host.textContent).not.toContain('Betaling gelukt!');
  api.get.mockResolvedValue({ data: { ...pending, status: 'paid', receipt_number: 'B001', payment: undefined } });
  await act(async () => jest.advanceTimersByTime(4000));
  expect(host.textContent).toContain('Betaling gelukt!');
  expect(host.textContent).toContain('Bonnummer: B001');
  expect(button('Betaalbewijs opslaan')).toBeDefined();
  expect(api.post).toHaveBeenCalledTimes(1);
});

test('selecting invoices changes the total and sends only the selected IDs', async () => {
  api.get.mockResolvedValue({ data: { ...open, amount: 150,
    invoices: [invoice, { ...invoice, id: 'invoice-b', invoice_number: 'F002', remaining_amount: 50 }] } });
  await render();
  expect(host.textContent).toContain('SRD 150');
  await click(host.querySelector('input'));
  expect(host.textContent).toContain('SRD 50');
  await click(button('Betalen met Creditcard'));
  expect(api.post).toHaveBeenCalledWith(`${tokenPath}/payment`, { method: 'creditcard', invoice_ids: ['invoice-b'] });
});

test('a confirmed partial payment allows returning to remaining invoices', async () => {
  api.get.mockResolvedValue({ data: { ...open, status: 'paid', can_continue: true, receipt_number: 'B001' } });
  api.post.mockResolvedValue({ data: open });
  await render();
  expect(host.textContent).toContain('Bonnummer: B001');
  await click(button('Overige facturen betalen'));
  expect(api.post).toHaveBeenCalledWith(`${tokenPath}/continue`);
  expect(host.textContent).toContain('Kies de facturen');
});

test('saving a confirmed receipt downloads the generated PDF without starting a payment', async () => {
  const paid = { ...open, status: 'paid', receipt_number: 'B001' };
  const save = jest.fn();
  createRentCheckoutReceipt.mockReturnValue({ save });
  api.get.mockResolvedValue({ data: paid });
  await render();
  await click(button('Betaalbewijs opslaan'));
  expect(createRentCheckoutReceipt).toHaveBeenCalledWith(paid);
  expect(save).toHaveBeenCalledWith('SuriRent-betaalbewijs.pdf');
  expect(api.post).not.toHaveBeenCalled();
});

test('saving a receipt surfaces download errors', async () => {
  createRentCheckoutReceipt.mockImplementation(() => { throw new Error('PDF generation failed'); });
  api.get.mockResolvedValue({ data: { ...open, status: 'paid', receipt_number: 'B001' } });
  await render();
  await click(button('Betaalbewijs opslaan'));
  expect(host.querySelector('[role="alert"]').textContent).toContain('kon niet worden opgeslagen');
});

test('saving a receipt offers the PDF to the device share sheet', async () => {
  const originalShare = Object.getOwnPropertyDescriptor(navigator, 'share');
  const originalCanShare = Object.getOwnPropertyDescriptor(navigator, 'canShare');
  const share = jest.fn().mockResolvedValue(undefined);
  const save = jest.fn();
  Object.defineProperty(navigator, 'share', { configurable: true, value: share });
  Object.defineProperty(navigator, 'canShare', { configurable: true, value: () => true });
  createRentCheckoutReceipt.mockReturnValue({ output: () => new Blob(['PDF']), save });
  api.get.mockResolvedValue({ data: { ...open, status: 'paid', receipt_number: 'B001' } });
  try {
    await render();
    await click(button('Betaalbewijs opslaan'));
    expect(share).toHaveBeenCalledWith(expect.objectContaining({
      files: [expect.objectContaining({ name: 'SuriRent-betaalbewijs.pdf', type: 'application/pdf' })],
    }));
    expect(save).not.toHaveBeenCalled();
  } finally {
    if (originalShare) Object.defineProperty(navigator, 'share', originalShare);
    else delete navigator.share;
    if (originalCanShare) Object.defineProperty(navigator, 'canShare', originalCanShare);
    else delete navigator.canShare;
  }
});

test('returning to an existing link payment resumes it without creating or redirecting automatically', async () => {
  api.get.mockResolvedValue({ data: { ...pending, payment: { url: 'https://pay.example.test/existing' } } });
  await render();
  expect(host.querySelector('a').href).toBe('https://pay.example.test/existing');
  expect(host.textContent).toContain('Start geen tweede betaling');
  expect(api.post).not.toHaveBeenCalled();
});

test('verification errors stay visible and manual retry checks only the existing payment', async () => {
  api.get.mockResolvedValue({ data: pending });
  await render();
  api.get.mockRejectedValueOnce(new Error('Provider niet bereikbaar. Betaal niet opnieuw.'));
  await act(async () => jest.advanceTimersByTime(4000));
  expect(host.querySelector('[role="alert"]').textContent).toContain('Betaal niet opnieuw');
  await click(button('Opnieuw controleren'));
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(api.post).not.toHaveBeenCalled();
});

test('an uncertain start is surfaced and its existing request is reloaded', async () => {
  await render();
  api.post.mockRejectedValueOnce(new Error('Aanvraag niet bevestigd'));
  api.get.mockResolvedValue({ data: { ...open, status: 'review', methods: [] } });
  await click(button('Betalen met Creditcard'));
  expect(host.textContent).toContain('Aanvraag niet bevestigd');
  expect(host.textContent).toContain('Betaal niet opnieuw');
  expect(button('Creditcard')).toBeUndefined();
  expect(api.post).toHaveBeenCalledTimes(1);
});

test('choosing a payment method does not start payment until explicitly confirmed', async () => {
  api.get.mockResolvedValue({ data: { ...open, methods: [
    { id: 'creditcard', label: 'Creditcard', mode: 'test' },
    { id: 'uni5pay_link', label: 'Uni5Pay+', mode: 'test' },
  ] } });
  await render();
  await click(host.querySelector('[data-testid="rent-method-uni5pay_link"]'));
  expect(api.post).not.toHaveBeenCalled();
  expect(host.querySelector('[data-testid="rent-method-uni5pay_link"]').getAttribute('aria-pressed')).toBe('true');
  await click(button('Betalen met Uni5Pay+'));
  expect(api.post).toHaveBeenCalledWith(`${tokenPath}/payment`, { method: 'uni5pay_link', invoice_ids: ['invoice-a'] });
});

test('payment stays disabled until an open invoice is selected', async () => {
  await render();
  await click(host.querySelector('input[type="checkbox"]'));
  expect(button('Betalen met Creditcard').disabled).toBe(true);
  expect(host.textContent).toContain('Selecteer minimaal één openstaande factuur');
  expect(api.post).not.toHaveBeenCalled();
});

test.each(['review', 'settled', 'failed'])('%s does not claim this checkout payment succeeded', async (status) => {
  api.get.mockResolvedValue({ data: { ...open, status, methods: [] } });
  await render();
  expect(host.textContent).not.toContain('Betaling gelukt!');
  expect(button('Creditcard')).toBeUndefined();
  expect(api.post).not.toHaveBeenCalled();
});

test('expired links show an explicit error and no payment methods', async () => {
  api.get.mockRejectedValue(new Error('Deze betaallink is verlopen'));
  await render();
  expect(host.querySelector('[role="alert"]').textContent).toContain('verlopen');
  expect(button('Creditcard')).toBeUndefined();
});

test('unmounting stops status polling', async () => {
  api.get.mockResolvedValue({ data: pending });
  await render();
  const calls = api.get.mock.calls.length;
  await act(async () => root.render(null));
  await act(async () => jest.advanceTimersByTime(8000));
  expect(api.get).toHaveBeenCalledTimes(calls);
});

test('SMS requires explicit confirmation and sends only the selected invoice IDs', async () => {
  const onClose = jest.fn();
  await render(<RentCheckoutSmsDialog invoices={[invoice, { ...invoice, id: 'invoice-b', invoice_number: 'F002' }]}
    phone="+5978123456" onClose={onClose} />);
  expect(api.post).not.toHaveBeenCalled();
  expect(document.activeElement.getAttribute('aria-label')).toBe('Sluiten');
  await click(document.querySelector('input'));
  await click(button('Verstuur SMS-betaallink'));
  expect(api.post).toHaveBeenCalledWith('/rent-checkouts', { invoice_ids: ['invoice-b'] });
  expect(document.querySelector('[role="dialog"]').textContent).toContain('aangeboden voor verzending');
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  expect(onClose).toHaveBeenCalledTimes(1);
});

test('SMS failure is not presented as success', async () => {
  api.post.mockRejectedValueOnce(new Error('SMS-verzending niet bevestigd'));
  await render(<RentCheckoutSmsDialog invoices={[invoice]} phone="+5978123456" onClose={jest.fn()} />);
  await click(button('Verstuur SMS-betaallink'));
  expect(document.querySelector('[role="alert"]').textContent).toContain('niet bevestigd');
  expect(document.body.textContent).not.toContain('aangeboden voor verzending');
});
