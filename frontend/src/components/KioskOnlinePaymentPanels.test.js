import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../lib/api';
import { KioskMopePanel, KioskStripePanel } from './KioskOnlinePaymentPanels';
import { openKioskPaymentPage } from '../lib/kiosk-payment-window';

jest.mock('../lib/kiosk-payment-window', () => ({ openKioskPaymentPage: jest.fn() }));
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
  openKioskPaymentPage.mockReturnValue(true);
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
  expect(openKioskPaymentPage).not.toHaveBeenCalled();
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

test.each(['mope', 'stripe'])('%s opens checkout once in StrictMode and waits for provider confirmation', async (provider) => {
  const onPaid = jest.fn();
  const url = 'https://payments.example.test/pay';
  api.post.mockResolvedValue({ data: {
    payment_id: 'mope-1', url, payment_intent_id: 'pi-1', redirect_url: url, amount_eur_cents: 1000,
  } });
  api.get.mockResolvedValue({ data: { status: 'pending' } });
  const Panel = provider === 'mope' ? KioskMopePanel : KioskStripePanel;
  await act(async () => root.render(<StrictMode>
    <Panel payload={payload} method="ideal" tenantName="Testhuurder" autoOpen onClose={jest.fn()} onPaid={onPaid} />
  </StrictMode>));
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(openKioskPaymentPage).toHaveBeenCalledTimes(1);
  expect(openKioskPaymentPage).toHaveBeenCalledWith(url);
  expect(onPaid).not.toHaveBeenCalled();
  api.get.mockResolvedValue({ data: { status: 'paid' } });
  await act(async () => jest.advanceTimersByTime(3000));
  expect(onPaid).toHaveBeenCalledTimes(1);
});

test.each(['mope', 'stripe'])('%s keeps its payment details and a manual action when automatic opening is blocked', async (provider) => {
  const onPaid = jest.fn();
  openKioskPaymentPage.mockReturnValue(false);
  api.post.mockResolvedValue({ data: {
    payment_id: 'mope-1', url: 'https://payments.example.test/pay', payment_intent_id: 'pi-1',
    redirect_url: 'https://payments.example.test/pay', amount_eur_cents: 1000,
  } });
  api.get.mockResolvedValue({ data: { status: 'pending' } });
  const Panel = provider === 'mope' ? KioskMopePanel : KioskStripePanel;
  await act(async () => root.render(<Panel payload={payload} method="ideal" tenantName="Testhuurder" autoOpen onClose={jest.fn()} onPaid={onPaid} />));
  const panel = document.querySelector(`[data-testid="kiosk-${provider}-panel"]`);
  expect(panel.querySelector('[role="alert"]').textContent).toContain('pop-ups');
  if (provider === 'mope') expect(panel.querySelector('a').href).toBe('https://payments.example.test/pay');
  else expect(panel.querySelector('[data-testid="kiosk-stripe-ideal-open"]')).not.toBeNull();
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(onPaid).not.toHaveBeenCalled();
});

test.each(['mope', 'stripe'])('%s opens no tab when request creation fails', async (provider) => {
  api.post.mockRejectedValue(new Error('Provider niet bereikbaar'));
  const Panel = provider === 'mope' ? KioskMopePanel : KioskStripePanel;
  await act(async () => root.render(<Panel payload={payload} method="ideal" tenantName="Testhuurder" autoOpen onClose={jest.fn()} onPaid={jest.fn()} />));
  expect(openKioskPaymentPage).not.toHaveBeenCalled();
  expect(document.querySelector(`[data-testid="kiosk-${provider}-error"]`).textContent).toContain('Provider niet bereikbaar');
});

test.each(['mope', 'stripe'])('closing %s before the request returns never opens the provider page', async (provider) => {
  let resolveRequest;
  api.post.mockReturnValue(new Promise((resolve) => { resolveRequest = resolve; }));
  const onPaid = jest.fn();
  const Panel = provider === 'mope' ? KioskMopePanel : KioskStripePanel;
  await act(async () => root.render(<Panel payload={payload} method="ideal" tenantName="Testhuurder" autoOpen onClose={jest.fn()} onPaid={onPaid} />));
  expect(openKioskPaymentPage).not.toHaveBeenCalled();
  await act(async () => root.render(null));
  await act(async () => resolveRequest({ data: {
    payment_id: 'mope-1', url: 'https://payments.example.test/pay',
    payment_intent_id: 'pi-1', redirect_url: 'https://payments.example.test/pay',
  } }));
  expect(openKioskPaymentPage).not.toHaveBeenCalled();
  expect(api.get).not.toHaveBeenCalled();
  expect(onPaid).not.toHaveBeenCalled();
});

test.each(['mope', 'stripe'])('%s waits in the kiosk until the actual provider URL is ready', async (provider) => {
  let resolveRequest;
  const url = 'https://payments.example.test/pay';
  api.post.mockReturnValue(new Promise((resolve) => { resolveRequest = resolve; }));
  api.get.mockResolvedValue({ data: { status: 'pending' } });
  const Panel = provider === 'mope' ? KioskMopePanel : KioskStripePanel;
  await act(async () => root.render(<Panel payload={payload} method="ideal" tenantName="Testhuurder" autoOpen onClose={jest.fn()} onPaid={jest.fn()} />));
  expect(document.querySelector('[role="status"]')).not.toBeNull();
  expect(openKioskPaymentPage).not.toHaveBeenCalled();
  await act(async () => resolveRequest({ data: {
    payment_id: 'mope-1', url, payment_intent_id: 'pi-1', redirect_url: url, amount_eur_cents: 1000,
  } }));
  expect(openKioskPaymentPage).toHaveBeenCalledTimes(1);
  expect(openKioskPaymentPage).toHaveBeenCalledWith(url);
  expect(api.post).toHaveBeenCalledTimes(1);
});

test('customer-screen card checkout shares one intent and keeps card entry off the cashier screen', async () => {
  const onPaymentView = jest.fn();
  const onPaid = jest.fn();
  api.post.mockResolvedValue({ data: {
    payment_intent_id: 'pi-1', client_secret: 'pi-1-secret', publishable_key: 'pk_test_fixture', amount_eur_cents: 1000,
  } });
  api.get.mockResolvedValue({ data: { status: 'pending' } });
  await act(async () => root.render(<KioskStripePanel payload={payload} method="card" tenantName="Testhuurder"
    autoOpen={false} customerCheckout onPaymentView={onPaymentView} onClose={jest.fn()} onPaid={onPaid} />));
  expect(onPaymentView).toHaveBeenCalledWith({
    kind: 'card', method: 'creditcard', client_secret: 'pi-1-secret', publishable_key: 'pk_test_fixture', amount_label: '€10.00',
  });
  expect(host.textContent).not.toContain('Kaartbetaling');
  expect(document.querySelector('[data-testid="kiosk-stripe-panel"]').textContent).toContain('klantenscherm');
  expect(openKioskPaymentPage).not.toHaveBeenCalled();
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(onPaid).not.toHaveBeenCalled();
});

test.each(['mope', 'stripe'])('%s shares its existing provider URL with the customer without opening the cashier browser', async (provider) => {
  const onPaymentView = jest.fn();
  api.post.mockResolvedValue({ data: {
    payment_id: 'mope-1', url: 'https://payments.example.test/pay', payment_intent_id: 'pi-1',
    redirect_url: 'https://payments.example.test/pay', amount_eur_cents: 1000,
  } });
  api.get.mockResolvedValue({ data: { status: 'pending' } });
  const Panel = provider === 'mope' ? KioskMopePanel : KioskStripePanel;
  await act(async () => root.render(<Panel payload={payload} method="ideal" tenantName="Testhuurder"
    autoOpen={false} onPaymentView={onPaymentView} onClose={jest.fn()} onPaid={jest.fn()} />));
  expect(onPaymentView).toHaveBeenCalledWith({
    kind: 'link', method: provider === 'mope' ? 'mope' : 'ideal', url: 'https://payments.example.test/pay',
  });
  expect(openKioskPaymentPage).not.toHaveBeenCalled();
  expect(api.post).toHaveBeenCalledTimes(1);
});
