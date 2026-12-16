import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../lib/api';
import { downloadRegistrationCredentialsPdf, getPendingRegistrationInvoiceId } from '../lib/registrationCredentialsPdf';
import SaaSRegistrationPayment from './SaaSRegistrationPayment';
import SaaSUni5PayCheckout from './SaaSUni5PayCheckout';
import { EmbeddedRegistrationCheckout } from '../components/RegistrationShell';
import { saveKioskCheckout } from '../lib/kiosk-subscription-checkout';

const mockConfirmPayment = jest.fn();
const mockPaymentElementOptions = jest.fn();
const mockStripeElementsOptions = jest.fn();
const mockNavigate = jest.fn();
const mockSearchParams = new URLSearchParams();
jest.mock('react-router-dom', () => ({
  useNavigate: () => mockNavigate,
  useParams: () => ({ invoiceId: 'invoice-123' }),
  useSearchParams: () => [mockSearchParams],
  Navigate: ({ to }) => <output data-testid="kiosk-return">{to}</output>,
}));
jest.mock('@stripe/stripe-js', () => ({ loadStripe: jest.fn(() => Promise.resolve({})) }));
jest.mock('@stripe/react-stripe-js', () => ({
  Elements: ({ children, options }) => {
    mockStripeElementsOptions(options);
    return children;
  },
  PaymentElement: ({ options }) => {
    mockPaymentElementOptions(options);
    return <div data-testid="stripe-element" />;
  },
  useStripe: () => ({ confirmPayment: mockConfirmPayment }),
  useElements: () => ({}),
}));
jest.mock('../lib/api', () => ({
  api: { get: jest.fn(), post: jest.fn() },
  formatError: (error, fallback) => error?.message || fallback,
  fmtMoney: (amount, currency) => `${currency} ${amount}`,
}));
jest.mock('../lib/auth', () => ({ useAuth: () => ({ user: { role: 'admin' } }) }));
jest.mock('../lib/branded-nav', () => ({
  useBrandedNavigate: () => jest.fn(),
}));
jest.mock('../lib/registrationCredentialsPdf', () => ({
  getPendingRegistrationInvoiceId: jest.fn(() => null),
  downloadRegistrationCredentialsPdf: jest.fn(),
}));

const plan = { name: 'Starter', amount: 3000, currency: 'SRD', features: [] };
const invoice = { id: 'invoice-123', amount: 3000, amount_due: 3000, currency: 'SRD', status: 'open' };

beforeEach(() => {
  jest.clearAllMocks();
  sessionStorage.clear();
  for (const key of [...mockSearchParams.keys()]) mockSearchParams.delete(key);
  getPendingRegistrationInvoiceId.mockReturnValue(null);
  api.get.mockImplementation((path) => {
    const data = {
      '/saas-stripe/public-config': { enabled: true, methods: ['card', 'ideal'] },
      '/saas-uni5pay/public-config': { enabled: true, methods: ['link', 'qr'] },
      '/saas-mope/public-config': { enabled: true, methods: ['link'] },
      '/billing/bank-details': { enabled: true, bank_name: 'Testbank' },
      '/billing/me': { plan },
      '/billing/me/invoices': [invoice],
      '/saas-stripe/intent-status/pi-123': { status: 'paid', invoice_ids: ['invoice-123'] },
    };
    return Promise.resolve({ data: data[path] });
  });
  api.post.mockImplementation((path, body) => {
    if (path === '/saas-stripe/create-intent') return Promise.resolve({ data: {
      method: body.method, payment_intent_id: 'pi-123', amount_eur_cents: 500,
      publishable_key: 'pk_test', client_secret: 'secret', invoices: [invoice],
    } });
    throw new Error(`Unexpected request: ${path}`);
  });
});

async function setup(component = <SaaSRegistrationPayment invoiceId="invoice-123" />) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  await act(async () => root.render(component));
  return { host: document.body, cleanup: async () => {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  } };
}

test('registration and checkout links use the configured marketing domain', async () => {
  const previousHost = process.env.REACT_APP_MARKETING_HOST;
  process.env.REACT_APP_MARKETING_HOST = 'surirent.sr';
  let cleanup;
  try {
    const result = await setup();
    cleanup = result.cleanup;
    const { host } = result;
    expect(host.querySelector('a[href$="/algemene-voorwaarden"]').getAttribute('href'))
      .toBe('https://surirent.sr/algemene-voorwaarden');
    expect(host.querySelector('[data-testid="registration-footer"] a').getAttribute('href'))
      .toBe('https://surirent.sr/contact');
    await act(async () => host.querySelector('[data-testid="registration-payment-stripe-card"]').click());
    await act(async () => host.querySelector('[data-testid="registration-payment-submit"]').click());
    expect(host.querySelector('.registration-card-support a').getAttribute('href'))
      .toBe('https://surirent.sr/contact');
  } finally {
    if (cleanup) await cleanup();
    if (previousHost === undefined) delete process.env.REACT_APP_MARKETING_HOST;
    else process.env.REACT_APP_MARKETING_HOST = previousHost;
  }
});

test('iDEAL uses the shared software popup and completes with a registration return URL', async () => {
  mockConfirmPayment.mockResolvedValue({});
  const { host, cleanup } = await setup();
  try {
    await act(async () => host.querySelector('[data-testid="registration-payment-stripe-ideal"]').click());
    expect(api.post).not.toHaveBeenCalled();
    await act(async () => host.querySelector('[data-testid="registration-payment-submit"]').click());
    expect(host.querySelector('[data-testid="stripe-element"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="registration-card-checkout"]')).toBeNull();
    const dialog = host.querySelector('[data-testid="registration-payment-modal"]');
    expect(dialog.querySelector('[data-testid="registration-ideal-checkout"]')).not.toBeNull();
    expect(dialog.querySelector('h1').textContent).toBe('Betalen met iDEAL');
    expect(dialog.querySelector('[aria-label="iDEAL"]')).not.toBeNull();
    expect(dialog.querySelector('[aria-label="Visa, Mastercard en UnionPay"]')).toBeNull();
    expect(dialog.querySelector('header')).toBeNull();
    expect(dialog.querySelector('[data-testid="registration-card-software"]').textContent).toContain('Verhuurbeheer & boekhouding');
    expect(dialog.querySelector('[data-testid="registration-card-amount"]').textContent).toBe('SRD 3000');
    expect(dialog.querySelector('[data-testid="checkout-eur-amount"]').textContent.replace(/\s+/g, ' ')).toBe('€ 5,00');
    expect(dialog.querySelector('[data-testid="checkout-pay-btn"]').textContent.replace(/\s+/g, ' ')).toContain('Betalen · € 5,00');
    expect(dialog.querySelectorAll('input')).toHaveLength(0);
    expect(api.post).toHaveBeenCalledWith('/saas-stripe/create-intent', { method: 'ideal', invoice_id: invoice.id });
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(mockNavigate).not.toHaveBeenCalled();
    await act(async () => host.querySelector('[data-testid="checkout-form"]').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    const returnUrl = new URL(mockConfirmPayment.mock.calls[0][0].confirmParams.return_url);
    expect(returnUrl.pathname).toBe('/saas/registration-payment/invoice-123');
    expect(returnUrl.searchParams.get('provider')).toBe('stripe');
    expect(returnUrl.searchParams.get('pi')).toBe('pi-123');
    expect(host.querySelector('[data-testid="checkout-success"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="registration-progress-step-6"]').getAttribute('aria-current')).toBe('step');
  } finally { await cleanup(); }
});

test('a failed card payment opens the matching retry page', async () => {
  mockConfirmPayment.mockResolvedValue({ error: { type: 'card_error', message: 'Geweigerd' } });
  const { host, cleanup } = await setup();
  try {
    await act(async () => host.querySelector('[data-testid="registration-payment-stripe-card"]').click());
    await act(async () => host.querySelector('[data-testid="registration-payment-submit"]').click());
    await act(async () => host.querySelector('[data-testid="checkout-form"]').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(mockNavigate).toHaveBeenCalledWith('/saas/checkout/invoice-123?retry=1', { replace: true });
    expect(host.querySelector('[data-testid="registration-payment-stripe-card"]')).not.toBeNull();
  } finally { await cleanup(); }
});

test('card checkout defaults to Suriname without the optional Link signup', async () => {
  const { host, cleanup } = await setup();
  try {
    await act(async () => host.querySelector('[data-testid="registration-payment-stripe-card"]').click());
    await act(async () => host.querySelector('[data-testid="registration-payment-submit"]').click());
    expect(mockPaymentElementOptions).toHaveBeenLastCalledWith(expect.objectContaining({
      defaultValues: { billingDetails: { address: { country: 'SR' } } },
      wallets: { link: 'never' },
    }));
  } finally { await cleanup(); }
});

test.each([
  { amount: 3000, total_amount: 3000, paid_amount: 0 },
  { amount: 4817.74, total_amount: 7720.97, paid_amount: 2903.23 },
])('registration card popup uses the secure styled form and provider balance: %j', async (providerInvoice) => {
  api.post.mockImplementation((path) => {
    if (path === '/saas-stripe/create-intent') return Promise.resolve({ data: {
      method: 'card', payment_intent_id: 'pi-123', amount_eur_cents: 500,
      publishable_key: 'pk_test', client_secret: 'secret', currency: 'SRD',
      total_amount: providerInvoice.amount, can_save_card: true, mode: 'test',
      invoices: [{ ...invoice, ...providerInvoice, invoice_number: 'INV-123' }],
    } });
    if (path === '/saas-stripe/intent-save-card') return Promise.resolve({ data: { ok: true } });
    throw new Error(`Unexpected request: ${path}`);
  });
  const { host, cleanup } = await setup();
  try {
    await act(async () => host.querySelector('[data-testid="registration-payment-stripe-card"]').click());
    await act(async () => host.querySelector('[data-testid="registration-payment-submit"]').click());
    const dialog = host.querySelector('[data-testid="registration-payment-modal"]');
    expect(dialog.querySelector('[data-testid="registration-card-checkout"]')).not.toBeNull();
    expect(document.getElementById(dialog.getAttribute('aria-labelledby')).textContent).toBe('Creditcard');
    expect(dialog.textContent).not.toContain('Beveiligde betaling');
    expect(dialog.textContent).not.toContain('Uw betaling is veilig en wordt versleuteld');
    expect(dialog.querySelector('.registration-card-payment-banner')).toBeNull();
    expect(dialog.querySelector('.registration-card-summary img')).toBeNull();
    expect(dialog.querySelector('[data-testid="registration-card-software"]').textContent).toContain('Verhuurbeheer & boekhouding');
    expect(dialog.querySelector('h1').textContent).toBe('Betalen met Creditcard');
    expect(dialog.querySelector('[data-testid="registration-card-amount"]').textContent).toBe(`SRD ${providerInvoice.amount}`);
    expect(dialog.querySelector('[data-testid="checkout-summary"]').textContent).toContain('#INV-123');
    expect(dialog.querySelector('[data-testid="checkout-eur-amount"]').textContent.replace(/\s+/g, ' ')).toBe('€ 5,00');
    expect(dialog.querySelector('[data-testid="checkout-pay-btn"]').textContent.replace(/\s+/g, ' ')).toContain('Betalen · € 5,00');
    expect(dialog.querySelector('[data-testid="stripe-element"]')).not.toBeNull();
    expect(dialog.querySelectorAll('input:not([type="checkbox"])')).toHaveLength(0);
    expect(mockStripeElementsOptions).toHaveBeenLastCalledWith(expect.objectContaining({
      clientSecret: 'secret', locale: 'nl',
      appearance: expect.objectContaining({ variables: expect.objectContaining({ colorPrimary: '#FF5C00' }) }),
    }));
    const saveCard = dialog.querySelector('[data-testid="checkout-save-card-input"]');
    expect(saveCard.checked).toBe(false);
    await act(async () => saveCard.click());
    expect(saveCard.checked).toBe(true);
    expect(api.post).toHaveBeenCalledWith('/saas-stripe/intent-save-card', { payment_intent_id: 'pi-123', save: true });
    const contact = dialog.querySelector('a[href$="/contact"]');
    expect(contact.target).toBe('_blank');
    expect(document.activeElement.getAttribute('aria-label')).toBe('Betaalvenster sluiten');
    await act(async () => dialog.querySelector('[aria-label="Betaalvenster sluiten"]').click());
    expect(host.querySelector('[data-testid="registration-payment-modal"]')).toBeNull();
    expect(api.post.mock.calls.filter(([path]) => path === '/saas-stripe/create-intent')).toHaveLength(1);
    expect(mockConfirmPayment).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('invalid card details stay on the form instead of starting another payment', async () => {
  mockConfirmPayment.mockResolvedValue({ error: { type: 'validation_error', message: 'Controleer je kaartgegevens' } });
  const { host, cleanup } = await setup();
  try {
    await act(async () => host.querySelector('[data-testid="registration-payment-stripe-card"]').click());
    await act(async () => host.querySelector('[data-testid="registration-payment-submit"]').click());
    await act(async () => host.querySelector('[data-testid="checkout-form"]').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(host.querySelector('[data-testid="checkout-err"]').textContent).toContain('Controleer je kaartgegevens');
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(api.post).toHaveBeenCalledTimes(1);
  } finally { await cleanup(); }
});

test.each([
  { paid: 0, expected: 3000 },
  { paid: 2903.23, expected: 4817.74 },
  { paid: 2903.23, expected: 1500, installment: true },
])('bank transfer shares the software popup and preserves proof upload and amount: %j', async ({ paid, expected, installment }) => {
  const originalGet = api.get.getMockImplementation();
  const billingInvoice = {
    ...invoice, invoice_number: 'INV-BANK-123', amount: paid ? 7720.97 : 3000,
    paid_amount: paid, balance_due: paid ? 4817.74 : 3000,
    period_start: '2026-12-01', period_end: '2026-12-31', due_date: '2026-12-10',
    payment_plans: installment ? [{
      installments: 3, schedule: [{ seq: 1, amount: 2000, paid_amount: 500, status: 'partial', due_date: '2026-12-10' }],
    }] : [],
  };
  api.get.mockImplementation((path) => {
    if (path === '/billing/me/invoices') return Promise.resolve({ data: [billingInvoice] });
    if (path === '/billing/bank-details') return Promise.resolve({ data: {
      enabled: true, bank_name: 'Testbank', account_name: 'Demo software',
      account_number: 'DEMO-1234567', swift: 'TESTSR',
    } });
    return originalGet(path);
  });
  api.post.mockResolvedValue({ data: { status: 'pending_approval' } });
  const { host, cleanup } = await setup();
  try {
    await act(async () => host.querySelector('[data-testid="registration-payment-bank-bank"]').click());
    await act(async () => host.querySelector('[data-testid="registration-payment-submit"]').click());
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
    const dialog = host.querySelector('[data-testid="registration-payment-modal"]');
    expect(dialog.querySelector('[data-testid="registration-bank-checkout"]')).not.toBeNull();
    expect(dialog.querySelector('h1').textContent).toBe('Bankoverschrijving');
    expect(dialog.querySelector('header')).toBeNull();
    expect(dialog.querySelector('[aria-label="Bank"]')).not.toBeNull();
    expect(dialog.querySelector('[data-testid="registration-card-software"]').textContent).toContain('Verhuurbeheer & boekhouding');
    expect(dialog.querySelector('[data-testid="registration-card-amount"]').textContent).toBe(`SRD ${expected}`);
    expect(dialog.querySelector('[data-testid="bank-checkout-summary"]').textContent).toContain(installment ? 'Termijn 1/3' : 'Openstaand bedrag');
    const details = dialog.querySelector('[data-testid="bank-checkout-details"]');
    expect(details.textContent).toContain('Testbank');
    expect(details.textContent).toContain('DEMO-1234567');
    expect(details.textContent).toContain('TESTSR');
    expect(details.textContent).toContain('INV-BANK-123');
    expect(details.textContent).toContain(`SRD ${expected.toLocaleString('nl-NL', { minimumFractionDigits: 2 })}`);
    expect(details.querySelector('[aria-label="Rekeningnummer kopiëren"]')).not.toBeNull();
    expect(dialog.querySelector('[data-testid="checkout-eur-amount"]')).toBeNull();
    expect(dialog.querySelector('iframe')).toBeNull();
    const input = dialog.querySelector('[data-testid="bank-checkout-file"]');
    Object.defineProperty(input, 'files', { value: [new File(['demo'], 'bewijs.pdf', { type: 'application/pdf' })] });
    await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
    expect(api.post).toHaveBeenCalledWith('/billing/me/bank-confirm', expect.any(FormData), expect.any(Object));
    expect(api.post.mock.calls[0][1].get('invoice_id')).toBe(invoice.id);
    expect(dialog.querySelector('[data-testid="bank-checkout-pending"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="registration-progress-step-5"]').getAttribute('aria-current')).toBe('step');
    expect(downloadRegistrationCredentialsPdf).not.toHaveBeenCalled();
    await act(async () => dialog.querySelector('[data-testid="bank-checkout-retry"]').click());
    expect(dialog.querySelector('[data-testid="bank-checkout-file"]')).not.toBeNull();
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(host.querySelector('[data-testid="registration-payment-modal"]')).toBeNull();
    expect(api.post).toHaveBeenCalledTimes(1);
  } finally { await cleanup(); }
});

test.each([
  invoice,
  { ...invoice, amount: 7720.97, paid_amount: 2903.23, balance_due: 4817.74 },
])('Uni5Pay link uses the shared software popup and starts only once after Pay: %j', async (billingInvoice) => {
  const originalGet = api.get.getMockImplementation();
  api.get.mockImplementation((path) => {
    if (path === '/saas-uni5pay/public-config') return Promise.resolve({ data: {
      enabled: true, methods: ['link'], hosted_qr_supported: true,
    } });
    if (path === '/billing/me/invoices') return Promise.resolve({ data: [billingInvoice] });
    return originalGet(path);
  });
  api.post.mockImplementation(() => new Promise(() => {}));
  const { host, cleanup } = await setup();
  try {
    expect(api.post).not.toHaveBeenCalled();
    await act(async () => host.querySelector('[data-testid="registration-payment-uni5pay-link"]').click());
    expect(api.post).not.toHaveBeenCalled();
    const submit = host.querySelector('[data-testid="registration-payment-submit"]');
    await act(async () => { submit.click(); submit.click(); });
    const dialog = host.querySelector('[role="dialog"]');
    expect(dialog.querySelector('[data-testid="registration-uni5pay-checkout"]')).not.toBeNull();
    expect(dialog.querySelector('h1').textContent).toBe('Betalen met Uni5Pay+');
    expect(dialog.querySelector('header')).toBeNull();
    expect(dialog.querySelector('[data-testid="registration-card-software"]').textContent).toContain('Verhuurbeheer & boekhouding');
    expect(dialog.querySelector('[data-testid="registration-card-amount"]').textContent).toBe(`SRD ${billingInvoice.balance_due ?? 3000}`);
    expect(dialog.querySelector('[data-testid="checkout-summary"]').textContent).toContain(`SRD ${billingInvoice.balance_due ?? 3000}`);
    expect(dialog.querySelector('[data-testid="checkout-eur-amount"]')).toBeNull();
    expect(dialog.querySelector('[data-testid="stripe-element"]')).toBeNull();
    expect(dialog.querySelector('iframe')).toBeNull();
    expect(dialog.querySelector('img[alt="Uni5Pay+"]')).not.toBeNull();
    expect(dialog.textContent).toContain('Uni5Pay-betaling voorbereiden');
    expect(host.textContent).not.toContain('Verder naar Uni5Pay+');
    expect(api.post).toHaveBeenCalledWith('/saas-uni5pay/create-payment', {
      method: 'link', return_to: '/saas/registration-payment/invoice-123', invoice_id: 'invoice-123',
    });
    expect(api.post).toHaveBeenCalledTimes(1);
    await act(async () => dialog.querySelector('[aria-label="Betaalvenster sluiten"]').click());
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(api.post).toHaveBeenCalledTimes(1);
  } finally { await cleanup(); }
});

test.each([true, false])('the hosted-link QR stays in the red popup with a same-payment fallback (QR available: %s)', async (qrAvailable) => {
  jest.useFakeTimers();
  const paymentLink = 'https://payment.uni5pay.sr/link-123';
  const qrImage = 'data:image/png;base64,AA==';
  const payment = {
    transaction_id: 'tx-hosted', method: 'link', payment_link: paymentLink,
    qr_image: qrAvailable ? qrImage : null, qr_error: qrAvailable ? null : 'De QR-code kon niet worden gelezen.',
    amount: '3000.00', currency: 'SRD', mode: 'test',
    deep_link: 'uni5pay+://payment?qrcode=000201TEST',
    invoice_ids: [invoice.id],
  };
  const originalGet = api.get.getMockImplementation();
  const statusRequest = jest.fn()
    .mockResolvedValueOnce({ data: { ...payment, status: 'pending' } })
    .mockResolvedValueOnce({ data: { ...payment, status: 'pending' } })
    .mockResolvedValue({ data: { ...payment, status: 'paid' } });
  api.get.mockImplementation((path) => {
    if (path === '/saas-uni5pay/public-config') return Promise.resolve({ data: {
      enabled: true, methods: ['link'], hosted_qr_supported: true,
    } });
    if (path === '/saas-uni5pay/payment-status/tx-hosted') return statusRequest();
    return originalGet(path);
  });
  api.post.mockResolvedValue({ data: payment });
  const { host, cleanup } = await setup();
  try {
    const qrOption = host.querySelector('[data-testid="registration-payment-uni5pay-hosted-qr"]');
    expect(qrOption.disabled).toBe(false);
    expect(qrOption.textContent).toContain('Scan en betaal met de Uni5Pay-app');
    await act(async () => qrOption.click());
    expect(api.post).not.toHaveBeenCalled();
    await act(async () => host.querySelector('[data-testid="registration-payment-submit"]').click());
    const dialog = host.querySelector('[data-testid="registration-payment-modal"]');
    expect(dialog.querySelector('iframe')).toBeNull();
    expect(dialog.querySelector('[data-testid="uni5pay-hosted-fallback"]').getAttribute('href')).toBe(paymentLink);
    expect(api.post).toHaveBeenCalledWith('/saas-uni5pay/create-payment', {
      method: 'link', display_qr: true, return_to: '/saas/registration-payment/invoice-123', invoice_id: invoice.id,
    });
    expect(dialog.querySelector('[data-testid="uni5pay-success"]')).toBeNull();
    if (qrAvailable) {
      const qr = dialog.querySelector('[data-testid="uni5pay-qr"]');
      expect(qr.getAttribute('src')).toBe(qrImage);
      expect(dialog.querySelector('a[href^="uni5pay+://"]').getAttribute('href')).toBe(payment.deep_link);
      expect(dialog.textContent).toContain('Betaal SRD 3000.00');
      await act(async () => jest.advanceTimersByTime(3000));
      expect(dialog.querySelector('[data-testid="uni5pay-qr"]')).toBe(qr);
      expect(dialog.querySelector('[data-testid="uni5pay-success"]')).toBeNull();
      await act(async () => jest.advanceTimersByTime(3000));
      expect(dialog.querySelector('[data-testid="uni5pay-success"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="registration-progress-step-6"]').getAttribute('aria-current')).toBe('step');
    } else {
      expect(dialog.textContent).toContain('automatisch opnieuw opgehaald');
      expect(host.querySelector('[data-testid="registration-progress-step-5"]').getAttribute('aria-current')).toBe('step');
    }
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(mockNavigate).not.toHaveBeenCalled();
  } finally {
    await cleanup();
    jest.useRealTimers();
  }
});

test('registration automatically retries a missing QR for the same payment', async () => {
  jest.useFakeTimers();
  const payment = {
    transaction_id: 'tx-hosted', method: 'link', payment_link: 'https://payment.uni5pay.sr/link-123',
    qr_image: null, qr_error: 'QR tijdelijk niet beschikbaar', amount: '3000.00',
    currency: 'SRD', mode: 'test', invoice_ids: [invoice.id],
  };
  const originalGet = api.get.getMockImplementation();
  api.get.mockImplementation((path) => {
    if (path === '/saas-uni5pay/public-config') return Promise.resolve({ data: { enabled: true, methods: ['link'], hosted_qr_supported: true } });
    if (path === '/saas-uni5pay/payment-status/tx-hosted') return Promise.resolve({ data: { ...payment, status: 'pending' } });
    return originalGet(path);
  });
  api.post.mockResolvedValueOnce({ data: payment }).mockResolvedValueOnce({ data: {
    qr_image: 'data:image/png;base64,AA==', deep_link: 'uni5pay+://payment?qrcode=000201TEST',
  } });
  const { host, cleanup } = await setup();
  try {
    await act(async () => host.querySelector('[data-testid="registration-payment-uni5pay-hosted-qr"]').click());
    await act(async () => host.querySelector('[data-testid="registration-payment-submit"]').click());
    const dialog = host.querySelector('[data-testid="registration-payment-modal"]');
    expect(dialog.textContent).toContain('automatisch opnieuw opgehaald');
    expect(dialog.textContent).not.toContain('QR-code opnieuw ophalen');
    await act(async () => jest.advanceTimersByTime(3000));
    expect(api.post).toHaveBeenLastCalledWith('/saas-uni5pay/payment-qr/tx-hosted');
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(dialog.querySelector('[data-testid="uni5pay-qr"]').getAttribute('src')).toBe('data:image/png;base64,AA==');
    await act(async () => jest.advanceTimersByTime(3000));
    expect(dialog.querySelector('[data-testid="uni5pay-qr"]').getAttribute('src')).toBe('data:image/png;base64,AA==');
  } finally {
    await cleanup();
    jest.useRealTimers();
  }
});

test('registration stops automatically retrying after two failures and keeps the payment link', async () => {
  jest.useFakeTimers();
  const payment = {
    transaction_id: 'tx-hosted', method: 'link', payment_link: 'https://payment.uni5pay.sr/link-123',
    qr_image: null, qr_error: 'QR tijdelijk niet beschikbaar', amount: '3000.00',
    currency: 'SRD', mode: 'test', invoice_ids: [invoice.id],
  };
  const originalGet = api.get.getMockImplementation();
  api.get.mockImplementation((path) => {
    if (path === '/saas-uni5pay/public-config') return Promise.resolve({ data: { enabled: true, methods: ['link'], hosted_qr_supported: true } });
    if (path === '/saas-uni5pay/payment-status/tx-hosted') return Promise.resolve({ data: { ...payment, status: 'pending' } });
    return originalGet(path);
  });
  api.post.mockResolvedValueOnce({ data: payment })
    .mockRejectedValueOnce(new Error('Uni5Pay reageert niet.'))
    .mockRejectedValueOnce(new Error('Uni5Pay reageert niet.'));
  const { host, cleanup } = await setup();
  try {
    await act(async () => host.querySelector('[data-testid="registration-payment-uni5pay-hosted-qr"]').click());
    await act(async () => host.querySelector('[data-testid="registration-payment-submit"]').click());
    const dialog = host.querySelector('[data-testid="registration-payment-modal"]');
    await act(async () => jest.advanceTimersByTime(3000));
    await act(async () => jest.advanceTimersByTime(3000));
    expect(dialog.querySelector('[role="alert"]').textContent).toContain('Uni5Pay reageert niet.');
    expect(dialog.querySelector('[data-testid="uni5pay-hosted-fallback"]').getAttribute('href')).toBe(payment.payment_link);
    expect(api.post).toHaveBeenCalledTimes(3);
    await act(async () => jest.advanceTimersByTime(15000));
    expect(api.post).toHaveBeenCalledTimes(3);
  } finally {
    await cleanup();
    jest.useRealTimers();
  }
});

test('kiosk Uni5Pay sends a direct kiosk callback without relying on saved browser storage', async () => {
  api.post.mockImplementation(() => new Promise(() => {}));
  const { host, cleanup } = await setup(
    <EmbeddedRegistrationCheckout.Provider value={{ onPaid: jest.fn(), returnPath: '/c/bedrijf/kiosk?terminal=2#beheer' }}>
      <SaaSRegistrationPayment invoiceId="invoice-123" embedded onBack={jest.fn()} />
    </EmbeddedRegistrationCheckout.Provider>
  );
  try {
    await act(async () => host.querySelector('[data-testid="registration-payment-submit"]').click());
    expect(api.post).toHaveBeenCalledWith('/saas-uni5pay/create-payment', {
      method: 'link',
      invoice_id: 'invoice-123',
      return_to: '/c/bedrijf/kiosk?terminal=2&subscription_checkout=invoice-123#beheer',
    });
    expect(api.post).toHaveBeenCalledTimes(1);
  } finally { await cleanup(); }
});

test.each([
  { embedded: false, balance_due: 4817.74 },
  { embedded: true, balance_due: 4817.74 },
  { embedded: false },
  { embedded: true },
])('partially paid billing invoices show the remaining amount throughout checkout: %j', async ({ embedded, ...balance }) => {
  const partialInvoice = {
    ...invoice, amount: 7720.97, amount_due: 7720.97, paid_amount: 2903.23, ...balance,
  };
  const originalGet = api.get.getMockImplementation();
  api.get.mockImplementation((path) => path === '/billing/me/invoices'
    ? Promise.resolve({ data: [partialInvoice] }) : originalGet(path));
  api.post.mockImplementation(() => new Promise(() => {}));
  const { host, cleanup } = await setup(<SaaSRegistrationPayment invoiceId="invoice-123" embedded={embedded} />);
  try {
    const submit = host.querySelector('[data-testid="registration-payment-submit"]');
    expect(submit.textContent).toContain('Betaal SRD 4.817,74');
    expect(host.textContent).not.toContain('7.720,97');
    if (!embedded) {
      expect(host.querySelector('[data-testid="registration-payment-summary"]').textContent).toContain('SRD 4.817,74');
    }
    await act(async () => submit.click());
    if (!embedded) {
      expect(host.querySelector('[data-testid="registration-card-amount"]').textContent).toBe('SRD 4817.74');
    } else {
      expect(host.querySelector('[data-testid="registration-uni5pay-checkout"]')).toBeNull();
    }
    expect(api.post).toHaveBeenCalledWith('/saas-uni5pay/create-payment', {
      method: 'link', return_to: '/saas/registration-payment/invoice-123', invoice_id: 'invoice-123',
    });
  } finally { await cleanup(); }
});

test('an explicit zero balance does not fall back to the original invoice or plan amount', async () => {
  const originalGet = api.get.getMockImplementation();
  api.get.mockImplementation((path) => path === '/billing/me/invoices'
    ? Promise.resolve({ data: [{ ...invoice, balance_due: 0 }] }) : originalGet(path));
  const { host, cleanup } = await setup();
  try {
    expect(host.querySelector('[data-testid="registration-payment-submit"]').textContent).toContain('Betaal SRD 0,00');
    expect(host.querySelector('[data-testid="registration-payment-submit"]').disabled).toBe(true);
    expect(host.querySelector('[data-testid="registration-payment-summary"]').textContent).toContain('SRD 0,00');
    expect(api.post).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('a previously paid invoice cannot start a second payment', async () => {
  const originalGet = api.get.getMockImplementation();
  api.get.mockImplementation((path) => path === '/billing/me/invoices'
    ? Promise.resolve({ data: [{ ...invoice, status: 'paid' }] }) : originalGet(path));
  const { host, cleanup } = await setup();
  try {
    const button = host.querySelector('[data-testid="registration-payment-submit"]');
    expect(button.disabled).toBe(true);
    expect(host.textContent).toContain('Deze factuur staat niet meer open.');
    await act(async () => button.click());
    expect(api.post).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('a direct QR checkout URL cannot start a new payment or silently switch methods', async () => {
  mockSearchParams.set('method', 'qr');
  const { host, cleanup } = await setup(<SaaSUni5PayCheckout invoiceId="invoice-123" />);
  try {
    expect(host.querySelector('[role="alert"]').textContent).toContain('Uni5Pay QR is uitgeschakeld');
    expect(api.post).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('an existing QR payment can still be checked in registration without starting another payment', async () => {
  jest.useFakeTimers();
  mockSearchParams.set('provider', 'uni5pay');
  mockSearchParams.set('method', 'qr');
  mockSearchParams.set('transaction_id', 'tx-123');
  const qrImage = 'data:image/png;base64,AA==';
  const originalGet = api.get.getMockImplementation();
  api.get.mockImplementation((path) => {
    if (path === '/saas-uni5pay/payment-status/tx-123') return Promise.resolve({ data: {
      status: 'pending', method: 'qr', mode: 'test',
      qr_image: qrImage, invoice_ids: [invoice.id],
    } });
    return originalGet(path);
  });
  const { host, cleanup } = await setup();
  try {
    expect(api.post).not.toHaveBeenCalled();
    const qrCard = host.querySelector('[data-testid="uni5pay-qr-card"]');
    expect(qrCard).not.toBeNull();
    expect(qrCard.querySelector('[data-testid="uni5pay-qr"]').getAttribute('src')).toBe(qrImage);
    expect(qrCard.querySelector('img[alt="Uni5Pay+"]').getAttribute('src')).toBe('/payment-logos/uni5pay.webp');
    expect(qrCard.querySelector('[data-testid="uni5pay-qr-merchant"]')).toBeNull();
    expect(qrCard.textContent).toContain('Scan om te betalen');
    expect(qrCard.textContent).toContain('Testmodus');
    const dialog = host.querySelector('[data-testid="registration-payment-modal"]');
    expect(dialog.querySelector('a')).toBeNull();
    expect(dialog.querySelector('header')).toBeNull();
    expect(dialog.querySelector('footer')).toBeNull();
    expect(dialog.querySelector('[data-testid="uni5pay-summary"]')).toBeNull();
    expect(dialog.querySelectorAll('button')).toHaveLength(1);
    expect(dialog.querySelector('button').getAttribute('aria-label')).toBe('Betaalvenster sluiten');
    expect(document.getElementById(dialog.getAttribute('aria-labelledby')).textContent).toBe('Uni5Pay QR Code');
    expect(host.querySelector('[data-testid="uni5pay-success"]')).toBeNull();
    expect(mockNavigate).not.toHaveBeenCalled();
  } finally {
    await cleanup();
    jest.useRealTimers();
  }
});

test('the QR-only popup completes only after automatic server confirmation', async () => {
  jest.useFakeTimers();
  mockSearchParams.set('provider', 'uni5pay');
  mockSearchParams.set('method', 'qr');
  mockSearchParams.set('transaction_id', 'tx-123');
  const pending = {
    status: 'pending', method: 'qr', mode: 'test',
    invoice_ids: [invoice.id], qr_image: 'data:image/png;base64,AA==',
  };
  let resolveStatus;
  const statusRequest = jest.fn()
    .mockResolvedValueOnce({ data: pending })
    .mockImplementationOnce(() => new Promise((resolve) => { resolveStatus = resolve; }));
  const originalGet = api.get.getMockImplementation();
  api.get.mockImplementation((path) => path === '/saas-uni5pay/payment-status/tx-123'
    ? statusRequest() : originalGet(path));
  const { host, cleanup } = await setup();
  try {
    const dialog = host.querySelector('[data-testid="registration-payment-modal"]');
    const qr = dialog.querySelector('[data-testid="uni5pay-qr"]');
    await act(async () => jest.advanceTimersByTime(3000));
    expect(dialog.querySelector('[data-testid="uni5pay-qr"]')).toBe(qr);
    expect(dialog.querySelector('[data-testid="uni5pay-success"]')).toBeNull();
    await act(async () => resolveStatus({ data: { ...pending, status: 'paid' } }));
    expect(dialog.querySelector('[data-testid="uni5pay-success"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="registration-progress-step-6"]').getAttribute('aria-current')).toBe('step');
    expect(api.post).not.toHaveBeenCalled();
  } finally {
    await cleanup();
    jest.useRealTimers();
  }
});

test('the QR card retains a way to check payment after automatic polling ends', async () => {
  jest.useFakeTimers();
  mockSearchParams.set('provider', 'uni5pay');
  mockSearchParams.set('method', 'qr');
  mockSearchParams.set('transaction_id', 'tx-123');
  const originalGet = api.get.getMockImplementation();
  api.get.mockImplementation((path) => path === '/saas-uni5pay/payment-status/tx-123'
    ? Promise.resolve({ data: {
      status: 'pending', method: 'qr', invoice_ids: [invoice.id], qr_image: 'data:image/png;base64,AA==',
    } }) : originalGet(path));
  const { host, cleanup } = await setup();
  try {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await act(async () => jest.advanceTimersByTime(3000));
    }
    const card = host.querySelector('[data-testid="uni5pay-qr-card"]');
    const retry = card.querySelector('button');
    expect(card.querySelector('[data-testid="uni5pay-qr"]')).not.toBeNull();
    expect(retry.textContent).toContain('Opnieuw controleren');
    const previousRequests = api.get.mock.calls.length;
    await act(async () => retry.click());
    expect(api.get.mock.calls.length).toBe(previousRequests + 1);
    expect(api.post).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="uni5pay-success"]')).toBeNull();
  } finally {
    await cleanup();
    jest.useRealTimers();
  }
});

test('a Uni5Pay startup error is shown immediately without marking the invoice paid', async () => {
  api.post.mockRejectedValue(new Error('Provider niet bereikbaar'));
  const { host, cleanup } = await setup();
  try {
    await act(async () => host.querySelector('[data-testid="registration-payment-uni5pay-link"]').click());
    await act(async () => host.querySelector('[data-testid="registration-payment-submit"]').click());
    expect(host.querySelector('[role="alert"]').textContent).toContain('Kon Uni5Pay-betaling niet starten.');
    expect(host.querySelector('[data-testid="registration-uni5pay-checkout"]')).not.toBeNull();
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(downloadRegistrationCredentialsPdf).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('Uni5Pay keeps the pending form stable while refreshing and only finishes after confirmation', async () => {
  jest.useFakeTimers();
  mockSearchParams.set('provider', 'uni5pay');
  mockSearchParams.set('transaction_id', 'tx-123');
  const pending = {
    status: 'pending', invoice_ids: [invoice.id], method: 'link', currency: 'SRD', amount: 4817.74,
    invoices: [{ ...invoice, amount: 4817.74, paid_amount: 2903.23, total_amount: 7720.97 }],
  };
  let resolveStatus;
  const statusRequest = jest.fn()
    .mockResolvedValueOnce({ data: pending })
    .mockImplementationOnce(() => new Promise((resolve) => { resolveStatus = resolve; }));
  const originalGet = api.get.getMockImplementation();
  api.get.mockImplementation((path) => path === '/saas-uni5pay/payment-status/tx-123'
    ? statusRequest() : originalGet(path));
  const { host, cleanup } = await setup();
  try {
    const dialog = host.querySelector('[data-testid="registration-payment-modal"]');
    const backdrop = dialog.parentElement;
    const summary = dialog.querySelector('[data-testid="checkout-summary"]');
    expect(dialog.querySelector('[data-testid="uni5pay-qr-card"]')).toBeNull();
    const status = dialog.querySelector('[role="status"]');
    const statusText = status.textContent;
    const button = Array.from(dialog.querySelectorAll('button')).find((item) => item.textContent.includes('Status controleren'));
    expect(summary.textContent).toContain('SRD 4817.74');
    expect(summary.textContent).toContain('#INVOICE-');
    expect(dialog.querySelector('[data-testid="registration-card-amount"]').textContent).toBe('SRD 4817.74');
    expect(button.getAttribute('aria-busy')).toBe('false');
    await act(async () => jest.advanceTimersByTime(3000));
    expect(dialog.parentElement).toBe(backdrop);
    expect(dialog.querySelector('[data-testid="checkout-summary"]')).toBe(summary);
    expect(status.textContent).toBe(statusText);
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.disabled).toBe(true);
    expect(dialog.querySelector('[data-testid="uni5pay-success"]')).toBeNull();
    await act(async () => resolveStatus({ data: { ...pending, status: 'paid' } }));
    expect(dialog.querySelector('[data-testid="uni5pay-success"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="registration-progress-step-6"]').getAttribute('aria-current')).toBe('step');
    expect(api.post).not.toHaveBeenCalled();
  } finally {
    await cleanup();
    jest.useRealTimers();
  }
});

test('a provider return downloads the PDF only after the matching invoice is confirmed paid', async () => {
  mockSearchParams.set('provider', 'uni5pay');
  mockSearchParams.set('transaction_id', 'tx-123');
  mockSearchParams.set('provider_return', 'failure');
  getPendingRegistrationInvoiceId.mockReturnValue('invoice-123');
  downloadRegistrationCredentialsPdf.mockResolvedValue(true);
  const originalGet = api.get.getMockImplementation();
  api.get.mockImplementation((path) => path === '/saas-uni5pay/payment-status/tx-123'
    ? Promise.resolve({ data: { status: 'paid', invoice_ids: ['invoice-123'] } }) : originalGet(path));
  const { host, cleanup } = await setup();
  try {
    expect(host.querySelector('[data-testid="uni5pay-success"]')).not.toBeNull();
    expect(downloadRegistrationCredentialsPdf).toHaveBeenCalledWith('invoice-123');
    expect(api.post).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('Mopé return completes registration only for the confirmed invoice', async () => {
  mockSearchParams.set('provider', 'mope');
  mockSearchParams.set('transaction_id', 'mope-tx');
  getPendingRegistrationInvoiceId.mockReturnValue('invoice-123');
  downloadRegistrationCredentialsPdf.mockResolvedValue(true);
  const originalGet = api.get.getMockImplementation();
  api.get.mockImplementation((path) => path === '/saas-mope/payment-status/mope-tx'
    ? Promise.resolve({ data: { status: 'paid', invoice_ids: ['invoice-123'] } }) : originalGet(path));
  const { host, cleanup } = await setup();
  try {
    expect(host.textContent).toContain('Mopé heeft je betaling bevestigd.');
    expect(host.querySelectorAll('[data-testid="registration-shell"]')).toHaveLength(1);
    expect(host.querySelector('[data-testid="registration-progress-step-6"]').getAttribute('aria-current')).toBe('step');
    expect(downloadRegistrationCredentialsPdf).toHaveBeenCalledWith('invoice-123');
    await act(async () => host.querySelector('[aria-label="Betaalvenster sluiten"]').click());
    expect(mockNavigate).toHaveBeenCalledWith('/admin/mijn_abonnement');
    expect(api.post).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test.each([false, true])('Mopé starts once with the remaining balance and preserves the kiosk layout (embedded: %s)', async (embedded) => {
  const originalGet = api.get.getMockImplementation();
  api.get.mockImplementation((path) => path === '/billing/me/invoices'
    ? Promise.resolve({ data: [{ ...invoice, amount: 7720.97, paid_amount: 2903.23, balance_due: 4817.74 }] })
    : originalGet(path));
  api.post.mockImplementation(() => new Promise(() => {}));
  const { host, cleanup } = await setup(<SaaSRegistrationPayment invoiceId={invoice.id} embedded={embedded} onBack={jest.fn()} />);
  try {
    await act(async () => host.querySelector('[data-testid="registration-payment-mope-link"]').click());
    expect(api.post).not.toHaveBeenCalled();
    const submit = host.querySelector('[data-testid="registration-payment-submit"]');
    await act(async () => { submit.click(); submit.click(); });
    expect(api.post).toHaveBeenCalledWith('/saas-mope/create-payment', { invoice_id: invoice.id });
    expect(api.post).toHaveBeenCalledTimes(1);
    if (embedded) {
      expect(host.querySelector('[data-testid="registration-mope-checkout"]')).toBeNull();
      expect(host.querySelector('[data-testid="registration-payment-modal"]')).toBeNull();
    } else {
      const dialog = host.querySelector('[data-testid="registration-payment-modal"]');
      expect(dialog.querySelector('[data-testid="registration-mope-checkout"]')).not.toBeNull();
      expect(dialog.querySelector('h1').textContent).toBe('Betalen met Mopé');
      expect(dialog.querySelector('header')).toBeNull();
      expect(dialog.querySelector('[data-testid="registration-card-software"]').textContent).toContain('Verhuurbeheer & boekhouding');
      expect(dialog.querySelector('[data-testid="registration-card-amount"]').textContent).toBe('SRD 4817.74');
      expect(dialog.querySelector('[data-testid="checkout-summary"]').textContent).toContain('SRD 4817.74');
      expect(dialog.querySelector('img[alt="Mopé"]').getAttribute('src')).toBe('/payment-logos/mope-orange.png');
      expect(dialog.querySelector('[data-testid="checkout-eur-amount"]')).toBeNull();
      expect(dialog.querySelector('[data-testid="stripe-element"]')).toBeNull();
      expect(dialog.querySelector('iframe')).toBeNull();
      const loading = dialog.querySelector('button[aria-busy="true"]');
      expect(loading.disabled).toBe(true);
      expect(loading.textContent).toContain('Mopé-betaling voorbereiden');
      await act(async () => dialog.querySelector('[aria-label="Betaalvenster sluiten"]').click());
      expect(host.querySelector('[data-testid="registration-payment-modal"]')).toBeNull();
      expect(api.post).toHaveBeenCalledTimes(1);
    }
  } finally { await cleanup(); }
});

test('Mopé starts only after Pay and keeps provider errors in the styled popup', async () => {
  api.post.mockRejectedValue(new Error('Mopé is tijdelijk niet bereikbaar'));
  const { host, cleanup } = await setup();
  try {
    await act(async () => host.querySelector('[data-testid="registration-payment-mope-link"]').click());
    expect(api.post).not.toHaveBeenCalled();
    await act(async () => host.querySelector('[data-testid="registration-payment-submit"]').click());
    expect(host.textContent).toContain('Betalen met Mopé');
    expect(api.post).toHaveBeenCalledWith('/saas-mope/create-payment', { invoice_id: 'invoice-123' });
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[role="alert"]').textContent).toContain('Mopé is tijdelijk niet bereikbaar');
    expect(host.querySelector('[data-testid="registration-mope-checkout"]')).not.toBeNull();
    expect(mockNavigate).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('Mopé return for another invoice cannot activate registration', async () => {
  mockSearchParams.set('provider', 'mope');
  mockSearchParams.set('transaction_id', 'mope-tx');
  const originalGet = api.get.getMockImplementation();
  api.get.mockImplementation((path) => path === '/saas-mope/payment-status/mope-tx'
    ? Promise.resolve({ data: { status: 'paid', invoice_ids: ['other-invoice'] } }) : originalGet(path));
  const { host, cleanup } = await setup();
  try {
    expect(host.querySelector('[role="alert"]').textContent).toContain('niet bij deze factuur');
    expect(downloadRegistrationCredentialsPdf).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('a confirmed failed Uni5Pay return opens the retry page', async () => {
  mockSearchParams.set('provider', 'uni5pay');
  mockSearchParams.set('transaction_id', 'tx-123');
  mockSearchParams.set('provider_return', 'success');
  const originalGet = api.get.getMockImplementation();
  api.get.mockImplementation((path) => path === '/saas-uni5pay/payment-status/tx-123'
    ? Promise.resolve({ data: { status: 'failed', invoice_ids: ['invoice-123'] } }) : originalGet(path));
  const { cleanup } = await setup();
  try {
    expect(mockNavigate).toHaveBeenCalledWith('/saas/checkout/invoice-123?retry=1', { replace: true });
    expect(downloadRegistrationCredentialsPdf).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test('a provider return for a different invoice cannot finish registration', async () => {
  mockSearchParams.set('provider', 'stripe');
  mockSearchParams.set('pi', 'pi-123');
  const originalGet = api.get.getMockImplementation();
  api.get.mockImplementation((path) => path === '/saas-stripe/intent-status/pi-123'
    ? Promise.resolve({ data: { status: 'paid', invoice_ids: ['different-invoice'] } }) : originalGet(path));
  const { host, cleanup } = await setup();
  try {
    expect(host.querySelector('[data-testid="checkout-success"]')).toBeNull();
    expect(host.querySelector('[data-testid="checkout-error-msg"]').textContent).toContain('niet bij deze factuur');
    expect(downloadRegistrationCredentialsPdf).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test.each(['card', 'ideal'])('embedded %s checkout completes locally and refreshes the kiosk only after confirmation', async (method) => {
  mockConfirmPayment.mockResolvedValue({});
  const onPaid = jest.fn();
  const onClose = jest.fn();
  const footerHost = document.createElement('footer');
  document.body.appendChild(footerHost);
  const { host, cleanup } = await setup(
    <EmbeddedRegistrationCheckout.Provider value={{ onPaid, footerHost }}>
      <SaaSRegistrationPayment invoiceId="invoice-123" embedded onBack={onClose} />
    </EmbeddedRegistrationCheckout.Provider>,
  );
  try {
    expect(host.querySelector('[data-testid="registration-shell"]')).toBeNull();
    expect(host.querySelector('[data-testid="registration-payment-subscription"]')).toBeNull();
    expect(host.querySelector('[data-testid="registration-payment-summary"]')).toBeNull();
    expect(host.querySelector('[data-testid="registration-payment"]').parentElement.children).toHaveLength(1);
    expect(host.querySelector('[data-testid="registration-payment-submit"]').textContent).toContain('SRD 3.000,00');
    expect(host.textContent).not.toContain('Je account is aangemaakt');
    expect(host.textContent).not.toMatch(/SSL Beveiligd|Je gegevens zijn veilig|Factuur direct|Direct beschikbaar|Directe activatie|Na succesvolle betaling/);
    expect(footerHost.contains(host.querySelector('[data-testid="registration-payment-submit"]'))).toBe(true);
    expect(host.querySelector('a[href$="/algemene-voorwaarden"]').target).toBe('_blank');
    await act(async () => host.querySelector(`[data-testid="registration-payment-stripe-${method}"]`).click());
    expect(api.post).not.toHaveBeenCalled();
    const pay = host.querySelector('[data-testid="registration-payment-submit"]');
    await act(async () => { pay.click(); pay.click(); });
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(onPaid).not.toHaveBeenCalled();
    const cardPay = host.querySelector('[data-testid="checkout-pay-btn"]');
    expect(host.querySelector('[data-testid="registration-card-checkout"]')).toBeNull();
    expect(host.querySelector('[data-testid="registration-ideal-checkout"]')).toBeNull();
    expect(footerHost.contains(cardPay)).toBe(true);
    expect(cardPay.form).toBe(host.querySelector('[data-testid="checkout-form"]'));
    await act(async () => cardPay.click());
    expect(onPaid).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => host.querySelector('[data-testid="checkout-done-btn"]').click());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(mockNavigate).not.toHaveBeenCalled();
  } finally { await cleanup(); footerHost.remove(); }
});

test('a completed kiosk payment still returns to its kiosk after provider parameters are removed', async () => {
  saveKioskCheckout(invoice.id, '/c/demo/kiosk?terminal=2#beheer');
  mockSearchParams.set('retry', '1');
  mockConfirmPayment.mockResolvedValue({});
  const { host, cleanup } = await setup();
  try {
    await act(async () => host.querySelector('[data-testid="registration-payment-stripe-card"]').click());
    await act(async () => host.querySelector('[data-testid="registration-payment-submit"]').click());
    await act(async () => host.querySelector('[data-testid="checkout-pay-btn"]').click());
    const done = host.querySelector('[data-testid="checkout-done-btn"]');
    expect(done.textContent).toBe('Terug naar kiosk');
    await act(async () => done.click());
    expect(mockNavigate).toHaveBeenCalledWith('/c/demo/kiosk?terminal=2#beheer');
    expect(mockNavigate).not.toHaveBeenCalledWith('/admin/mijn_abonnement');
  } finally { await cleanup(); }
});

test('embedded payment failure returns to methods inside the popup instead of navigating away', async () => {
  mockConfirmPayment.mockResolvedValue({ error: { type: 'card_error', message: 'Geweigerd' } });
  const onReset = jest.fn();
  const { host, cleanup } = await setup(
    <EmbeddedRegistrationCheckout.Provider value={{ onPaid: jest.fn() }}>
      <SaaSRegistrationPayment invoiceId="invoice-123" embedded onBack={jest.fn()} onReset={onReset} />
    </EmbeddedRegistrationCheckout.Provider>,
  );
  try {
    await act(async () => host.querySelector('[data-testid="registration-payment-stripe-card"]').click());
    await act(async () => host.querySelector('[data-testid="registration-payment-submit"]').click());
    await act(async () => host.querySelector('[data-testid="checkout-form"]').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(host.querySelector('[data-testid="registration-payment-stripe-card"]')).not.toBeNull();
    expect(host.querySelector('[role="status"]').textContent).toContain('nog niet afgerond');
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(mockNavigate).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test.each([['uni5pay', 3000], ['mope', 5000]])('embedded %s return resumes the existing transaction and waits for server confirmation', async (provider, delay) => {
  jest.useFakeTimers();
  mockSearchParams.set('provider', provider);
  mockSearchParams.set('transaction_id', 'tx-123');
  mockSearchParams.set('provider_return', 'success');
  const originalGet = api.get.getMockImplementation();
  const statusRequest = jest.fn()
    .mockResolvedValueOnce({ data: { status: 'pending', invoice_ids: [invoice.id], method: 'link' } })
    .mockResolvedValue({ data: { status: 'paid', invoice_ids: [invoice.id], method: 'link' } });
  api.get.mockImplementation((path) => path === `/saas-${provider}/payment-status/tx-123`
    ? statusRequest() : originalGet(path));
  const onPaid = jest.fn();
  const onClose = jest.fn();
  const { host, cleanup } = await setup(
    <EmbeddedRegistrationCheckout.Provider value={{ onPaid }}>
      <SaaSRegistrationPayment invoiceId="invoice-123" embedded onBack={onClose} />
    </EmbeddedRegistrationCheckout.Provider>,
  );
  try {
    expect(onPaid).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
    await act(async () => jest.advanceTimersByTime(delay));
    expect(onPaid).toHaveBeenCalledTimes(1);
    const done = [...host.querySelectorAll('button')].find((button) => button.textContent === 'Terug naar kiosk');
    expect(done).toBeDefined();
    await act(async () => done.click());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  } finally { await cleanup(); jest.useRealTimers(); }
});

test('a hosted provider return restores the kiosk before mounting a payment component', async () => {
  saveKioskCheckout(invoice.id, '/kiosk?terminal=1');
  mockSearchParams.set('provider', 'stripe');
  mockSearchParams.set('pi', 'pi-123');
  const { host, cleanup } = await setup();
  try {
    expect(host.querySelector('[data-testid="kiosk-return"]').textContent).toContain('/kiosk?terminal=1&subscription_checkout=invoice-123');
    expect(host.querySelector('[data-testid="checkout-success"]')).toBeNull();
    expect(api.get.mock.calls.some(([path]) => path.includes('intent-status'))).toBe(false);
    expect(api.post).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

test.each([true, false])('embedded bank proof closes locally, including partial payment (invoice paid: %s)', async (invoicePaid) => {
  api.post.mockResolvedValue({ data: { status: 'paid', invoice_paid: invoicePaid } });
  const onPaid = jest.fn();
  const onClose = jest.fn();
  const { host, cleanup } = await setup(
    <EmbeddedRegistrationCheckout.Provider value={{ onPaid }}>
      <SaaSRegistrationPayment invoiceId={invoice.id} embedded onBack={onClose} />
    </EmbeddedRegistrationCheckout.Provider>,
  );
  try {
    await act(async () => host.querySelector('[data-testid="registration-payment-bank-bank"]').click());
    await act(async () => host.querySelector('[data-testid="registration-payment-submit"]').click());
    expect(host.querySelector('[data-testid="registration-bank-checkout"]')).toBeNull();
    const input = host.querySelector('[data-testid="bank-checkout-file"]');
    Object.defineProperty(input, 'files', { value: [new File(['demo'], 'bewijs.pdf', { type: 'application/pdf' })] });
    await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
    expect(api.post).toHaveBeenCalledWith('/billing/me/bank-confirm', expect.any(FormData), expect.any(Object));
    expect(onPaid).toHaveBeenCalledTimes(invoicePaid ? 1 : 0);
    await act(async () => host.querySelector('[data-testid="bank-checkout-success-back"]').click());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mockNavigate).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});
