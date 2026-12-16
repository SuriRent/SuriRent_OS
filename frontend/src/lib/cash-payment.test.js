import { api } from './api';
import { hostConfirm } from '../components/EmbedConfirm';
import { newCashRequestId, postPaymentWithOnlineWarning } from './cash-payment';

Object.defineProperty(globalThis, 'crypto', { value: require('crypto').webcrypto, configurable: true });

jest.mock('./api', () => ({ api: { post: jest.fn() } }));
jest.mock('../components/EmbedConfirm', () => ({ hostConfirm: jest.fn() }));

beforeEach(() => jest.clearAllMocks());

test('creates a unique cash request identifier', () => {
  expect(newCashRequestId()).toMatch(/^[a-f0-9]{32}$/);
  expect(newCashRequestId()).not.toBe(newCashRequestId());
});

test('asks before retrying a cash payment with explicit acknowledgement', async () => {
  api.post.mockRejectedValueOnce({ response: { data: { detail: {
    code: 'online_payment_risk', message: 'Online betaling loopt nog.',
  } } } }).mockResolvedValueOnce({ data: { id: 'payment' } });
  hostConfirm.mockResolvedValue(true);
  const body = { method: 'contant', amount: 40 };
  await expect(postPaymentWithOnlineWarning('/payments', body)).resolves.toEqual({ data: { id: 'payment' } });
  expect(hostConfirm).toHaveBeenCalledWith('Online betaling loopt nog.');
  expect(api.post).toHaveBeenLastCalledWith('/payments', { ...body, acknowledge_online_payment_risk: true });
});

test('does not retry when the warning is declined', async () => {
  api.post.mockRejectedValueOnce({ response: { data: { detail: {
    code: 'online_payment_risk', message: 'Online betaling loopt nog.',
  } } } });
  hostConfirm.mockResolvedValue(false);
  await expect(postPaymentWithOnlineWarning('/payments', { method: 'contant' })).rejects.toThrow('niet geregistreerd');
  expect(api.post).toHaveBeenCalledTimes(1);
});
