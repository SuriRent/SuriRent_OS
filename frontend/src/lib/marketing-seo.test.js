import fs from 'fs';
import os from 'os';
import path from 'path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { EditableProvider } from './landing-editable';
import pages from './marketing-seo.json';
import { MarketingSeo } from '../pages/vastgoed/MarketingLandingV2';

const { buildMarketingSeo } = require('../../scripts/generate-marketing-seo');

jest.mock('react-router-dom', () => ({
  useLocation: () => ({ pathname: '/', search: '', hash: '' }),
  useNavigate: () => jest.fn(),
}));

test('generates route-specific no-JavaScript content, metadata and host-scoped routing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surirent-seo-'));
  try {
    fs.copyFileSync(path.join(process.cwd(), 'public', 'index.html'), path.join(dir, 'index.html'));
    fs.copyFileSync(path.join(process.cwd(), 'public', 'robots.txt'), path.join(dir, 'robots.txt'));
    buildMarketingSeo(dir, 'example.sr');
    const map = fs.readFileSync(path.join(dir, 'marketing-seo-nginx.conf'), 'utf8');
    const sitemap = fs.readFileSync(path.join(dir, 'sitemap.xml'), 'utf8');
    expect(map).toContain('example.sr 1;');
    expect(map).toContain('www.example.sr 1;');
    expect(map).toContain('default 0;');
    Object.entries(pages).forEach(([route, page], index) => {
      const html = fs.readFileSync(path.join(dir, '__marketing-seo', `${index}.html`), 'utf8');
      expect(html).toContain(`<title>${page.title.replace(/&/g, '&amp;')}</title>`);
      expect(html).toContain(`<link rel="canonical" href="https://example.sr${route}" />`);
      expect(html).toContain(`<h1>${page.heading}</h1>`);
      expect(html).toContain(page.summary);
      (page.sections || []).forEach(({ heading, body }) => {
        expect(html).toContain(`<h2>${heading}</h2><p>${body}</p>`);
      });
      expect(map).toContain(`"1:${route}" /__marketing-seo/${index}.html;`);
      expect(sitemap).toContain(`<loc>https://example.sr${route}</loc>`);
    });
    expect(sitemap).not.toContain('app.surirent.sr');
    expect(fs.readFileSync(path.join(dir, 'robots.txt'), 'utf8')).toContain('Sitemap: https://example.sr/sitemap.xml');
    expect(() => buildMarketingSeo(dir, 'example.sr; invalid')).toThrow('geldige hostnaam');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('updates canonical and sharing metadata during navigation and respects editable SEO', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousHead = document.head.innerHTML;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  document.head.innerHTML = '<title>Old</title><link rel="canonical" href="https://surirent.sr/"><meta name="description"><meta property="og:title"><meta property="og:description"><meta property="og:url"><meta name="twitter:title"><meta name="twitter:description">';
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    const content = { marketing: { seo: { features: { title: 'Eigen titel', description: 'Eigen omschrijving' } } } };
    await act(async () => root.render(<EditableProvider initialContent={content}><MarketingSeo pathname="/functies" /></EditableProvider>));
    expect(document.title).toBe('Eigen titel');
    expect(document.querySelector('meta[name="description"]').content).toBe('Eigen omschrijving');
    expect(document.querySelector('meta[property="og:title"]').content).toBe('Eigen titel');
    expect(document.querySelector('meta[property="og:url"]').content).toBe('https://surirent.sr/functies');
    expect(document.querySelector('link[rel="canonical"]').href).toBe('https://surirent.sr/functies');
    await act(async () => root.render(<EditableProvider initialContent={content}><MarketingSeo pathname="/contact" /></EditableProvider>));
    expect(document.title).toBe(pages['/contact'].title);
    expect(document.querySelector('link[rel="canonical"]').href).toBe('https://surirent.sr/contact');
    expect(document.querySelector('meta[name="twitter:description"]').content).toBe(pages['/contact'].description);
    await act(async () => root.render(<EditableProvider initialContent={{ marketing: { seo: { home: { title: 'Homepage title' } } } }}><MarketingSeo pathname="/kennisbank/huuradministratie-suriname/" /></EditableProvider>));
    expect(document.title).toBe(pages['/kennisbank/huuradministratie-suriname'].title);
    expect(document.querySelector('link[rel="canonical"]').href).toBe('https://surirent.sr/kennisbank/huuradministratie-suriname');
  } finally {
    await act(async () => root.unmount());
    document.head.innerHTML = previousHead;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
