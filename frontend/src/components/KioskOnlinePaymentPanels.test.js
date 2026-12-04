import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../lib/api';
import { KioskMopePanel, KioskStripePanel } from './KioskOnlinePaymentPanels';

jest.mock('../lib/api', () => ({
  api: { get: jest.fn(), post: jest.fn() },
  formatError: (error) => error.message,
  fmtMoney: (amount, currency) => `${currency} ${amount}`,
}));
jest.mock('../lib/tap-sounds', () => ({ playSuccessPing: jest.fn() }));
jest.mock('./StripePayElements', () => ({ StripePayElements: () => <div>Kaartbetaling</div> }));

let root, host, previous;
const payload = { tenant_id: 'tenant-1', amount: 9000, currency: 'SRD' };

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers();
  previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  jest.clearAllTimers();
  jest.useRealTimers();
  globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
});

test('Mope starts the scoped request and completes only after a paid provider status', async () => {
  const onPaid = jest.fn();
  api.post.mockResolvedValue({ data: { payment_id: 'mope-1', url: 'https://example.test/pay' } });
  api.get.mockResolvedValueOnce({ data: { status: 'pending' } }).mockResolvedValueOnce({ data: { status: 'paid' } });
  await act(async () => root.render(<KioskMopePanel payload={payload} tenantName="Testhuurder" onClose={jest.fn()} onPaid={onPaid} zIndex={10000} />));
  expect(api.post).toHaveBeenCalledWith('/kiosk/mope/request', payload);
  expect(onPaid).not.toHaveBeenCalled();
  expect(document.querySelector('[data-testid="kiosk-mope-panel"]').style.zIndex).toBe('10000');
  await act(async () => jest.advanceTimersByTime(2500));
  expect(onPaid).toHaveBeenCalledTimes(1);
  expect(onPaid).toHaveBeenCalledWith('mope-1');
  await act(async () => jest.advanceTimersByTime(10000));
  expect(api.get).toHaveBeenCalledTimes(2);
});

test('Stripe reuses the kiosk intent flow and waits for verified paid status', async () => {
  const onPaid = jest.fn();
  api.post.mockResolvedValue({ data: { payment_intent_id: 'pi-1', amount_eur_cents: 1000, token: 'token-1' } });
  api.get.mockResolvedValueOnce({ data: { status: 'pending' } }).mockResolvedValueOnce({ data: { status: 'paid' } });
  await act(async () => root.render(<KioskStripePanel payload={payload} method="card" tenantName="Testhuurder" onClose={jest.fn()} onPaid={onPaid} zIndex={10000} />));
  expect(api.post).toHaveBeenCalledWith('/kiosk/stripe/intent', { ...payload, method: 'card', origin: window.location.origin });
  expect(onPaid).not.toHaveBeenCalled();
  expect(document.querySelector('[data-testid="kiosk-stripe-panel"]').style.zIndex).toBe('10000');
  await act(async () => jest.advanceTimersByTime(2000));
  expect(onPaid).toHaveBeenCalledTimes(1);
  expect(onPaid).toHaveBeenCalledWith('pi-1');
});

test.each(['mope', 'stripe'])('a %s status failure is shown explicitly and never treated as a paid payment', async (provider) => {
  const onPaid = jest.fn();
  api.post.mockResolvedValue({ data: { payment_id: 'mope-1', url: 'https://example.test/pay', payment_intent_id: 'pi-1', amount_eur_cents: 1000 } });
  api.get.mockRejectedValue(new Error('Betaalstatus onbereikbaar'));
  const Panel = provider === 'mope' ? KioskMopePanel : KioskStripePanel;
  await act(async () => root.render(<Panel payload={payload} method="card" tenantName="Testhuurder" onClose={jest.fn()} onPaid={onPaid} />));
  expect(document.querySelector(`[data-testid="kiosk-${provider}-error"]`).textContent).toBe('Betaalstatus onbereikbaar');
  expect(onPaid).not.toHaveBeenCalled();
});
