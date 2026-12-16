import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../lib/api';
import SaaSRegistrationPayment from './SaaSRegistrationPayment';

jest.mock('react-router-dom', () => ({
  useNavigate: jest.fn(),
  useParams: jest.fn(),
  useSearchParams: jest.fn(),
}));

jest.mock('../lib/api', () => ({
  api: { get: jest.fn() },
  formatError: (error, fallback) => error?.message || fallback,
}));
jest.mock('../lib/auth', () => ({ useAuth: () => ({ user: { name: 'Jan Klant', email: 'klant@example.test' } }) }));
jest.mock('./SaaSStripeCheckout', () => (props) => (
  <div data-testid="inline-stripe" data-guest-token={props.guestToken}>
    {props.method}
    <button onClick={props.onBack}>Andere betaalmethode</button>
    <button onClick={props.onFailure}>Betaling mislukt</button>
  </div>
));
jest.mock('./SaaSUni5PayCheckout', () => (props) => <div data-testid="inline-uni5pay">{props.method}</div>);
jest.mock('./SaaSBankCheckout', () => () => <div data-testid="inline-bank" />);
jest.mock('./SaaSMopeCheckout', () => () => <div data-testid="inline-mope" />);

const navigate = jest.fn();

beforeEach(() => {
  jest.clearAllMocks();
  useNavigate.mockReturnValue(navigate);
  useParams.mockReturnValue({ invoiceId: 'invoice-123' });
  useSearchParams.mockReturnValue([new URLSearchParams()]);
  api.get.mockImplementation((path) => {
    const responses = {
      '/saas-stripe/public-config': { data: { enabled: true, methods: ['card', 'ideal'] } },
      '/saas-uni5pay/public-config': { data: { enabled: true, methods: ['link', 'qr'] } },
      '/saas-mope/public-config': { data: { enabled: true, methods: ['link'] } },
      '/billing/bank-details': { data: { enabled: true } },
      '/billing/me': {
        data: {
          plan_id: 'professional',
          plan: {
            name: 'Professional',
            amount: 5000,
            currency: 'SRD',
            interval: 'month',
            description: 'Voor professionele verhuurders.',
            features: ['Automatische facturatie', 'Rapportages'],
          },
        },
      },
      '/billing/me/invoices': {
        data: [{
          id: 'invoice-123',
          plan: 'professional',
          amount: 5000,
          amount_due: 5000,
          currency: 'SRD',
          status: 'open',
        }],
      },
    };
    return Promise.resolve(responses[path]);
  });
});

test('guest checkout loads only its invoice and disables payment when already paid', async () => {
  const normalGet = api.get.getMockImplementation();
  api.get.mockImplementation((path, options) => {
    if (path === '/public/saas-invoice-checkout/invoice-123') {
      expect(options.headers['X-Invoice-Token']).toBe('guest-token');
      return Promise.resolve({ data: { invoice: {
        id: 'invoice-123', amount: 100, paid_amount: 40, status: 'paid', currency: 'SRD',
      } } });
    }
    return normalGet(path, options);
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SaaSRegistrationPayment guestToken="guest-token" />));
    expect(api.get.mock.calls.some(([path]) => path === '/billing/me' || path === '/billing/me/invoices')).toBe(false);
    expect(host.querySelector('[data-testid="registration-payment-submit"]').disabled).toBe(true);
    expect(host.textContent).toContain('Deze factuur staat niet meer open');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('guest checkout forwards its capability to the chosen provider', async () => {
  const normalGet = api.get.getMockImplementation();
  api.get.mockImplementation((path, options) => path === '/public/saas-invoice-checkout/invoice-123'
    ? Promise.resolve({ data: { invoice: {
      id: 'invoice-123', amount: 100, paid_amount: 40, status: 'open', currency: 'SRD',
    } } })
    : normalGet(path, options));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SaaSRegistrationPayment guestToken="guest-token" />));
    expect(host.querySelector('[data-testid="registration-payment-submit"]').textContent).toContain('60,00');
    await act(async () => host.querySelector('[data-testid="registration-payment-stripe-card"]').click());
    await act(async () => host.querySelector('[data-testid="registration-payment-submit"]').click());
    expect(document.body.querySelector('[data-testid="inline-stripe"]').getAttribute('data-guest-token')).toBe('guest-token');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('shows the subscription, payment progression, and available methods', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SaaSRegistrationPayment />));
    expect(host.querySelector('[data-testid="registration-payment-progress"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="registration-payment-summary"]').textContent).toContain('Professional');
    expect(host.textContent).toContain('Automatische facturatie');
    expect(host.textContent).toContain('Kies je betaalmethode');
    expect(host.textContent).toContain('SSL Beveiligd');
    expect(host.textContent).toContain('Veilige betaling');
    expect(host.textContent).toContain('Factuur direct');
    expect(host.textContent).toContain('Directe activatie');
    const sidebar = host.querySelector('[data-testid="register-side"]');
    const assurances = sidebar.querySelector('[data-testid="registration-sidebar-assurances"]');
    expect(assurances.textContent).toContain('SSL Beveiligd');
    expect(assurances.textContent).toContain('Veilige betaling');
    expect(assurances.textContent).toContain('Factuur direct');
    expect(assurances.textContent).toContain('Directe activatie');
    expect(sidebar.textContent).not.toContain('Alle rechten voorbehouden');
    expect(host.querySelector('[data-testid="registration-payment"] [data-testid="registration-payment-assurances"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="registration-payment-uni5pay-link"]').getAttribute('aria-pressed')).toBe('true');
    expect(host.querySelector('[data-testid="registration-payment-uni5pay-qr"]')).toBeNull();
    const hostedQr = host.querySelector('[data-testid="registration-payment-uni5pay-hosted-qr"]');
    expect(hostedQr.textContent).toContain('Uni5Pay+ QR-code');
    expect(hostedQr.disabled).toBe(true);
    expect(hostedQr.textContent).toContain('Backendupdate vereist');
    await act(async () => hostedQr.click());
    expect(host.querySelector('[data-testid="registration-payment-uni5pay-link"]').getAttribute('aria-pressed')).toBe('true');
    const card = host.querySelector('[data-testid="registration-payment-stripe-card"]');
    expect(card.querySelector('[aria-label="Visa, Mastercard en UnionPay"] img').getAttribute('src')).toBe('/payment-logos/unionpay.png');
    expect(host.querySelector('[data-testid="registration-payment-bank-bank"]')).not.toBeNull();
    const dsb = host.querySelector('[data-testid="registration-payment-dsb-epay"]');
    expect(dsb.disabled).toBe(true);
    expect(dsb.textContent).toContain('Pay via DSB e-Pay');
    expect(dsb.textContent).toContain('Niet beschikbaar');
    const options = Array.from(dsb.parentElement.children, (element) => element.dataset.testid);
    expect(options).toEqual([
      'registration-payment-uni5pay-link',
      'registration-payment-uni5pay-hosted-qr',
      'registration-payment-dsb-epay',
      'registration-payment-mope-link',
      'registration-payment-stripe-card',
      'registration-payment-stripe-ideal',
      'registration-payment-bank-bank',
    ]);
    await act(async () => dsb.click());
    expect(host.querySelector('[data-testid="registration-payment-uni5pay-link"]').getAttribute('aria-pressed')).toBe('true');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('shows created account and customer details for the unpaid registration invoice', async () => {
  const originalGet = api.get.getMockImplementation();
  api.get.mockImplementation((path) => path === '/billing/me' ? Promise.resolve({
    data: {
      status: 'pending_payment',
      pending_invoice: { id: 'invoice-123' },
      plan: { name: 'Starter', amount: 100, currency: 'SRD' },
      registration_customer: {
        company_name: 'Voorbeeld Vastgoed', name: 'Jan Klant', email: 'klant@example.test',
        phone: '+597 1234567', address: 'Voorbeeldstraat 1',
      },
    },
  }) : originalGet(path));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SaaSRegistrationPayment />));
    const notice = host.querySelector('[data-testid="registration-created-notice"]');
    expect(notice.textContent).toContain('Je account is aangemaakt.');
    expect(notice.textContent).toContain('Betaal de eerste factuur');
    expect(notice.textContent).toContain('na bevestiging van de betaling');
    const details = host.querySelector('[data-testid="registration-customer-details"]');
    for (const value of ['Voorbeeld Vastgoed', 'Jan Klant', 'klant@example.test', '+597 1234567', 'Voorbeeldstraat 1']) {
      expect(details.textContent).toContain(value);
    }
    expect(details.textContent).not.toMatch(/wachtwoord|PIN/i);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('does not show a registration notice for an existing subscription', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SaaSRegistrationPayment />));
    expect(host.querySelector('[data-testid="registration-created-notice"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('shows available account details when the billing response has no customer summary', async () => {
  const originalGet = api.get.getMockImplementation();
  api.get.mockImplementation((path) => path === '/billing/me' ? Promise.resolve({
    data: { status: 'pending_payment', pending_invoice: { id: 'invoice-123' }, company_name: 'Voorbeeld Vastgoed' },
  }) : originalGet(path));
  const host = document.createElement('div');
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SaaSRegistrationPayment />));
    const details = host.querySelector('[data-testid="registration-customer-details"]');
    expect(details.textContent).toContain('Voorbeeld Vastgoed');
    expect(details.textContent).toContain('Jan Klant');
    expect(details.textContent).toContain('klant@example.test');
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('shows unavailable DSB e-Pay without enabling payment when no methods are configured', async () => {
  const originalGet = api.get.getMockImplementation();
  api.get.mockImplementation((path) => ['/saas-stripe/public-config', '/saas-uni5pay/public-config', '/saas-mope/public-config', '/billing/bank-details'].includes(path)
    ? Promise.resolve({ data: { enabled: false } }) : originalGet(path));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SaaSRegistrationPayment />));
    expect(host.querySelector('[data-testid="registration-payment-dsb-epay"]').disabled).toBe(true);
    const mope = host.querySelector('[data-testid="registration-payment-mope-link"]');
    expect(mope.disabled).toBe(true);
    await act(async () => mope.click());
    expect(document.body.querySelector('[data-testid="registration-payment-modal"]')).toBeNull();
    expect(host.querySelector('[role="alert"]').textContent).toContain('geen betaalmethode beschikbaar');
    expect(host.querySelector('[data-testid="registration-payment-submit"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('payment button shows the logo of the selected method', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SaaSRegistrationPayment />));
    const submit = host.querySelector('[data-testid="registration-payment-submit"]');
    expect(submit.querySelector('img').getAttribute('src')).toBe('/payment-logos/uni5pay.webp');
    for (const [method, selector] of [
      ['stripe-card', '[aria-label="Visa, Mastercard en UnionPay"]'],
      ['stripe-ideal', '[aria-label="iDEAL"]'],
      ['bank-bank', '[aria-label="Bank"]'],
      ['mope-link', 'img[src="/payment-logos/mope-orange.png"]'],
    ]) {
      await act(async () => host.querySelector(`[data-testid="registration-payment-${method}"]`).click());
      expect(submit.querySelector(selector)).not.toBeNull();
      expect(host.querySelector('[data-testid^="inline-"]')).toBeNull();
    }
    await act(async () => host.querySelector('[data-testid="registration-payment-dsb-epay"]').click());
    expect(submit.querySelector('img').getAttribute('src')).toBe('/payment-logos/mope-orange.png');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('opens the selected payment method within registration and routes failed payments to retry', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SaaSRegistrationPayment />));
    await act(async () => host.querySelector('[data-testid="registration-payment-stripe-card"]').click());
    await act(async () => host.querySelector('[data-testid="registration-payment-submit"]').click());
    expect(document.body.querySelector('[data-testid="inline-stripe"]').textContent).toContain('card');
    expect(navigate).not.toHaveBeenCalled();
    await act(async () => document.body.querySelector('[data-testid="inline-stripe"] button:last-child').click());
    expect(navigate).toHaveBeenCalledWith('/saas/checkout/invoice-123?retry=1', { replace: true });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each([
  ['uni5pay-link', 'inline-uni5pay'],
  ['stripe-card', 'inline-stripe'],
  ['stripe-ideal', 'inline-stripe'],
  ['bank-bank', 'inline-bank'],
  ['mope-link', 'inline-mope'],
])('selecting %s opens its popup only after pressing Pay', async (method, checkoutId) => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SaaSRegistrationPayment />));
    expect(host.querySelector('[data-testid^="inline-"]')).toBeNull();
    await act(async () => host.querySelector(`[data-testid="registration-payment-${method}"]`).click());
    expect(host.querySelector(`[data-testid="registration-payment-${method}"]`).getAttribute('aria-pressed')).toBe('true');
    expect(host.querySelector('[data-testid^="inline-"]')).toBeNull();
    const submit = host.querySelector('[data-testid="registration-payment-submit"]');
    submit.focus();
    await act(async () => submit.click());
    const dialog = document.body.querySelector('[data-testid="registration-payment-modal"]');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.querySelector(`[data-testid="${checkoutId}"]`)).not.toBeNull();
    expect(host.querySelector('[data-testid="registration-payment"]').closest('[inert]')).not.toBeNull();
    const close = dialog.querySelector('[aria-label="Betaalvenster sluiten"]');
    expect(document.activeElement).toBe(close);
    expect(navigate).not.toHaveBeenCalled();
    if (method === 'stripe-card') {
      await act(async () => close.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true })));
      const lastButton = dialog.querySelector('[data-testid="inline-stripe"] button:last-child');
      expect(document.activeElement).toBe(lastButton);
      await act(async () => lastButton.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true })));
      expect(document.activeElement).toBe(close);
      await act(async () => dialog.querySelector('[data-testid="inline-stripe"] button').click());
    } else if (method === 'stripe-ideal') {
      await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    } else {
      await act(async () => close.click());
    }
    expect(document.body.querySelector('[data-testid="registration-payment-modal"]')).toBeNull();
    expect(host.querySelector(`[data-testid="registration-payment-${method}"]`).getAttribute('aria-pressed')).toBe('true');
    expect(host.querySelector('[inert]')).toBeNull();
    expect(document.activeElement).toBe(submit);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('restores a provider return inside registration', async () => {
  useSearchParams.mockReturnValue([new URLSearchParams('provider=uni5pay&transaction_id=tx-123')]);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SaaSRegistrationPayment />));
    expect(document.body.querySelector('[data-testid="inline-uni5pay"]')).not.toBeNull();
    expect(navigate).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('does not present a payment amount when the registration invoice is missing', async () => {
  const originalGet = api.get.getMockImplementation();
  api.get.mockImplementation((path) => path === '/billing/me/invoices'
    ? Promise.resolve({ data: [] }) : originalGet(path));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SaaSRegistrationPayment />));
    expect(host.querySelector('[role="alert"]').textContent).toContain('factuur');
    expect(host.querySelector('[data-testid="registration-payment-submit"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
