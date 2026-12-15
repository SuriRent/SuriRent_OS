const fs = require('fs');
const path = require('path');
const pages = require('../src/lib/marketing-seo.json');

const root = path.resolve(__dirname, '..');

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

function replaceOne(html, pattern, replacement) {
  if (!pattern.test(html)) throw new Error(`SEO-element ontbreekt: ${pattern}`);
  return html.replace(pattern, () => replacement);
}

function buildMarketingSeo(buildDir, configuredHost = '') {
  const host = (configuredHost.trim().toLowerCase().replace(/^www\./, '') || 'surirent.sr');
  if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)) {
    throw new Error('REACT_APP_MARKETING_HOST moet een geldige hostnaam zonder protocol zijn');
  }
  const origin = `https://${host}`;
  const template = fs.readFileSync(path.join(buildDir, 'index.html'), 'utf8');
  const output = path.join(buildDir, '__marketing-seo');
  fs.mkdirSync(output, { recursive: true });

  const routes = Object.entries(pages);
  const nav = routes.map(([route, page]) => `<a href="${escapeHtml(route)}">${escapeHtml(page.heading)}</a>`).join(' · ');
  const map = [
    'map_hash_bucket_size 512;',
    'map $host $marketing_seo_host {',
    '    default 0;',
    `    ${host} 1;`,
    `    www.${host} 1;`,
    '}',
    'map "$marketing_seo_host:$uri" $marketing_seo_file {',
    '    default "";',
  ];

  routes.forEach(([route, page], index) => {
    const url = origin + route;
    const file = `${index}.html`;
    let html = template;
    html = replaceOne(html, /<html\b/i, '<html data-marketing-page="true"');
    html = replaceOne(html, /<title>[^<]*<\/title>/i, `<title>${escapeHtml(page.title)}</title>`);
    for (const [attribute, name, value] of [
      ['name', 'description', page.description],
      ['property', 'og:title', page.title],
      ['property', 'og:description', page.description],
      ['property', 'og:url', url],
      ['name', 'twitter:title', page.title],
      ['name', 'twitter:description', page.description],
    ]) {
      html = replaceOne(html, new RegExp(`<meta ${attribute}="${name}"[^>]*>`, 'i'),
        `<meta ${attribute}="${name}" content="${escapeHtml(value)}" />`);
    }
    html = replaceOne(html, /<link rel="canonical"[^>]*>/i, `<link rel="canonical" href="${escapeHtml(url)}" />`);
    const sections = (page.sections || []).map(({ heading, body }) =>
      `<section><h2>${escapeHtml(heading)}</h2><p>${escapeHtml(body)}</p></section>`).join('');
    html = replaceOne(html, /<noscript>[\s\S]*?<\/noscript>/i,
      `<noscript><style>#__pwa_splash{display:none!important}body{background:#fff!important;color:#0b1b3f;font:16px/1.6 sans-serif;margin:2rem}</style><main><h1>${escapeHtml(page.heading)}</h1><p>${escapeHtml(page.summary)}</p>${sections}<p>JavaScript is nodig voor de volledige website en app.</p><nav aria-label="Pagina's">${nav}</nav></main></noscript>`);
    fs.writeFileSync(path.join(output, file), html);
    map.push(`    "1:${route}" /__marketing-seo/${file};`);
    if (route !== '/') map.push(`    "1:${route}/" /__marketing-seo/${file};`);
  });
  map.push('}', '');
  fs.writeFileSync(path.join(buildDir, 'marketing-seo-nginx.conf'), map.join('\n'));
  const sitemap = routes.map(([route]) => `  <url><loc>${escapeHtml(origin + route)}</loc></url>`).join('\n');
  fs.writeFileSync(path.join(buildDir, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${sitemap}\n</urlset>\n`);
  const robotsPath = path.join(buildDir, 'robots.txt');
  const robots = fs.readFileSync(robotsPath, 'utf8');
  fs.writeFileSync(robotsPath, replaceOne(robots, /^Sitemap:.*$/mi, `Sitemap: ${origin}/sitemap.xml`));
}

if (require.main === module) {
  buildMarketingSeo(path.join(root, 'build'), process.env.REACT_APP_MARKETING_HOST || '');
  process.stdout.write('[seo] Marketingpagina’s gegenereerd.\n');
}

module.exports = { buildMarketingSeo };
