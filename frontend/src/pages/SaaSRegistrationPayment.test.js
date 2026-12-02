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
jest.mock('./SaaSStripeCheckout', () => (props) => (
  <div data-testid="inline-stripe">
    {props.method}
    <button onClick={props.onBack}>Andere betaalmethode</button>
    <button onClick={props.onFailure}>Betaling mislukt</button>
  </div>
));
jest.mock('./SaaSUni5PayCheckout', () => (props) => <div data-testid="inline-uni5pay">{props.method}</div>);
jest.mock('./SaaSBankCheckout', () => () => <div data-testid="inline-bank" />);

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
    expect(host.querySelector('[data-testid="registration-payment-uni5pay-link"]').getAttribute('aria-pressed')).toBe('true');
    expect(host.querySelector('[data-testid="registration-payment-stripe-card"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="registration-payment-bank-bank"]')).not.toBeNull();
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
    expect(host.querySelector('[data-testid="inline-stripe"]').textContent).toContain('card');
    expect(navigate).not.toHaveBeenCalled();
    await act(async () => host.querySelector('[data-testid="inline-stripe"] button:last-child').click());
    expect(navigate).toHaveBeenCalledWith('/saas/checkout/invoice-123?retry=1', { replace: true });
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
    expect(host.querySelector('[data-testid="inline-uni5pay"]')).not.toBeNull();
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
