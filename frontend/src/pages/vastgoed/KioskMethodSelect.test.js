import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { useKioskPaymentMethods } from '../../lib/kiosk-payment-methods';
import { MethodSelect } from './KioskLayout';

jest.mock('../../lib/kiosk-payment-methods', () => ({ useKioskPaymentMethods: jest.fn() }));
jest.mock('react-router-dom', () => ({
  useNavigate: () => jest.fn(), useLocation: () => ({ pathname: '/kiosk' }),
  useParams: () => ({}), Link: ({ children }) => children,
}));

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
