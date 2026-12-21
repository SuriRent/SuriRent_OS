import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../lib/api';
import KioskUni5PayPanel from './KioskUni5PayPanel';
import { openKioskPaymentPage } from '../lib/kiosk-payment-window';

jest.mock('../lib/kiosk-payment-window', () => ({ openKioskPaymentPage: jest.fn() }));
jest.mock('../lib/api', () => ({
  api: { post: jest.fn(), get: jest.fn() },
  formatError: (error) => error.message,
  fmtMoney: (amount, currency) => `${currency} ${amount}`,
}));

const pending = { id: 'tx-1', method: 'qr', mode: 'test', status: 'pending', qr_image: 'data:image/png;base64,AA==' };
const payload = { tenant_id: 'tenant-1', amount: 100, currency: 'SRD' };
const originalMatchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia');

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  openKioskPaymentPage.mockReturnValue(true);
  api.post.mockResolvedValue({ data: pending });
  api.get.mockResolvedValue({ data: pending });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: jest.fn(() => ({ matches: true })),
  });
});
afterEach(() => {
  jest.useRealTimers();
  if (originalMatchMedia) Object.defineProperty(window, 'matchMedia', originalMatchMedia);
  else delete window.matchMedia;
});

async function setup(props = {}) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const onPaid = jest.fn();
  const onClose = jest.fn();
  await act(async () => root.render(<StrictMode>
    <KioskUni5PayPanel payload={payload} method="qr" onPaid={onPaid} onClose={onClose} {...props} />
  </StrictMode>));
  return { onPaid, onClose, cleanup: async () => {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  } };
}

test('operator QR uses one request in StrictMode and waits for verified status', async () => {
  const onPaymentView = jest.fn();
  const { onPaid, onClose, cleanup } = await setup({ onPaymentView });
  try {
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/kiosk/uni5pay/request', { ...payload, method: 'qr' });
    const dialog = document.querySelector('[data-testid="kiosk-uni5pay-panel"]');
    expect(dialog.querySelector('[data-testid="uni5pay-qr"]').getAttribute('src')).toBe(pending.qr_image);
    expect(dialog.querySelector('[data-testid="uni5pay-qr-merchant"]')).toBeNull();
    expect(dialog.textContent).toContain('Testmodus');
    expect(dialog.querySelectorAll('button')).toHaveLength(1);
    expect(document.activeElement.getAttribute('aria-label')).toBe('Betaalvenster sluiten');
    expect(onPaid).not.toHaveBeenCalled();
    expect(onPaymentView).toHaveBeenCalledTimes(1);
    expect(onPaymentView).toHaveBeenCalledWith({ kind: 'qr', method: 'uni5pay_qr', qr_image: pending.qr_image, mode: 'test' });
    api.get.mockResolvedValue({ data: { ...pending, status: 'paid' } });
    await act(async () => jest.advanceTimersByTime(3000));
    expect(onPaid).toHaveBeenCalledTimes(1);
    expect(onPaid).toHaveBeenCalledWith('tx-1');
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally { await cleanup(); }
});

test('sends the selected invoice and installment with the payment request', async () => {
  const { cleanup } = await setup({
    payload: {
      ...payload, category: 'huur', plain_amount: 60, invoice_ids: ['invoice-1'],
      plan_items: [{ plan_id: 'plan-1', seq: 2, amount: 40 }],
    },
  });
  try {
    expect(api.post).toHaveBeenCalledWith('/kiosk/uni5pay/request', expect.objectContaining({
      booking_intent: {
        plain_amount_cents: 6000, category: 'huur', invoice_ids: ['invoice-1'],
        plan_items: [{ plan_id: 'plan-1', seq: 2, amount_cents: 4000 }],
        period_month: null, period_year: null,
      },
    }));
  } finally { await cleanup(); }
});

test('QR opens the red card immediately and replaces its loader without another start action', async () => {
  let resolveRequest;
  api.post.mockReturnValue(new Promise((resolve) => { resolveRequest = resolve; }));
  const { onPaid, cleanup } = await setup();
  try {
    const card = document.querySelector('[data-testid="uni5pay-qr-card"]');
    expect(card).not.toBeNull();
    expect(card.querySelector('[role="status"]').textContent).toContain('QR-code laden');
    expect(document.querySelector('[data-testid="uni5pay-qr"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]').textContent).not.toContain('Betaling starten');
    expect(api.post).toHaveBeenCalledTimes(1);
    await act(async () => resolveRequest({ data: pending }));
    expect(document.querySelector('[data-testid="uni5pay-qr-card"]')).toBe(card);
    expect(card.querySelector('[role="status"]')).toBeNull();
    expect(card.querySelector('[data-testid="uni5pay-qr"]').getAttribute('src')).toBe(pending.qr_image);
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(onPaid).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test.each([false, true])('hosted QR keeps the same payment and waits for confirmation (tenant: %s)', async (tenantPortal) => {
  const payment = {
    ...pending, payment_link: 'https://payment.uni5pay.sr/pay/test',
    deep_link: 'uni5pay+://payment?qrcode=000201fixture',
  };
  api.post.mockResolvedValue({ data: payment });
  const onPaymentView = jest.fn();
  const { onPaid, cleanup } = await setup({ tenantPortal, autoOpen: true, onPaymentView });
  try {
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog.querySelector('[data-testid="uni5pay-qr"]').getAttribute('src')).toBe(payment.qr_image);
    expect(dialog.textContent).toContain('Betaal SRD 100');
    expect(dialog.textContent).toContain('Scan met de Uni5Pay-app');
    const links = [...dialog.querySelectorAll('a')];
    expect(links.find((link) => link.textContent === 'Open in Uni5Pay+').getAttribute('href')).toBe(payment.deep_link);
    const fallback = links.find((link) => link.textContent === 'Betaalpagina openen');
    expect(fallback.href).toBe(payment.payment_link);
    expect(fallback.target).toBe('_blank');
    expect(api.post).toHaveBeenCalledWith(`${tenantPortal ? '/tenant-portal' : '/kiosk'}/uni5pay/request`, {
      amount: 100, currency: 'SRD', method: 'qr', ...(!tenantPortal ? { tenant_id: 'tenant-1' } : {}),
    });
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(openKioskPaymentPage).not.toHaveBeenCalled();
    expect(onPaymentView).toHaveBeenCalledWith({
      kind: 'qr', method: 'uni5pay_qr', qr_image: payment.qr_image, mode: 'test',
      url: payment.payment_link, deep_link: payment.deep_link,
    });
    expect(onPaid).not.toHaveBeenCalled();
    api.get.mockResolvedValue({ data: { ...payment, status: 'paid' } });
    await act(async () => jest.advanceTimersByTime(3000));
    expect(onPaid).toHaveBeenCalledTimes(1);
    expect(onPaid).toHaveBeenCalledWith(payment.id);
  } finally { await cleanup(); }
});

test('missing hosted QR keeps the same payment page while retrying automatically', async () => {
  const payment = {
    ...pending, qr_image: null, payment_link: 'https://payment.uni5pay.sr/pay/test',
    qr_error: 'De QR-code kon niet worden opgehaald.',
  };
  api.post.mockResolvedValue({ data: payment });
  const onPaymentView = jest.fn();
  const { onPaid, cleanup } = await setup({ onPaymentView });
  try {
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog.querySelector('[data-testid="uni5pay-qr"]')).toBeNull();
    expect(dialog.textContent).toContain('automatisch opnieuw opgehaald');
    expect(dialog.querySelector('a').href).toBe(payment.payment_link);
    expect(onPaymentView).toHaveBeenCalledWith({
      kind: 'link', method: 'uni5pay_qr', url: payment.payment_link, message: payment.qr_error, mode: 'test',
    });
    expect(api.get).toHaveBeenCalledWith('/kiosk/uni5pay/status/tx-1');
    expect(api.post.mock.calls.filter(([url]) => url.endsWith('/request'))).toHaveLength(1);
    expect(onPaid).not.toHaveBeenCalled();
    api.get.mockResolvedValue({ data: { ...payment, status: 'paid' } });
    await act(async () => jest.advanceTimersByTime(3000));
    expect(onPaid).toHaveBeenCalledTimes(1);
    expect(api.post.mock.calls.filter(([url]) => url.endsWith('/request'))).toHaveLength(1);
  } finally { await cleanup(); }
});

test.each([false, true])('automatically retries the QR for the existing payment (tenant: %s)', async (tenantPortal) => {
  const payment = { ...pending, qr_image: null, payment_link: 'https://payment.uni5pay.sr/pay/test',
    qr_error: 'QR tijdelijk niet beschikbaar' };
  let resolveRetry;
  api.post.mockResolvedValueOnce({ data: payment }).mockReturnValueOnce(new Promise((resolve) => { resolveRetry = resolve; }));
  const onPaymentView = jest.fn();
  const { cleanup } = await setup({ tenantPortal, onPaymentView });
  try {
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog.textContent).toContain('automatisch opnieuw opgehaald');
    expect(dialog.textContent).not.toContain('QR-code opnieuw ophalen');
    await act(async () => jest.advanceTimersByTime(3000));
    expect(api.post).toHaveBeenLastCalledWith(`${tenantPortal ? '/tenant-portal' : '/kiosk'}/uni5pay/qr/tx-1`);
    await act(async () => resolveRetry({ data: { qr_image: pending.qr_image, deep_link: 'uni5pay+://payment?qrcode=000201TEST' } }));
    expect(dialog.querySelector('[data-testid="uni5pay-qr"]').getAttribute('src')).toBe(pending.qr_image);
    expect(dialog.textContent).not.toContain('QR tijdelijk niet beschikbaar');
    expect(onPaymentView).toHaveBeenLastCalledWith({
      kind: 'qr', method: 'uni5pay_qr', qr_image: pending.qr_image, mode: 'test',
      url: payment.payment_link, deep_link: 'uni5pay+://payment?qrcode=000201TEST',
    });
    expect(api.post).toHaveBeenCalledTimes(2);
  } finally { await cleanup(); }
});

test('two failed automatic QR retries retain the same payable link and show an error', async () => {
  api.post.mockResolvedValueOnce({ data: { ...pending, qr_image: null,
    payment_link: 'https://payment.uni5pay.sr/pay/test', qr_error: 'QR tijdelijk niet beschikbaar' } })
    .mockRejectedValueOnce(new Error('Uni5Pay reageert niet.'))
    .mockRejectedValueOnce(new Error('Uni5Pay reageert niet.'));
  const { cleanup } = await setup();
  try {
    const dialog = document.querySelector('[role="dialog"]');
    await act(async () => jest.advanceTimersByTime(3000));
    expect(dialog.textContent).toContain('automatisch opnieuw opgehaald');
    await act(async () => jest.advanceTimersByTime(3000));
    expect(dialog.querySelector('[role="alert"]').textContent).toBe('Uni5Pay reageert niet.');
    expect(dialog.querySelector('a').href).toBe('https://payment.uni5pay.sr/pay/test');
    expect(dialog.textContent).not.toContain('QR-code opnieuw ophalen');
    expect(api.post).toHaveBeenCalledTimes(3);
    await act(async () => jest.advanceTimersByTime(15000));
    expect(api.post).toHaveBeenCalledTimes(3);
  } finally { await cleanup(); }
});

test('a later automatic retry can recover without creating another payment', async () => {
  api.post.mockResolvedValueOnce({ data: { ...pending, qr_image: null,
    payment_link: 'https://payment.uni5pay.sr/pay/test', qr_error: 'QR tijdelijk niet beschikbaar' } })
    .mockRejectedValueOnce(new Error('Uni5Pay reageert niet.'))
    .mockResolvedValueOnce({ data: { qr_image: pending.qr_image } });
  const { cleanup } = await setup();
  try {
    await act(async () => jest.advanceTimersByTime(3000));
    await act(async () => jest.advanceTimersByTime(3000));
    expect(document.querySelector('[data-testid="uni5pay-qr"]').getAttribute('src')).toBe(pending.qr_image);
    expect(api.post.mock.calls.filter(([url]) => url.endsWith('/request'))).toHaveLength(1);
    expect(api.post).toHaveBeenCalledTimes(3);
  } finally { await cleanup(); }
});

test('closing the payment window cancels scheduled QR retries', async () => {
  api.post.mockResolvedValueOnce({ data: { ...pending, qr_image: null,
    payment_link: 'https://payment.uni5pay.sr/pay/test', qr_error: 'QR tijdelijk niet beschikbaar' } });
  const { cleanup } = await setup();
  await cleanup();
  await act(async () => jest.advanceTimersByTime(10000));
  expect(api.post).toHaveBeenCalledTimes(1);
});

test('a late QR retry does not republish a QR after the payment is confirmed', async () => {
  const payment = { ...pending, qr_image: null, payment_link: 'https://payment.uni5pay.sr/pay/test', qr_error: 'QR tijdelijk niet beschikbaar' };
  let resolveRetry;
  api.post.mockResolvedValueOnce({ data: payment }).mockReturnValueOnce(new Promise((resolve) => { resolveRetry = resolve; }));
  const onPaymentView = jest.fn();
  const { onPaid, cleanup } = await setup({ onPaymentView });
  try {
    await act(async () => jest.advanceTimersByTime(3000));
    api.get.mockResolvedValue({ data: { ...payment, status: 'paid' } });
    await act(async () => jest.advanceTimersByTime(3000));
    await act(async () => resolveRetry({ data: { qr_image: pending.qr_image } }));
    expect(onPaid).toHaveBeenCalledTimes(1);
    expect(onPaymentView).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'qr' }));
  } finally { await cleanup(); }
});

test('a failed QR request stays in the card with an explicit error and never confirms payment', async () => {
  api.post.mockRejectedValue(new Error('QR-code ophalen mislukt'));
  const { onPaid, cleanup } = await setup();
  try {
    const card = document.querySelector('[data-testid="uni5pay-qr-card"]');
    expect(card.querySelector('[role="alert"]').textContent).toContain('QR-code ophalen mislukt');
    expect(card.querySelector('[role="status"]')).toBeNull();
    expect(document.querySelector('[data-testid="uni5pay-qr"]')).toBeNull();
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(onPaid).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('mobile QR follows the visible viewport when the phone resizes', async () => {
  const originalViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport');
  const viewport = Object.assign(new EventTarget(), { width: 390, height: 700, offsetTop: 0, offsetLeft: 0 });
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
  window.matchMedia.mockReturnValue({ matches: false });
  const { cleanup } = await setup();
  try {
    await act(async () => jest.advanceTimersByTime(20));
    const dialog = document.querySelector('[data-testid="kiosk-uni5pay-panel"]');
    expect(dialog.style.width).toBe('390px');
    expect(dialog.style.height).toBe('700px');
    viewport.height = 640;
    await act(async () => {
      viewport.dispatchEvent(new Event('resize'));
      jest.advanceTimersByTime(20);
    });
    expect(dialog.style.height).toBe('640px');
    expect(document.querySelector('[data-testid="uni5pay-qr"]')).not.toBeNull();
    expect(api.post).toHaveBeenCalledTimes(1);
  } finally {
    await cleanup();
    if (originalViewport) Object.defineProperty(window, 'visualViewport', originalViewport);
    else delete window.visualViewport;
  }
});

test('tenant link uses the tenant session and a separate payment tab', async () => {
  const link = { ...pending, method: 'link', qr_image: null, payment_link: 'https://payment.uni5pay.sr/pay/test' };
  api.post.mockResolvedValue({ data: link });
  const { onPaid, cleanup } = await setup({ method: 'link', tenantPortal: true });
  try {
    expect(api.post).toHaveBeenCalledWith('/tenant-portal/uni5pay/request', { amount: 100, currency: 'SRD', method: 'link' });
    expect(api.get).toHaveBeenCalledWith('/tenant-portal/uni5pay/status/tx-1');
    const anchor = document.querySelector('[role="dialog"] a');
    expect(anchor.getAttribute('href')).toBe(link.payment_link);
    expect(anchor.target).toBe('_blank');
    expect(openKioskPaymentPage).not.toHaveBeenCalled();
    expect(onPaid).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('operator link waits for the provider URL and opens it once without a placeholder', async () => {
  const link = { ...pending, method: 'link', qr_image: null, payment_link: 'https://payment.uni5pay.sr/pay/test' };
  let resolveRequest;
  api.post.mockReturnValue(new Promise((resolve) => { resolveRequest = resolve; }));
  const { onPaid, cleanup } = await setup({ method: 'link', autoOpen: true });
  try {
    expect(openKioskPaymentPage).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]').textContent).toContain('betaalpagina openen');
    await act(async () => resolveRequest({ data: link }));
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(openKioskPaymentPage).toHaveBeenCalledTimes(1);
    expect(openKioskPaymentPage).toHaveBeenCalledWith(link.payment_link);
    expect(api.get).toHaveBeenCalledWith('/kiosk/uni5pay/status/tx-1');
    expect(onPaid).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('a blocked automatic link keeps a manual fallback and does not create another request', async () => {
  const link = { ...pending, method: 'link', qr_image: null, payment_link: 'https://payment.uni5pay.sr/pay/test' };
  api.post.mockResolvedValue({ data: link });
  openKioskPaymentPage.mockReturnValue(false);
  const { onPaid, cleanup } = await setup({ method: 'link', autoOpen: true });
  try {
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog.querySelector('[role="alert"]').textContent).toContain('pop-ups');
    expect(dialog.querySelector('a').href).toBe(link.payment_link);
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(onPaid).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('a failed link request opens no tab', async () => {
  api.post.mockRejectedValue(new Error('Uni5Pay niet bereikbaar'));
  const { onPaid, cleanup } = await setup({ method: 'link', autoOpen: true });
  try {
    expect(openKioskPaymentPage).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]').textContent).toContain('Uni5Pay niet bereikbaar');
    expect(onPaid).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('closing a link request before it completes never opens a provider tab', async () => {
  let resolveRequest;
  api.post.mockReturnValue(new Promise((resolve) => { resolveRequest = resolve; }));
  const { onPaid, cleanup } = await setup({ method: 'link', autoOpen: true });
  await cleanup();
  await act(async () => resolveRequest({ data: {
    ...pending, method: 'link', payment_link: 'https://payment.uni5pay.sr/pay/test',
  } }));
  expect(openKioskPaymentPage).not.toHaveBeenCalled();
  expect(api.get).not.toHaveBeenCalled();
  expect(onPaid).not.toHaveBeenCalled();
});

test('verification errors stay visible and retry checks the existing payment', async () => {
  api.get.mockRejectedValueOnce(new Error('Uni5Pay niet bereikbaar'));
  const { onPaid, cleanup } = await setup();
  try {
    expect(document.querySelector('[role="alert"]').textContent).toContain('Uni5Pay niet bereikbaar');
    expect(onPaid).not.toHaveBeenCalled();
    const retry = [...document.querySelectorAll('[role="dialog"] button')].find((button) => button.textContent.includes('Opnieuw controleren'));
    await act(async () => retry.click());
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(document.querySelector('[role="alert"]')).toBeNull();
  } finally { await cleanup(); }
});

test('closing cancels status polling without confirming the payment', async () => {
  const { onPaid, cleanup } = await setup();
  await cleanup();
  await act(async () => jest.advanceTimersByTime(6000));
  expect(api.get).toHaveBeenCalledTimes(1);
  expect(onPaid).not.toHaveBeenCalled();
});

test('polling timeout leaves the QR visible and allows another status check', async () => {
  const { onPaid, cleanup } = await setup();
  try {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await act(async () => jest.advanceTimersByTime(3000));
    }
    expect(document.querySelector('[data-testid="uni5pay-qr"]')).not.toBeNull();
    const retry = [...document.querySelectorAll('[role="dialog"] button')].find((button) => button.textContent.includes('Opnieuw controleren'));
    expect(retry).toBeDefined();
    api.get.mockResolvedValue({ data: { ...pending, status: 'paid' } });
    await act(async () => retry.click());
    expect(onPaid).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledTimes(1);
  } finally { await cleanup(); }
});
