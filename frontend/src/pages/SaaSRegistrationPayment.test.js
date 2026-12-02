import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { useNavigate, useParams } from 'react-router-dom';
import { api } from '../lib/api';
import SaaSRegistrationPayment from './SaaSRegistrationPayment';

jest.mock('react-router-dom', () => ({
  useNavigate: jest.fn(),
  useParams: jest.fn(),
}));

jest.mock('../lib/api', () => ({
  api: { get: jest.fn() },
  formatError: (error, fallback) => error?.message || fallback,
}));

const navigate = jest.fn();

beforeEach(() => {
  jest.clearAllMocks();
  useNavigate.mockReturnValue(navigate);
  useParams.mockReturnValue({ invoiceId: 'invoice-123' });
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

test('starts checkout for the selected payment method', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SaaSRegistrationPayment />));
    await act(async () => host.querySelector('[data-testid="registration-payment-stripe-card"]').click());
    await act(async () => host.querySelector('[data-testid="registration-payment-submit"]').click());
    expect(navigate).toHaveBeenCalledWith(
      '/saas/checkout/invoice-123?method=card&back=%2Fsaas%2Fregistration-payment%2Finvoice-123',
    );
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
