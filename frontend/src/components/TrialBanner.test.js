import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../lib/api';
import TrialBanner from './TrialBanner';

const mockNavigate = jest.fn();
jest.mock('../lib/api', () => ({ api: { get: jest.fn() } }));
jest.mock('../lib/branded-nav', () => ({ useBrandedNavigate: () => mockNavigate }));

test.each([
  [false, 3, 'nog 3 dagen volledige toegang'],
  [true, 0, 'Toegang beperkt'],
])('shows the balance and subscription payment action for restricted=%s', async (restricted, days, headline) => {
  api.get.mockImplementation((path) => Promise.resolve({ data: path === '/billing/me'
    ? { status: 'past_due', access_restricted: restricted, grace_days_left: days }
    : [
      { id: 'one', status: 'open', amount: 150, paid_amount: 50, currency: 'SRD' },
      { id: 'two', status: 'open', amount: 20, currency: 'EUR' },
      { id: 'paid', status: 'paid', amount: 100, currency: 'SRD' },
    ] }));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<TrialBanner />));
    expect(host.textContent).toContain(headline);
    expect(host.textContent).toContain('SRD 100,00');
    expect(host.textContent).toContain('EUR 20,00');
    expect(host.textContent).not.toContain('Proefperiode');
    await act(async () => host.querySelector('[data-testid="trial-upgrade-btn"]').click());
    expect(mockNavigate).toHaveBeenCalledWith('/admin/mijn_abonnement');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    jest.clearAllMocks();
  }
});
