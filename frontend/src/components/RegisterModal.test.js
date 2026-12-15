import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import * as registrationPayment from '../lib/registration-payment';
import RegisterModal from './RegisterModal';

jest.mock('react-router-dom', () => ({
  useNavigate: () => jest.fn(),
  useParams: () => ({}),
  useSearchParams: () => [new URLSearchParams()],
}));
jest.mock('../lib/auth', () => ({ useAuth: jest.fn() }));
jest.mock('../lib/api', () => ({
  api: { get: jest.fn() },
  formatError: (error, fallback) => error?.message || fallback,
}));
jest.mock('../lib/branded-nav', () => ({
  RESERVED_SLUGS: new Set(),
  useBrandedNavigate: () => jest.fn(),
}));
jest.mock('../lib/kioskEntry', () => ({ afterPasswordLogin: jest.fn() }));
jest.mock('../lib/registrationCredentialsPdf', () => ({
  saveRegistrationCredentials: jest.fn(),
}));
jest.mock('../pages/SaaSStripeCheckout', () => () => null);
jest.mock('../pages/SaaSUni5PayCheckout', () => () => null);
jest.mock('../pages/SaaSBankCheckout', () => () => null);

const register = jest.fn();
const plan = {
  id: 'starter', name: 'Starter', amount: 3000, currency: 'SRD',
  description: 'Voor verhuurders', features: ['Facturatie'],
};

beforeEach(() => {
  jest.clearAllMocks();
  localStorage.removeItem('register_lang');
  useAuth.mockReturnValue({ register });
  register.mockResolvedValue({
    company: { slug: 'testbedrijf', pending_invoice_id: 'invoice-123' },
  });
  api.get.mockImplementation((path) => {
    const data = {
      '/billing/plans?currency=SRD': [plan],
      '/saas-stripe/public-config': { enabled: true, methods: ['card'] },
      '/saas-uni5pay/public-config': { enabled: false, methods: [] },
      '/saas-mope/public-config': { enabled: false, methods: [] },
      '/billing/bank-details': { enabled: true },
      '/billing/me': { plan },
      '/billing/me/invoices': [{ id: 'invoice-123', amount: 3000, currency: 'SRD' }],
    };
    return Promise.resolve({ data: data[path] || { available: true } });
  });
});

test('preselects the trial by default and still permits direct payment', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<RegisterModal open onClose={jest.fn()} />));
    expect(host.querySelector('[data-testid="register-mode-trial"]').checked).toBe(true);
    expect(host.querySelector('[data-testid="register-mode-paid"]').checked).toBe(false);
    await act(async () => host.querySelector('[data-testid="register-mode-paid"]').click());
    expect(host.querySelector('[data-testid="register-mode-paid"]').checked).toBe(true);
    await act(async () => root.render(<RegisterModal open={false} onClose={jest.fn()} />));
    await act(async () => root.render(<RegisterModal open initialMode="paid" onClose={jest.fn()} />));
    expect(host.querySelector('[data-testid="register-mode-paid"]').checked).toBe(true);
    await act(async () => root.render(<RegisterModal open={false} onClose={jest.fn()} />));
    await act(async () => root.render(<RegisterModal open onClose={jest.fn()} />));
    expect(host.querySelector('[data-testid="register-mode-trial"]').checked).toBe(true);
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('preserves the registration language choice', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<RegisterModal open onClose={jest.fn()} />));
    const language = host.querySelector('[data-testid="register-lang-toggle"]');
    await act(async () => {
      language.value = 'en';
      language.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(host.textContent).toContain('Step 1 of 4');
    expect(host.textContent).toContain('What is your company called?');
    expect(localStorage.getItem('register_lang')).toBe('en');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    localStorage.removeItem('register_lang');
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('desktop navigation preserves entered details and closes without registering', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const onClose = jest.fn();
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<RegisterModal open onClose={onClose} />));
    const company = host.querySelector('[data-testid="register-company"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(company, 'Testbedrijf');
      company.dispatchEvent(new Event('input', { bubbles: true }));
      const address = host.querySelector('[data-testid="register-address"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(address, 'Teststraat 1');
      address.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => host.querySelector('[data-testid="register-desktop-lang-toggle"]').click());
    await act(async () => host.querySelector('[data-testid="register-lang-en"]').click());
    expect(host.querySelector('[data-testid="register-desktop-step-label"]').textContent).toBe('Step 1 of 4');
    expect(localStorage.getItem('register_lang')).toBe('en');
    await act(async () => host.querySelector('[data-testid="register-next"]').click());
    expect(host.querySelector('[data-testid="register-desktop-step-label"]').textContent).toBe('Step 2 of 4');
    await act(async () => host.querySelector('[data-testid="register-desktop-back"]').click());
    expect(host.querySelector('[data-testid="register-company"]').value).toBe('Testbedrijf');
    await act(async () => host.querySelector('[data-testid="register-next"]').click());
    await act(async () => host.querySelector('[data-testid="register-desktop-close"]').click());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(register).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    localStorage.removeItem('register_lang');
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('resumes payment for a pending account instead of starting registration again', async () => {
  useAuth.mockReturnValue({
    register,
    user: { active_company: { billing_status: 'pending_payment', pending_invoice_id: 'invoice-123' } },
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<RegisterModal open onClose={jest.fn()} />));
    expect(host.textContent).toContain('Stap 5 van 6');
    expect(host.querySelector('[data-testid="register-company"]')).toBeNull();
    expect(register).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('continues from the registration form to payment in the same flow', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const fill = async (testId, value) => {
    const input = host.querySelector(`[data-testid="${testId}"]`);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

  };
  const next = async () => act(async () => host.querySelector('[data-testid="register-next"]').click());
  try {
    await act(async () => root.render(<RegisterModal open initialPlan="starter" onClose={jest.fn()} />));
    await act(async () => host.querySelector('[data-testid="register-mode-paid"]').click());
    const flow = host.querySelector('[data-testid="registration-flow"]');
    expect(flow.textContent).toContain('Stap 1 van 6');
    const mobilePhases = flow.querySelector('[aria-label="Registratiefasen"]');
    expect(mobilePhases.querySelector('[aria-current="step"]').textContent).toContain('Registratie');
    expect(flow.querySelector('[data-testid="registration-progress-step-1"]').getAttribute('aria-current')).toBe('step');
    expect(flow.querySelector('[data-testid="registration-progress-step-5"]').textContent).toContain('Betaling');
    await fill('register-company', 'Testbedrijf');
    await fill('register-address', 'Teststraat 1');
    await next();
    await fill('register-name', 'Test Gebruiker');
    await fill('register-phone', '+597 880 1001');
    await next();
    await fill('register-email', 'test@example.com');
    await fill('register-password', 'password123');
    await fill('register-personal-pin', '1234');
    await fill('register-personal-pin-confirm', '1234');
    await next();
    expect(flow.textContent).toContain('Stap 4 van 6');
    expect(flow.querySelector('[data-testid="registration-progress-step-4"]').getAttribute('aria-current')).toBe('step');
    expect(flow.querySelector('[data-testid="register-plan-starter"]')).not.toBeNull();
    await next();
    expect(register).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-testid="registration-flow"]')).toBe(flow);
    expect(flow.textContent).toContain('Stap 5 van 6');
    expect(flow.querySelector('[aria-label="Registratiefasen"] [aria-current="step"]').textContent).toContain('Betaling');
    expect(flow.querySelector('[data-testid="registration-progress-step-5"]').getAttribute('aria-current')).toBe('step');
    expect(flow.querySelectorAll('[data-testid^="registration-progress-step-"]')).toHaveLength(6);
    expect(flow.querySelector('[data-testid="register-side"]')).not.toBeNull();
    expect(flow.querySelector('[data-testid="registration-desktop-brand"]')).not.toBeNull();
    expect(flow.querySelector('[data-testid="registration-payment-stripe-card"]')).not.toBeNull();
    expect(flow.querySelector('[data-testid="registration-payment-bank-bank"]')).not.toBeNull();
    useAuth.mockReturnValue({ register, user: null, registrationReset: true });
    await act(async () => root.render(<RegisterModal open initialPlan="starter" onClose={jest.fn()} />));
    expect(host.querySelector('[data-testid="register-company"]')).not.toBeNull();
    expect(host.textContent).toContain('Je vorige registratie is verwijderd.');
    expect(host.querySelector('[data-testid="register-mode-paid"]').checked).toBe(true);
    useAuth.mockReturnValue({ register, user: null, registrationReset: false });
    await act(async () => root.render(<RegisterModal open initialPlan="starter" onClose={jest.fn()} />));
    expect(host.querySelector('[data-testid="register-company"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('starts a 14-day trial without opening the payment flow', async () => {
  register.mockResolvedValue({ company: { slug: 'testbedrijf', billing_status: 'trial' } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const fill = async (testId, value) => {
    const input = host.querySelector(`[data-testid="${testId}"]`);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const next = async () => act(async () => host.querySelector('[data-testid="register-next"]').click());
  try {
    await act(async () => root.render(<RegisterModal open initialPlan="starter" onClose={jest.fn()} />));
    expect(host.querySelector('[data-testid="register-mode-trial"]').checked).toBe(true);
    expect(host.textContent).toContain('Stap 1 van 4');
    expect(host.querySelector('[data-testid="registration-payment-brand"]').textContent).toContain('Gratis proberen');
    await fill('register-company', 'Testbedrijf');
    await fill('register-address', 'Teststraat 1');
    await next();
    await fill('register-name', 'Test Gebruiker');
    await fill('register-phone', '+597 880 1001');
    await next();
    await fill('register-email', 'test@example.com');
    await fill('register-password', 'password123');
    await fill('register-personal-pin', '1234');
    await fill('register-personal-pin-confirm', '1234');
    await next();
    expect(host.querySelector('[data-testid="register-next"]').textContent).toContain('Proefperiode starten');
    await next();
    expect(register).toHaveBeenCalledWith(expect.objectContaining({
      registration_mode: 'trial', address: 'Teststraat 1', telefoon: '+597 880 1001',
    }));
    expect(host.querySelector('[data-testid="register-trial-success"]').textContent).toContain('zonder bevestiging volgt geen factuur');
    expect(host.querySelector('[data-testid="registration-payment-brand"]').textContent).toContain('Gratis proberen');
    expect(host.querySelector('[data-testid="registration-payment-stripe-card"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('requires a nonblank address and a valid phone before continuing or using Google', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const fill = async (id, value) => {
    const input = host.querySelector(`[data-testid="${id}"]`);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

  };
  try {
    await act(async () => root.render(<RegisterModal open onClose={jest.fn()} />));
    await fill('register-company', 'Testbedrijf');
    await fill('register-address', '   ');
    expect(host.querySelector('[data-testid="register-next"]').disabled).toBe(true);
    await fill('register-address', 'Teststraat 1');
    await act(async () => host.querySelector('[data-testid="register-next"]').click());
    await fill('register-name', 'Test Gebruiker');
    for (const phone of ['', '   ', 'abc', '12345']) {
      await fill('register-phone', phone);
      expect(host.querySelector('[data-testid="register-next"]').disabled).toBe(true);
      expect(host.querySelector('[data-testid="register-google-btn"]').disabled).toBe(true);
    }
    await fill('register-phone', '+597 880 1001');
    expect(host.querySelector('[data-testid="register-next"]').disabled).toBe(false);
    expect(host.querySelector('[data-testid="register-google-btn"]').disabled).toBe(false);
    const save = jest.spyOn(registrationPayment, 'savePendingGoogleRegistration').mockReturnValue(false);
    await act(async () => host.querySelector('[data-testid="register-google-btn"]').click());
    expect(save).toHaveBeenCalledWith('starter', 'trial', {
      telefoon: '+597 880 1001', address: 'Teststraat 1', company_name: 'Testbedrijf',
    });
    expect(host.querySelector('[role="alert"]').textContent).toContain('Sta sessieopslag toe');
    save.mockRestore();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('stores Google registration details only for the pending session and clears them for login', () => {
  const contact = { telefoon: '+597 880 1001', address: 'Teststraat 1', company_name: 'Testbedrijf' };
  try {
    expect(registrationPayment.savePendingGoogleRegistration('starter', 'trial', contact)).toBe(true);
    expect(JSON.parse(sessionStorage.getItem('pending_google_registration_contact'))).toEqual(contact);
    expect(sessionStorage.getItem('pending_google_registration_mode')).toBe('trial');
    registrationPayment.clearPendingGoogleRegistration();
    expect(sessionStorage.getItem('pending_google_registration_contact')).toBeNull();
    expect(sessionStorage.getItem('pending_google_registration_plan')).toBeNull();
    expect(sessionStorage.getItem('pending_google_registration_mode')).toBeNull();
  } finally {
    sessionStorage.clear();
  }
});
