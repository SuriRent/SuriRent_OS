import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { PricingSection } from './MarketingLandingV2';

jest.mock('react-router-dom', () => ({
  useLocation: () => ({ pathname: '/', search: '', hash: '' }),
  useNavigate: () => jest.fn(),
  Link: ({ children, ...props }) => <a {...props}>{children}</a>,
}));

test('shows configured modules instead of duplicate feature descriptions', async () => {
  const previousFetch = global.fetch;
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  global.fetch = jest.fn().mockResolvedValue({
    ok: true,
    json: async () => [
      {
        id: 'starter', name: 'Starter', amount: 3000, currency: 'SRD',
        features: ['Kiosk terminal', 'Custom legacy benefit'],
        limits: { max_apartments: 10, allow_kiosk: true, allow_stripe: true, allow_mope: false, allow_uni5pay: true },
      },
      { id: 'new', name: 'New', amount: 1000, currency: 'SRD', features: ['Old benefit'], limits: {} },
    ],
  });
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<PricingSection onDemo={jest.fn()} />));
    const starter = host.querySelector('[data-testid="plan-starter"]');
    expect(starter.textContent.match(/Kiosk terminal/g)).toHaveLength(1);
    expect(starter.textContent).not.toContain('Custom legacy benefit');
    expect(starter.textContent).toContain('Stripe betalingen');
    expect(starter.textContent).toContain('Mopé betalingen');
    expect(starter.textContent).toContain('Uni5Pay+ QR & betaallink');
    const mope = Array.from(starter.querySelectorAll('div')).find((element) => element.textContent === 'Mopé betalingen');
    expect(mope.className).toContain('line-through');
    expect(starter.textContent.indexOf('Modules')).toBeLessThan(starter.textContent.indexOf('Limieten'));
    const newPlan = host.querySelector('[data-testid="plan-new"]');
    expect(newPlan.textContent).toContain('Modules');
    expect(newPlan.textContent).not.toContain('Old benefit');
    expect(host.querySelector('[data-testid="plan-enterprise"]').textContent).toContain('Custom integraties');
  } finally {
    await act(async () => root.unmount());
    global.fetch = previousFetch;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
