import { api } from './api';
import { afterPasswordLogin } from './kioskEntry';

jest.mock('./api', () => ({
  api: { get: jest.fn(), post: jest.fn() },
}));

beforeEach(() => {
  jest.resetAllMocks();
  localStorage.clear();
  api.post.mockResolvedValue({ data: { token: 'kiosk-session', company: { id: 'company-1' } } });
});

test('demo zonder persoonlijke PIN gaat direct naar de kiosk', async () => {
  api.get.mockResolvedValue({ data: { has_pin: false, setup_allowed: false } });
  const navigate = jest.fn();
  const onNeedPin = jest.fn();

  await afterPasswordLogin({ role: 'admin' }, { navigate, onNeedPin });

  expect(onNeedPin).not.toHaveBeenCalled();
  expect(api.post).toHaveBeenCalledWith('/auth/admin-to-kiosk', {});
  expect(navigate).toHaveBeenCalledWith('/kiosk', { replace: true });
});

test.each([
  { has_pin: false, setup_allowed: true },
  { has_pin: false },
])('echt account zonder PIN blijft verplicht, ook met oude demomarker: %j', async (status) => {
  localStorage.setItem('is_demo_session', '1');
  api.get.mockResolvedValue({ data: status });
  const navigate = jest.fn();
  const onNeedPin = jest.fn();

  await afterPasswordLogin({ role: 'admin' }, { navigate, onNeedPin });

  expect(onNeedPin).toHaveBeenCalledTimes(1);
  expect(api.post).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
  await onNeedPin.mock.calls[0][0]();
  expect(navigate).toHaveBeenCalledWith('/kiosk', { replace: true });
});

test('echt account met bestaande PIN wordt niet opnieuw om setup gevraagd', async () => {
  api.get.mockResolvedValue({ data: { has_pin: true, setup_allowed: true } });
  const navigate = jest.fn();
  const onNeedPin = jest.fn();

  await afterPasswordLogin({ role: 'admin' }, { navigate, onNeedPin });

  expect(onNeedPin).not.toHaveBeenCalled();
  expect(navigate).toHaveBeenCalledWith('/kiosk', { replace: true });
});

test.each([true, false])('factuurlink opent betaalpagina na verplichte PIN-setup indien nodig (%s)', async (hasPin) => {
  api.get.mockResolvedValue({ data: { has_pin: hasPin } });
  const navigate = jest.fn();
  const onNeedPin = jest.fn();
  await afterPasswordLogin({ role: 'admin' }, {
    navigate, onNeedPin, paymentPath: '/saas/registration-payment/invoice-123',
  });
  if (!hasPin) {
    expect(navigate).not.toHaveBeenCalled();
    await onNeedPin.mock.calls[0][0]();
  }
  expect(navigate).toHaveBeenCalledWith('/saas/registration-payment/invoice-123', { replace: true });
  expect(api.post).not.toHaveBeenCalled();
});
