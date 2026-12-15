import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { EditableProvider } from '../../lib/landing-editable';
import { ContactPage, Footer, KnowledgePage } from './MarketingLandingV2';
import pages from '../../lib/marketing-seo.json';

jest.mock('react-router-dom', () => ({
  useLocation: () => ({ pathname: '/contact', search: '', hash: '' }),
  useNavigate: () => jest.fn(),
}));
jest.mock('../../components/StatusPill', () => () => null);

test('contact explains that SuriRent provides software rather than property', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ContactPage />));
    expect(host.textContent).toContain('software voor verhuurders en vastgoedbeheerders');
    expect(host.textContent).toContain('biedt zelf geen woningen of percelen te huur of te koop aan');
    expect(host.querySelector('[data-testid="contact-form"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each(['/kennisbank/huuradministratie-suriname', '/kennisbank/huurinkomsten-bijhouden'])(
  'renders the guide and exposes it from the footer: %s', async (path) => {
    const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement('div');
    const root = createRoot(host);
    const onRegister = jest.fn();
    try {
      await act(async () => root.render(<EditableProvider initialContent={{}}>
        <KnowledgePage page={pages[path]} onRegister={onRegister} /><Footer />
      </EditableProvider>));
      expect(host.querySelector('h1').textContent).toBe(pages[path].heading);
      pages[path].sections.forEach(({ heading, body }) => {
        expect(host.textContent).toContain(heading);
        expect(host.textContent).toContain(body);
      });
      expect(host.querySelector(`[data-testid="footer-guides"] a[href="${path}"]`)).not.toBeNull();
      expect(host.querySelector('[data-testid="knowledge-page"] a[href="/contact"]')).not.toBeNull();
      await act(async () => host.querySelector('[data-testid="knowledge-page"] button').click());
      expect(onRegister).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    }
  },
);

test.each([
  [{ v2: { footer: { phone: '+597\u00a0 893 4982' } } }, 'tel:+5978934982'],
  [{ v2: { footer: { phone: '+597 893 4982' } }, marketing: { footer: { phone_href: 'tel:+5971234567' } } }, 'tel:+5971234567'],
  [{}, null],
])('uses the configured phone number or link without a placeholder destination', async (content, expectedHref) => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<EditableProvider initialContent={content}><Footer /></EditableProvider>));
    const link = host.querySelector('[data-edit-path="marketing.footer.phone_href"]');
    expect(link ? link.getAttribute('href') : null).toBe(expectedHref);
    if (!expectedHref) expect(host.textContent).toContain('Telefoonnummer niet beschikbaar');
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
