import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { useKioskPaymentMethods } from '../../lib/kiosk-payment-methods';
import { MethodSelect, PaymentFlowGuard } from './KioskLayout';

jest.mock('../../lib/kiosk-payment-methods', () => ({ useKioskPaymentMethods: jest.fn() }));
jest.mock('react-router-dom', () => ({
  useNavigate: () => jest.fn(), useLocation: () => ({ pathname: '/kiosk' }),
  useParams: () => ({}), Link: ({ children }) => children,
}));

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
