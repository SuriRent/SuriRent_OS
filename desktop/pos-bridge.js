const $ = (id) => document.getElementById(id);
const api = window.bridgeApi;
let lastStatus = 'stopped';

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (minor, currency) => `${currency || 'SRD'} ${(Number(minor || 0) / 100).toFixed(2)}`;
const when = (iso) => (iso ? new Date(iso).toLocaleString('nl-NL') : '-');

document.querySelectorAll('nav button').forEach((button) => button.addEventListener('click', () => {
  document.querySelectorAll('nav button').forEach((b) => b.classList.toggle('active', b === button));
  document.querySelectorAll('.page').forEach((p) => p.classList.toggle('active', p.id === `page-${button.dataset.page}`));
  if (['dashboard', 'terminals', 'transactions'].includes(button.dataset.page)) loadOverview();
}));

function render(state) {
  lastStatus = state.status;
  $('stext').textContent = state.text;
  $('sdot').className = `dot ${state.status}`;
  $('log').textContent = state.logs.join('\n') || 'Nog geen opdrachten.';
  $('log').scrollTop = $('log').scrollHeight;
  const connected = state.status === 'online';
  $('k-conn').textContent = state.text;
  $('k-conn').className = `kpi-v ${connected ? 'ok' : (state.status === 'stopped' ? '' : 'bad')}`;
}

function txTable(rows) {
  if (!rows.length) return '<div class="empty">Nog geen transacties.</div>';
  return `<table><tr><th>Datum</th><th>Soort</th><th>Bedrag</th><th>Status</th><th>Facturen</th></tr>${rows.map((t) =>
    `<tr><td>${esc(when(t.created_at))}</td><td>${esc(t.category)}</td><td>${esc(money(t.amount_minor, t.currency))}</td>`
    + `<td><span class="badge ${esc(t.status)}">${esc(t.status)}</span></td><td>${esc((t.invoice_numbers || []).join(', ') || '-')}</td></tr>`).join('')}</table>`;
}

function termTable(rows) {
  if (!rows.length) return '<div class="empty">Nog geen terminals gekoppeld.</div>';
  return `<table><tr><th>Naam</th><th>Adres</th><th>Gekoppeld</th><th>Laatste test</th><th></th></tr>${rows.map((t) =>
    `<tr><td>${esc(t.name)}</td><td>${esc(t.base_url)}</td><td class="${t.paired ? 'ok' : 'warn'}">${t.paired ? 'Ja' : 'Nee'}</td>`
    + `<td>${esc(t.last_health_error || (t.last_health_at ? when(t.last_health_at) : 'Nog niet getest'))}</td>`
    + `<td><div class="term-actions"><button class="btn ghost" data-test="${esc(t.base_url)}">Testen</button></div><div class="msg" data-res="${esc(t.base_url)}"></div></td></tr>`).join('')}</table>`;
}

async function loadOverview() {
  const data = await api.getOverview();
  if (!data.ok) {
    const html = `<div class="empty">${esc(data.error)}</div>`;
    ['dash-tx', 'tx-list', 'term-list'].forEach((id) => { $(id).innerHTML = html; });
    $('k-term').textContent = '-'; $('k-today').textContent = '-'; $('k-sum').textContent = '-';
    return;
  }
  const today = new Date().toDateString();
  const todays = data.transactions.filter((t) => new Date(t.created_at).toDateString() === today);
  const paid = todays.filter((t) => t.category === 'sale' && t.status === 'SUCCESS').reduce((sum, t) => sum + Number(t.amount_minor || 0), 0);
  $('k-term').textContent = String(data.terminals.filter((t) => t.paired).length);
  $('k-today').textContent = String(todays.length);
  $('k-sum').textContent = money(paid, 'SRD');
  $('dash-tx').innerHTML = txTable(data.transactions.slice(0, 5));
  $('tx-list').innerHTML = txTable(data.transactions);
  $('term-list').innerHTML = termTable(data.terminals);
}

$('term-list').addEventListener('click', async (event) => {
  const address = event.target.dataset && event.target.dataset.test;
  if (!address) return;
  const out = [...document.querySelectorAll('[data-res]')].find((el) => el.dataset.res === address);
  out.textContent = 'Testen...';
  const result = await api.testTerminal(address);
  out.className = `msg ${result.ok ? 'ok' : 'bad'}`;
  out.textContent = result.ok ? `Bereikbaar (${result.ms} ms)${result.health && result.health.agent_version ? `, agent ${result.health.agent_version}` : ''}` : result.error;
});

api.getConfig().then((config) => {
  $('server').value = config.server;
  if (config.hasKey) $('key').placeholder = 'Sleutel is opgeslagen (leeg laten om te behouden)';
  render(config);
  if (config.hasKey) setTimeout(loadOverview, 1500);
  else loadOverview();
});
api.getInfo().then((info) => {
  $('sver').textContent = `v${info.version}`;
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
