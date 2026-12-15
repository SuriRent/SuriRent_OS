import pages from './marketing-seo.json';
import { marketingHost } from './env';

export const MARKETING_SEO = pages;

export function updateMarketingMeta(pathname, title, description) {
  const origin = `https://${marketingHost() || 'surirent.sr'}`;
  const url = `${origin}${pathname === '/' ? '/' : pathname.replace(/\/+$/, '')}`;
  document.title = title;
  const set = (selector, value) => {
    const element = document.querySelector(selector);
    if (element) element.setAttribute('content', value);
  };
  set('meta[name="description"]', description);
  set('meta[property="og:title"]', title);
  set('meta[property="og:description"]', description);
  set('meta[property="og:url"]', url);
  set('meta[name="twitter:title"]', title);
  set('meta[name="twitter:description"]', description);
  const canonical = document.querySelector('link[rel="canonical"]');
  if (canonical) canonical.setAttribute('href', url);
}
