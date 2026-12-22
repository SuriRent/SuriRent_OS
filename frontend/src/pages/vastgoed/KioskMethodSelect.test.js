import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { useKioskPaymentMethods } from '../../lib/kiosk-payment-methods';
import { api } from '../../lib/api';
import { MethodSelect, PaymentFlowGuard } from './KioskLayout';

jest.mock('../../lib/kiosk-payment-methods', () => ({ useKioskPaymentMethods: jest.fn() }));
jest.mock('react-router-dom', () => ({
  useNavigate: () => jest.fn(), useLocation: () => ({ pathname: '/kiosk' }),
  useParams: () => ({}), Link: ({ children }) => children,
}));

beforeEach(() => {
  jest.spyOn(api, 'get').mockResolvedValue({ data: { online: true, fresh_for_ms: 20000 } });
});

afterEach(() => jest.restoreAllMocks());

test.each([
  ['pay', null, null],
  ['method', null, { amount: 1 }],
  ['method', {}, null],
  ['confirm', null, { amount: 1 }],
  ['confirm', {}, null],
])('offers safe recovery when %s is missing payment data', async (step, overview, payload) => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const onRecover = jest.fn();
  try {
    await act(async () => root.render(<PaymentFlowGuard step={step} overview={overview} payload={payload} onRecover={onRecover}>
      <button>Betalen</button>
    </PaymentFlowGuard>));
    const alert = host.querySelector('[role="alert"]');
    expect(alert.textContent).toContain('Controleer eerst de betalingsgeschiedenis');
    expect(host.textContent).not.toContain('Betalen');
    await act(async () => alert.querySelector('button').click());
    expect(onRecover).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('allows the payment step when its data is available', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<PaymentFlowGuard step="confirm" overview={{}} payload={{ amount: 1 }}>
      <p>Betaling controleren</p>
    </PaymentFlowGuard>));
    expect(host.textContent).toBe('Betaling controleren');
    expect(host.querySelector('[role="alert"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each([false, true])('shows only Uni5Pay QR in the operator payment choices (posLayout=%s)', async (posLayout) => {
  useKioskPaymentMethods.mockReturnValue({
    loading: false,
    methods: [
      { v: 'contant', l: 'Contant', accent: 'emerald' },
      { v: 'uni5pay_qr', l: 'Uni5Pay+ QR', accent: 'red', uni5pay: 'qr' },
      { v: 'uni5pay_link', l: 'Uni5Pay+', accent: 'red', uni5pay: 'link' },
    ],
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<MethodSelect posLayout={posLayout}
      payload={{ amount: 100, currency: 'SRD' }}
      overview={{ tenant: { name: 'Voorbeeld' }, apartment: { number: '1' } }}
      onBack={() => {}} onConfirm={() => {}} />));
    expect(host.querySelector('[data-testid="method-contant"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="method-uni5pay_qr"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="method-uni5pay_link"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each([false, true])('PIN stays unavailable in the operator kiosk (posLayout=%s)', async (posLayout) => {
  useKioskPaymentMethods.mockReturnValue({
    loading: false,
    methods: [
      { v: 'contant', l: 'Contant', accent: 'emerald' },
      { v: 'pin', l: 'PIN', accent: 'orange' },
    ],
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const onConfirm = jest.fn();
  const onPaymentView = jest.fn();
  try {
    await act(async () => root.render(<MethodSelect posLayout={posLayout}
      payload={{ amount: 100, currency: 'SRD' }}
      overview={{ tenant: { name: 'Voorbeeld' }, apartment: { number: '1' } }}
      customerCommand={{ id: 'command-1', method: 'pin' }}
      onBack={() => {}} onConfirm={onConfirm} onPaymentView={onPaymentView} />));
    const pin = host.querySelector('[data-testid="method-pin-unavailable"]');
    expect(pin.disabled).toBe(true);
    expect(pin.textContent).toContain('één geselecteerde factuur');
    expect(host.querySelector('[data-testid="method-pin"]')).toBeNull();
    await act(async () => pin.click());
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onPaymentView).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="method-contant"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('PIN opens invoice inspection without starting a payment', async () => {
  const connector = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
  const key = 'surirent.pos.connectorPreference:company';
  useKioskPaymentMethods.mockReturnValue({ loading: false, methods: [{ v: 'contant', l: 'Contant', accent: 'emerald' }] });
  window.localStorage.setItem(key, connector);
  const post = jest.spyOn(api, 'post').mockResolvedValue({ data: {
    invoice_id: 'invoice', connector_id: connector, amount_cents: 5000,
    currency: 'SRD', state: 'snapshot_only', dispatch_allowed: false,
    warnings: {
      invoice_reservation: false, rent_claim: false, online_checkout: false, unconfirmed_payment: false,
      provider_history: false, pos_operation: false, pos_preparation: false,
    },
  } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const onConfirm = jest.fn();
  const overview = { tenant: { name: 'Voorbeeld' }, apartment: { number: '1' } };
  try {
    await act(async () => root.render(<MethodSelect companyId="company" overview={overview}
      payload={{ tenant_id: 'tenant', invoice_ids: ['invoice'], amount: 50, currency: 'SRD' }}
      onBack={() => {}} onConfirm={onConfirm} />));
    expect(post).not.toHaveBeenCalled();
    expect(api.get).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="method-pin"]').disabled).toBe(false);
    expect(host.querySelector('[data-testid="pos-invoice-snapshot"]').parentElement.hidden).toBe(true);
    await act(async () => host.querySelector('[data-testid="method-pin"]').click());
    expect(host.querySelector('[data-testid="pos-invoice-snapshot"]').parentElement.hidden).toBe(false);
    expect(post).not.toHaveBeenCalled();
    await act(async () => host.querySelector('[data-testid="pos-invoice-snapshot"] button').click());
    expect(post).toHaveBeenCalledWith(`/kiosk/pos-live-connectors/${connector}/invoice-snapshot`,
      { tenant_id: 'tenant', invoice_id: 'invoice' }, { timeout: 10000 });
    expect(api.get).not.toHaveBeenCalled();
    expect(host.textContent).toContain('SRD 50,00');
    expect(host.textContent).toContain('PIN-betalingen zijn voor deze omgeving nog niet beschikbaar');
    expect(host.querySelector('[data-testid="pos-authorize-invoice"]')).toBeNull();
    expect(onConfirm).not.toHaveBeenCalled();
    await act(async () => root.render(<MethodSelect companyId="company" overview={overview}
      payload={{ tenant_id: 'tenant', invoice_ids: ['invoice', 'other'], amount: 50, currency: 'SRD' }}
      onBack={() => {}} onConfirm={onConfirm} />));
    expect(host.querySelector('[data-testid="pos-invoice-snapshot"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    post.mockRestore();
    window.localStorage.removeItem(key);
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('PIN explains when a connector has not been selected', async () => {
  useKioskPaymentMethods.mockReturnValue({ loading: false, methods: [] });
  window.localStorage.removeItem('surirent.pos.connectorPreference:company');
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<MethodSelect companyId="company"
      overview={{ tenant: { name: 'Voorbeeld' }, apartment: { number: '1' } }}
      payload={{ tenant_id: 'tenant', invoice_ids: ['invoice'], amount: 50, currency: 'SRD' }}
      onBack={() => {}} onConfirm={() => {}} />));
    await act(async () => host.querySelector('[data-testid="method-pin"]').click());
    expect(host.textContent).toContain('Kies eerst een POS-connector');
    expect(host.querySelector('[data-testid="pos-authorize-invoice"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each([false, true])('guards navigation and other methods after an uncertain PIN authorization (posLayout=%s)', async (posLayout) => {
  const connector = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
  const key = 'surirent.pos.connectorPreference:company';
  window.sessionStorage.clear();
  useKioskPaymentMethods.mockReturnValue({ loading: false, methods: [{ v: 'contant', l: 'Contant', accent: 'emerald' }] });
  window.localStorage.setItem(key, connector);
  const cryptoDescriptor = Object.getOwnPropertyDescriptor(window, 'crypto');
  Object.defineProperty(window, 'crypto', { configurable: true, value: {
    randomUUID: () => '3b4cf0de-03f5-4cce-a3ec-e23359a4c02c',
  } });
  const confirm = jest.spyOn(window, 'confirm').mockReturnValue(true);
  const post = jest.spyOn(api, 'post').mockResolvedValueOnce({ data: {
    invoice_id: 'invoice', connector_id: connector, amount_cents: 5000,
    currency: 'SRD', state: 'snapshot_only', dispatch_allowed: false, authorization_available: true,
    warnings: { invoice_reservation: false, rent_claim: false, online_checkout: false,
      unconfirmed_payment: false, provider_history: false, pos_operation: false, pos_preparation: false },
  } }).mockRejectedValueOnce(new Error('timeout'));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const onConfirm = jest.fn();
  const onBack = jest.fn();
  const props = {
    posLayout,
    companyId: 'company', overview: { tenant: { name: 'Voorbeeld' }, apartment: { number: '1' } },
    payload: { tenant_id: 'tenant', invoice_ids: ['invoice'], amount: 50, currency: 'SRD' },
    onBack, onConfirm,
  };
  try {
    await act(async () => root.render(<MethodSelect {...props} />));
    await act(async () => host.querySelector('[data-testid="method-pin"]').click());
    await act(async () => host.querySelector('[data-testid="pos-invoice-snapshot"] button').click());
    expect(post).toHaveBeenCalledTimes(1);
    await act(async () => host.querySelector('[data-testid="pos-authorize-invoice"]').click());
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1][0]).toBe(`/kiosk/pos-live-connectors/${connector}/invoice-authorization`);
    expect(host.querySelector('[data-testid="method-contant"]').disabled).toBe(true);
    await act(async () => root.render(<MethodSelect {...props} customerCommand={{ id: 'later', method: 'contant' }} />));
    expect(onConfirm).not.toHaveBeenCalled();
    expect(host.textContent).toContain('kan zijn aangemaakt of gestart');
    const backButtons = posLayout
      ? [host.querySelector('[data-testid="pos-method-back"]')]
      : [host.querySelector('[data-testid="method-back"]'), host.querySelector('[data-testid="method-edit-selection"]')];
    confirm.mockReturnValue(false);
    for (const button of backButtons) {
      await act(async () => button.click());
      expect(onBack).not.toHaveBeenCalled();
    }
    expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('Start geen andere betaling'));
    confirm.mockReturnValue(true);
    await act(async () => backButtons[0].click());
    expect(onBack).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    confirm.mockRestore();
    post.mockRestore();
    window.localStorage.removeItem(key);
    window.sessionStorage.clear();
    if (cryptoDescriptor) Object.defineProperty(window, 'crypto', cryptoDescriptor);
    else delete window.crypto;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

  test('toont het bedrag en de periode voordat een betaalmethode wordt gekozen', async () => {
    useKioskPaymentMethods.mockReturnValue({ loading: false, methods: [
      { v: 'contant', l: 'Contant', accent: 'emerald' },
    ] });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const onBack = jest.fn();
    try {
      await act(async () => root.render(<MethodSelect
        payload={{ amount: 100, currency: 'SRD', note: 'Vooruitbetaling', period_month: 10, period_year: 2026 }}
        overview={{ tenant: { name: 'Voorbeeld' }, apartment: { number: '1' } }}
        onBack={onBack} onConfirm={() => {}} />));
      const summary = host.querySelector('[data-testid="method-payment-summary"]');
      expect(summary.textContent).toContain('Vooruitbetaling · oktober 2026');
      expect(summary.textContent).toContain('100,00');
      expect(summary.textContent).toContain('direct een betaalvenster');
      await act(async () => host.querySelector('[data-testid="method-edit-selection"]').click());
      expect(onBack).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    }
  });

  test('bij een fout kunnen betaalmethoden opnieuw worden opgehaald', async () => {
    const retry = jest.fn();
    useKioskPaymentMethods.mockReturnValue({ loading: false, error: new Error('Netwerkfout'), methods: [], retry });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    try {
      await act(async () => root.render(<MethodSelect
        payload={{ amount: 100, currency: 'SRD' }}
        overview={{ tenant: { name: 'Voorbeeld' }, apartment: { number: '1' } }}
        onBack={() => {}} onConfirm={() => {}} />));
      expect(host.querySelector('[role="alert"]').textContent).toContain('Niet alle betaalmethoden');
      const retryButton = [...host.querySelectorAll('button')].find((button) => button.textContent === 'Betaalmethoden opnieuw ophalen');
      await act(async () => retryButton.click());
      expect(retry).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    }
  });
