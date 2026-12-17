import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../../../lib/api';
import SmsCredit from './SmsCredit';

jest.mock('../../../lib/api', () => ({
  api: { get: jest.fn() },
  formatError: () => 'Saldo niet bereikbaar',
}));

test.each([false, true])('toont het saldo bij openen van SMS-status (platform=%s)', async (platform) => {
  api.get.mockResolvedValueOnce({ data: { credit_eur: '12.50' } });
  const host = document.createElement('div');
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SmsCredit platform={platform} />));
    expect(api.get).toHaveBeenLastCalledWith(`${platform ? '/superadmin' : ''}/settings/messente/credit`);
    expect(host.textContent).toContain('BudgetSMS-saldo: € 12.50');
    api.get.mockRejectedValueOnce(new Error('offline'));
    await act(async () => host.querySelector('button').click());
    expect(host.textContent).toContain('Saldo niet bereikbaar');
    expect(host.textContent).not.toContain('€ 12.50');
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
