import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../../../lib/api';
import { hostConfirm } from '../../../components/EmbedConfirm';
import OnlineRentPayments from './OnlineRentPayments';

jest.mock('../../../components/EmbedConfirm', () => ({ hostConfirm: jest.fn() }));

const stripe = { id: 'one', tenant_name: 'Ada', amount_cents: 10000, currency: 'SRD',
  status: 'pending', method: 'ideal', provider_reference: 'pi_1',
  invoices: [{ invoice_number: 'F1' }], can_cancel: true };

test('shows open requests and only reports release after provider confirmation', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { items: [stripe] } });
  const post = jest.spyOn(api, 'post').mockResolvedValue({ data: { status: 'pending' } });
  hostConfirm.mockResolvedValue(true);
  const element = document.createElement('div');
  document.body.appendChild(element);
  const root = createRoot(element);
  try {
    await act(async () => root.render(<OnlineRentPayments />));
    await act(async () => element.querySelector('button').click());
    expect(element.textContent).toContain('Ada');
    expect(element.textContent).toContain('F1');
    expect(element.textContent).toContain('pi_1');
    const cancel = [...element.querySelectorAll('button')].find((button) => button.textContent.includes('Bij Stripe annuleren'));
    await act(async () => cancel.click());
    expect(post).toHaveBeenCalledWith('/rent-checkouts/one/cancel');
    expect(element.textContent).toContain('nog niet definitief beëindigd');
    expect(element.textContent).not.toContain('reservering is vrijgegeven');
    post.mockResolvedValue({ data: { status: 'failed' } });
    await act(async () => cancel.click());
    expect(element.textContent).toContain('reservering is vrijgegeven');
  } finally {
    await act(async () => root.unmount());
    element.remove();
    get.mockRestore();
    post.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('does not offer cancellation for unsupported providers or uncertain checkouts', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { items: [
    { ...stripe, id: 'mope', method: 'mope', can_cancel: false },
    { ...stripe, id: 'review', status: 'review', can_cancel: false },
  ] } });
  const element = document.createElement('div');
  document.body.appendChild(element);
  const root = createRoot(element);
  try {
    await act(async () => root.render(<OnlineRentPayments />));
    await act(async () => element.querySelector('button').click());
    expect(element.textContent).toContain('Annuleren is hier niet beschikbaar');
    expect(element.textContent).toContain('neem contact op met ondersteuning');
    expect(element.textContent).not.toContain('Bij Stripe annuleren');
  } finally {
    await act(async () => root.unmount());
    element.remove();
    get.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('shows the Uni5Pay order number when available and distinguishes the internal reference', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { items: [
    { ...stripe, id: 'with-order', method: 'uni5pay_link', provider_reference: 'internal-id',
      uni5pay_order_no: 'order-123', can_cancel: false },
    { ...stripe, id: 'without-order', method: 'uni5pay_link', uni5pay_order_no: null, can_cancel: false },
  ] } });
  const element = document.createElement('div');
  document.body.appendChild(element);
  const root = createRoot(element);
  try {
    await act(async () => root.render(<OnlineRentPayments />));
    await act(async () => element.querySelector('button').click());
    const withOrder = element.querySelector('[data-testid="online-payment-with-order"]');
    const withoutOrder = element.querySelector('[data-testid="online-payment-without-order"]');
    expect(withOrder.textContent).toContain('SuriRent-referentie: internal-id');
    expect(withOrder.textContent).toContain('extOrderNo): order-123');
    expect(withOrder.textContent).toContain('kan meerdere ordernummers hebben');
    expect(withoutOrder.textContent).toContain('extOrderNo) niet ontvangen');
  } finally {
    await act(async () => root.unmount());
    element.remove();
    get.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
