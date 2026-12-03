import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../lib/api';
import KioskUni5PayPanel from './KioskUni5PayPanel';

jest.mock('../lib/api', () => ({
  api: { post: jest.fn(), get: jest.fn() },
  formatError: (error) => error.message,
  fmtMoney: (amount, currency) => `${currency} ${amount}`,
}));

const pending = { id: 'tx-1', method: 'qr', mode: 'test', status: 'pending', qr_image: 'data:image/png;base64,AA==' };
const payload = { tenant_id: 'tenant-1', amount: 100, currency: 'SRD' };

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  api.post.mockResolvedValue({ data: pending });
  api.get.mockResolvedValue({ data: pending });
});
afterEach(() => jest.useRealTimers());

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
  const { onPaid, onClose, cleanup } = await setup();
  try {
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/kiosk/uni5pay/request', { ...payload, method: 'qr' });
    const dialog = document.querySelector('[data-testid="kiosk-uni5pay-panel"]');
    expect(dialog.querySelector('[data-testid="uni5pay-qr"]').getAttribute('src')).toBe(pending.qr_image);
    expect(dialog.textContent).toContain('Testmodus');
    expect(dialog.querySelectorAll('button')).toHaveLength(1);
    expect(document.activeElement.getAttribute('aria-label')).toBe('Betaalvenster sluiten');
    expect(onPaid).not.toHaveBeenCalled();
    api.get.mockResolvedValue({ data: { ...pending, status: 'paid' } });
    await act(async () => jest.advanceTimersByTime(3000));
    expect(onPaid).toHaveBeenCalledTimes(1);
    expect(onPaid).toHaveBeenCalledWith('tx-1');
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally { await cleanup(); }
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
    expect(onPaid).not.toHaveBeenCalled();
  } finally { await cleanup(); }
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
