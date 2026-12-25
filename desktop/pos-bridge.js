const $ = (id) => document.getElementById(id);
const api = window.bridgeApi;
let lastStatus = 'stopped';
let onlineSince = null;
let logs = [];
let terminals = [];

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (minor, currency) => `${currency || 'SRD'} ${(Number(minor || 0) / 100).toFixed(2)}`;
const when = (iso) => (iso ? new Date(iso).toLocaleString('nl-NL') : '-');
const splitAddress = (url) => {
  try { const u = new URL(/^https?:/.test(url) ? url : `http://${url}`); return { ip: u.hostname, port: u.port || (u.protocol === 'https:' ? '443' : '80') }; } catch { return { ip: '-', port: '-' }; }
};

function show(page) {
  document.querySelectorAll('nav button').forEach((b) => b.classList.toggle('active', b.dataset.page === page));
  document.querySelectorAll('.page').forEach((p) => p.classList.toggle('active', p.id === `page-${page}`));
  if (['dashboard', 'pairing', 'log'].includes(page)) loadOverview();
}
document.querySelectorAll('nav button').forEach((button) => button.addEventListener('click', () => show(button.dataset.page)));
$('all-tx').addEventListener('click', () => show('log'));
$('more-log').addEventListener('click', () => show('log'));

function render(state) {
  lastStatus = state.status;
  logs = state.logs || [];
  $('stext').textContent = state.text;
  $('sdot').className = `dot ${state.status}`;
  $('ldot').className = `dot ${state.status}`;
  $('ltext').textContent = state.status === 'online' ? 'Verbonden met SuriRent' : state.text;
  $('log').textContent = logs.join('\n') || 'Nog geen opdrachten.';
  $('log').scrollTop = $('log').scrollHeight;
  $('dash-log').innerHTML = logs.length ? logs.slice(-6).reverse().map((l) => `<div class="logline">${esc(l)}</div>`).join('') : '<div class="empty">Nog geen activiteit.</div>';
  if (state.status === 'online' && !onlineSince) onlineSince = Date.now();
  if (state.status !== 'online') onlineSince = null;
  const banner = $('banner');
  banner.className = `banner ${state.status === 'online' ? '' : (state.status === 'connecting' ? 'warn' : 'bad')}`;
  $('b-tick').textContent = state.status === 'online' ? '\u2713' : (state.status === 'connecting' ? '\u2026' : '!');
  $('b-state').textContent = state.status === 'online' ? 'Ready' : state.text;
  $('b-sub').textContent = state.status === 'online' ? 'Wacht op de volgende opdracht...' : 'Controleer Instellingen als dit blijft staan.';
}

function tick() {
  if (!onlineSince) { $('b-up').textContent = '00:00:00'; return; }
  const s = Math.floor((Date.now() - onlineSince) / 1000);
  $('b-up').textContent = [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((n) => String(n).padStart(2, '0')).join(':');
}
setInterval(tick, 1000);

function txTable(rows) {
  if (!rows.length) return '<div class="empty">Nog geen transacties.</div>';
  return `<table class="tbl"><tr><th>Tijd</th><th>Soort</th><th>Bedrag</th><th>Status</th><th>Facturen</th></tr>${rows.map((t) => {
    const cls = t.status === 'SUCCESS' ? '' : (t.status === 'FAILED' ? 'bad' : 'warn');
    return `<tr><td>${esc(when(t.created_at))}</td><td>${esc(t.category)}</td><td>${esc(money(t.amount_minor, t.currency))}</td>`
      + `<td><span class="pill ${cls}">${esc(t.status)}</span></td><td>${esc((t.invoice_numbers || []).join(', ') || '-')}</td></tr>`;
  }).join('')}</table>`;
}

function termTable(rows) {
  if (!rows.length) return '<div class="empty">Nog geen terminals gekoppeld.</div>';
  return `<table class="tbl"><tr><th>Naam</th><th>Adres</th><th>Gekoppeld</th><th>Laatste test</th><th></th></tr>${rows.map((t) =>
    `<tr><td>${esc(t.name)}</td><td>${esc(t.base_url)}</td><td class="${t.paired ? 'ok' : 'warn'}">${t.paired ? 'Ja' : 'Nee'}</td>`
    + `<td>${esc(t.last_health_error || (t.last_health_at ? when(t.last_health_at) : 'Nog niet getest'))}</td>`
    + `<td><button class="btn ghost" data-test="${esc(t.base_url)}">Testen</button><div class="msg" data-res="${esc(t.base_url)}"></div></td></tr>`).join('')}</table>`;
}

function renderTerminalInfo() {
  const t = terminals.find((x) => x.paired) || terminals[0];
  if (!t) {
    ['t-name', 't-ip', 't-port', 't-agent', 't-sdk', 't-auth', 't-clients', 'b-ip', 'b-port'].forEach((id) => { $(id).textContent = '-'; });
    return;
  }
  const { ip, port } = splitAddress(t.base_url);
  const h = t.last_health || {};
  $('t-name').textContent = t.name;
  $('t-ip').textContent = ip; $('b-ip').textContent = ip;
  $('t-port').textContent = port; $('b-port').textContent = port;
  $('t-agent').textContent = h.agent_version || 'niet gemeld';
  $('t-sdk').textContent = h.sdk_version || 'niet gemeld';
  $('t-auth').textContent = t.paired ? 'HMAC-SHA256' : 'Niet gekoppeld';
  $('t-clients').textContent = String(terminals.filter((x) => x.paired).length);
}

async function loadOverview() {
  const data = await api.getOverview();
  if (!data.ok) {
    const html = `<div class="empty">${esc(data.error)}</div>`;
    ['dash-tx', 'tx-list', 'term-list'].forEach((id) => { $(id).innerHTML = html; });
    return;
  }
  terminals = data.terminals;
  $('dash-tx').innerHTML = txTable(data.transactions.slice(0, 5));
  $('tx-list').innerHTML = txTable(data.transactions);
  $('term-list').innerHTML = termTable(data.terminals);
  renderTerminalInfo();
}

$('term-list').addEventListener('click', async (event) => {
  const address = event.target.dataset && event.target.dataset.test;
  if (!address) return;
  const out = [...document.querySelectorAll('[data-res]')].find((el) => el.dataset.res === address);
  out.textContent = 'Testen...';
  const result = await api.testTerminal(address);
  out.className = `msg ${result.ok ? 'ok' : 'bad'}`;
  out.textContent = result.ok ? `Bereikbaar (${result.ms} ms)` : result.error;
});
$('dash-test').addEventListener('click', async () => {
  const t = terminals.find((x) => x.paired) || terminals[0];
  if (!t) { $('dash-test-msg').textContent = 'Geen terminal.'; return; }
  $('dash-test-msg').className = 'msg';
  $('dash-test-msg').textContent = 'Testen...';
  const result = await api.testTerminal(t.base_url);
  $('dash-test-msg').className = `msg ${result.ok ? 'ok' : 'bad'}`;
  $('dash-test-msg').textContent = result.ok ? `Bereikbaar (${result.ms} ms)` : result.error;
});

api.getConfig().then((config) => {
  $('server').value = config.server;
  if (config.hasKey) $('key').placeholder = 'Sleutel is opgeslagen (leeg laten om te behouden)';
  render(config);
  setTimeout(loadOverview, config.hasKey ? 1500 : 0);
});
api.getInfo().then((info) => {
  $('sver').textContent = `Versie ${info.version}`;
  $('i-ver').textContent = info.version;
  $('i-host').textContent = info.hostname;
  $('i-server').textContent = info.server || '-';
  $('autostart').checked = info.autostart;
});
api.onState((state) => { const was = lastStatus; render(state); if (was !== 'online' && state.status === 'online') loadOverview(); });

$('autostart').addEventListener('change', (e) => api.setAutostart(e.target.checked));
$('save').addEventListener('click', async () => {
  $('err').textContent = '';
  const result = await api.saveAndStart({ server: $('server').value, key: $('key').value });
  if (!result.ok) $('err').textContent = result.error;
  else { $('key').value = ''; api.getInfo().then((info) => { $('i-server').textContent = info.server || '-'; }); }
});
$('stop').addEventListener('click', () => api.stop());
$('term-refresh').addEventListener('click', loadOverview);
$('tx-refresh').addEventListener('click', loadOverview);
$('ttest').addEventListener('click', async () => {
  $('pairMsg').className = 'msg';
  $('pairMsg').textContent = 'Testen...';
  const result = await api.testTerminal($('taddr').value);
  $('pairMsg').className = `msg ${result.ok ? 'ok' : 'bad'}`;
  $('pairMsg').textContent = result.ok ? `Terminal bereikbaar (${result.ms} ms).` : result.error;
});
$('pair').addEventListener('click', async () => {
  $('pairMsg').className = 'msg';
  $('pairMsg').textContent = 'Koppelen...';
  const result = await api.pairTerminal({ name: $('tname').value, address: $('taddr').value, code: $('tcode').value });
  $('pairMsg').className = `msg ${result.ok ? 'ok' : 'bad'}`;
  $('pairMsg').textContent = result.ok ? 'Terminal gekoppeld. Je kunt nu pinbetalingen starten in SuriRent.' : result.error;
  if (result.ok) { $('tcode').value = ''; loadOverview(); }
});
setInterval(() => { if (lastStatus === 'online') loadOverview(); }, 30000);
