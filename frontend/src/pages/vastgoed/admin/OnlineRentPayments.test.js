import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../../../lib/api';
import { hostConfirm } from '../../../components/EmbedConfirm';
import OnlineRentPayments from './OnlineRentPayments';

jest.mock('../../../components/EmbedConfirm', () => ({ hostConfirm: jest.fn() }));

const stripe = { id: 'one', tenant_name: 'Ada', amount_cents: 10000, currency: 'SRD',
  status: 'pending', method: 'ideal', provider_reference: 'pi_1',
  invoices: [{ invoice_number: 'F1' }], can_cancel: true };

test('describes transferred and processing old links', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { items: [
    { ...stripe, id: 'transferred', status: 'transferred', can_cancel: false },
    { ...stripe, id: 'legacy-processing', status: 'legacy_processing', can_cancel: false },
  ] } });
  const element = document.createElement('div');
  document.body.appendChild(element);
  const root = createRoot(element);
  try {
    await act(async () => root.render(<OnlineRentPayments />));
    expect(element.textContent).toContain('Eerder betaalverzoek overgedragen');
    expect(element.textContent).toContain('Oude betaallink wordt verwerkt');
  } finally {
    await act(async () => root.unmount());
    element.remove();
    get.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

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

test('online rent payments start collapsed and can be opened and closed', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { items: [stripe] } });
  const post = jest.spyOn(api, 'post');
  const element = document.createElement('div');
  document.body.appendChild(element);
  const root = createRoot(element);
  try {
    await act(async () => root.render(<OnlineRentPayments />));
    const details = element.querySelector('details');
    const summary = details.querySelector('summary');
    expect(details.open).toBe(false);
    await act(async () => summary.click());
    expect(details.open).toBe(true);
    expect(element.querySelector('[data-testid="online-payment-one"]').textContent).toContain('Ada');
    await act(async () => summary.click());
    expect(details.open).toBe(false);
    expect(get).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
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

test('shows the remaining balance without the closed Uni5Pay request, retaining the warning', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { items: [{
    ...stripe, id: 'renewed', status: 'open', method: 'uni5pay_link', provider_reference: null, amount_cents: 5000,
    previous_attempts: [{ provider_reference: 'old-id', amount_cents: 10000, currency: 'SRD', status: 'pending' }],
  }] } });
  const element = document.createElement('div');
  document.body.appendChild(element);
  const root = createRoot(element);
  try {
    await act(async () => root.render(<OnlineRentPayments />));
    expect(element.textContent).toContain('Openstaand:');
    expect(element.textContent).toContain('50,00');
    expect(element.textContent).toContain('facturen kunnen elders gereserveerd zijn');
    expect(element.textContent).not.toContain('Nieuwe betaling kan worden gestart');
    expect(element.textContent).not.toContain('Eerder Uni5Pay-verzoek');
    expect(element.textContent).not.toContain('old-id');
    expect(element.textContent).toContain('Een oude betaling kan nog binnenkomen');
    expect(element.textContent).not.toContain('Status controleren');
  } finally {
    await act(async () => root.unmount());
    element.remove();
    get.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('keeps actionable warnings for an earlier unbooked Uni5Pay payment', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { items: [{
    ...stripe, id: 'attention', status: 'review', method: 'uni5pay_link', provider_reference: null,
    previous_attempts: [{ provider_reference: 'old-id', amount_cents: 10000, currency: 'SRD',
      status: 'pending', provider_paid_unbooked: true }],
  }] } });
  const element = document.createElement('div');
  const root = createRoot(element);
  try {
    await act(async () => root.render(<OnlineRentPayments />));
    expect(element.textContent).toContain('Eerdere Uni5Pay-betaling ontvangen · controle nodig');
    expect(element.textContent).toContain('old-id');
  } finally {
    await act(async () => root.unmount());
    get.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('reveals an existing private SuriRent link only on request', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { items: [
    { ...stripe, checkout_link_available: true },
  ] } });
  const url = `https://app.example.test/huur/${'a'.repeat(32)}`;
  const post = jest.spyOn(api, 'post').mockResolvedValue({ data: { url } });
  const element = document.createElement('div');
  const root = createRoot(element);
  try {
    await act(async () => root.render(<OnlineRentPayments />));
    expect(post).not.toHaveBeenCalled();
    const show = [...element.querySelectorAll('button')].find((item) => item.textContent === 'SuriRent-link tonen');
    await act(async () => show.click());
    expect(post).toHaveBeenCalledWith('/rent-checkouts/one/link', {});
    expect(element.querySelector('#checkout-link-value-one').value).toBe(url);
    expect(element.querySelector('a').href).toBe(url);
    expect(element.textContent).toContain('Deel hem alleen met de huurder');
  } finally {
    await act(async () => root.unmount());
    get.mockRestore();
    post.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('revoking the SuriRent link warns that provider pages may remain payable', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { items: [
    { ...stripe, checkout_link_available: true },
  ] } });
  const post = jest.spyOn(api, 'post').mockResolvedValue({ data: { ok: true } });
  hostConfirm.mockResolvedValue(true);
  const element = document.createElement('div');
  const root = createRoot(element);
  try {
    await act(async () => root.render(<OnlineRentPayments />));
    await act(async () => [...element.querySelectorAll('button')]
      .find((button) => button.textContent === 'SuriRent-link intrekken').click());
    expect(hostConfirm.mock.calls.at(-1)[0]).toContain('providerpagina’s kunnen nog betaalbaar zijn');
    expect(post).toHaveBeenCalledWith('/rent-checkouts/one/revoke-link');
    expect(element.textContent).toContain('SuriRent-betaallink ingetrokken');
    expect(element.textContent).toContain('Eerdere betalingen blijven gecontroleerd');
    expect(element.textContent).not.toContain('SuriRent-link tonen');
  } finally {
    await act(async () => root.unmount());
    get.mockRestore();
    post.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('links a legacy SMS URL and can reveal it again without replacing it', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { items: [stripe] } });
  const url = `https://app.example.test/huur/${'a'.repeat(32)}`;
  const post = jest.spyOn(api, 'post').mockResolvedValue({ data: { url } });
  const element = document.createElement('div');
  const root = createRoot(element);
  try {
    await act(async () => root.render(<OnlineRentPayments />));
    await act(async () => [...element.querySelectorAll('button')].find((item) => item.textContent === 'Bestaande SuriRent-link koppelen').click());
    const input = element.querySelector('#checkout-link-draft-one');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, url);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    await act(async () => [...element.querySelectorAll('button')].find((item) => item.textContent === 'Link koppelen en tonen').click());
    expect(post).toHaveBeenCalledWith('/rent-checkouts/one/link', { url });
    await act(async () => [...element.querySelectorAll('button')].find((item) => item.textContent === 'Link verbergen').click());
    await act(async () => [...element.querySelectorAll('button')].find((item) => item.textContent === 'SuriRent-link tonen').click());
    expect(post).toHaveBeenLastCalledWith('/rent-checkouts/one/link', {});
  } finally {
    await act(async () => root.unmount());
    get.mockRestore();
    post.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('does not offer an expired checkout link', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { items: [
    { ...stripe, checkout_link_available: true, checkout_link_expired: true },
  ] } });
  const element = document.createElement('div');
  const root = createRoot(element);
  try {
    await act(async () => root.render(<OnlineRentPayments />));
    expect(element.textContent).toContain('SuriRent-betaallink verlopen');
    expect(element.textContent).not.toContain('SuriRent-link tonen');
  } finally {
    await act(async () => root.unmount());
    get.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
