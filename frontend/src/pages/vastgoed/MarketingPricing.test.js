import { act } from 'react';
import { createRoot } from 'react-dom/client';
import MarketingLandingV2, { PricingSection } from './MarketingLandingV2';

jest.mock('react-router-dom', () => ({
  useLocation: () => ({ pathname: '/', search: '', hash: '' }),
  useNavigate: () => jest.fn(),
  Link: ({ children, ...props }) => <a {...props}>{children}</a>,
}));
jest.mock('../../components/MarketingWhatsAppButton', () => ({
  __esModule: true,
  default: () => null,
  MarketingHelpLink: () => null,
}));
jest.mock('../../components/RegisterModal', () => ({ open, initialMode, initialPlan, onClose }) => open
  ? <button data-testid="mock-registration" data-plan={initialPlan || ''} onClick={onClose}>{initialMode}</button>
  : null);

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

test('opens the trial by default from the registration link, header and plan', async () => {
  const previousFetch = global.fetch;
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousResizeObserver = globalThis.ResizeObserver;
  const originalUrl = window.location.href;
  const cachedContent = localStorage.getItem('sr_landing_content_v2');
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  global.fetch = jest.fn().mockImplementation((url) => Promise.resolve({
    ok: true,
    json: async () => String(url).includes('/billing/plans')
      ? [{ id: 'starter', name: 'Starter', amount: 3000, currency: 'SRD', features: [], limits: {} }]
      : { content: {} },
  }));
  window.history.replaceState({}, '', '/?register=1');
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<MarketingLandingV2 />));
    expect(host.querySelector('[data-testid="mock-registration"]').textContent).toBe('trial');
    await act(async () => host.querySelector('[data-testid="mock-registration"]').click());
    await act(async () => host.querySelector('[data-testid="topheader-register"]').click());
    expect(host.querySelector('[data-testid="mock-registration"]').textContent).toBe('trial');
    await act(async () => host.querySelector('[data-testid="mock-registration"]').click());
    await act(async () => host.querySelector('[data-testid="plan-cta-starter"]').click());
    expect(host.querySelector('[data-testid="mock-registration"]').textContent).toBe('trial');
    expect(host.querySelector('[data-testid="mock-registration"]').getAttribute('data-plan')).toBe('starter');
  } finally {
    await act(async () => root.unmount());
    window.history.replaceState({}, '', originalUrl);
    if (cachedContent === null) localStorage.removeItem('sr_landing_content_v2');
    else localStorage.setItem('sr_landing_content_v2', cachedContent);
    global.fetch = previousFetch;
    globalThis.ResizeObserver = previousResizeObserver;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
