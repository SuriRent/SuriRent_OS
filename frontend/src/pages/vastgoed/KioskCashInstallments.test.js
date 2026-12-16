import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../../lib/api';
import { hostConfirm } from '../../components/EmbedConfirm';
import { PaymentConfirm } from './KioskLayout';

Object.defineProperty(globalThis, 'crypto', { value: require('crypto').webcrypto, configurable: true });

jest.mock('react-router-dom', () => ({
  useNavigate: () => jest.fn(), useLocation: () => ({ pathname: '/kiosk' }),
  useParams: () => ({}), Link: ({ children }) => children,
}));
jest.mock('../../components/EmbedConfirm', () => ({
  ...jest.requireActual('../../components/EmbedConfirm'),
  hostConfirm: jest.fn(),
}));

const payload = {
  tenant_id: 'tenant-a', amount: 40, plain_amount: 10, currency: 'SRD', method: 'contant', category: 'huur',
  plan_items: [{ plan_id: 'plan-a', seq: 1, amount: 30 }],
};
const overview = { tenant: { name: 'Huurder' }, apartment: { number: '1' } };
const warning = { response: { data: { detail: { code: 'online_payment_risk', message: 'Online betaling loopt nog.' } } } };

test.each([false, true])('controleert termijnrisico vóór alle betalingen; bevestiging %s', async (confirmed) => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const success = jest.fn();
  hostConfirm.mockResolvedValue(confirmed);
  const post = jest.spyOn(api, 'post').mockImplementation((url, body) => {
    if (url === '/kiosk/payments/cash-risk') return Promise.resolve({ data: { acknowledged: false } });
    if (url.includes('/cash-risk')) {
      return body.acknowledge_online_payment_risk
        ? Promise.resolve({ data: { acknowledged: true } }) : Promise.reject(warning);
    }
    return Promise.resolve({ data: { id: 'payment', payment: { receipt_number: 'B1' } } });
  });
  try {
    await act(async () => root.render(<PaymentConfirm payload={payload} overview={overview} onBack={jest.fn()} onSuccess={success} />));
    await act(async () => host.querySelector('[data-testid="confirm-submit"]').click());
    const calls = post.mock.calls;
    expect(calls[0][0]).toBe('/kiosk/payments/cash-risk');
    expect(calls[1][0]).toContain('/installments/1/cash-risk');
    if (confirmed) {
      expect(calls[2][1].cash_request_id).toBe(calls[1][1].cash_request_id);
      expect(calls[3][0]).toContain('/installments/1/pay');
      expect(calls[3][1].acknowledge_online_payment_risk).toBe(true);
      expect(success).toHaveBeenCalledTimes(1);
    } else {
      expect(calls).toHaveLength(2);
      expect(success).not.toHaveBeenCalled();
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
    post.mockRestore();
    hostConfirm.mockReset();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
