import { api } from './api';

test('a missing-user response announces its reason for registration session revalidation', async () => {
  const listener = jest.fn();
  window.addEventListener('surirent:auth-error', listener);
  const error = {
    config: { url: '/billing/me' },
    response: { status: 401, data: { detail: 'Gebruiker niet gevonden' } },
  };
  try {
    await expect(api.interceptors.response.handlers[0].rejected(error)).rejects.toBe(error);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0][0].detail).toEqual({ reason: 'gebruiker niet gevonden', url: '/billing/me' });
  } finally {
    window.removeEventListener('surirent:auth-error', listener);
  }
});
