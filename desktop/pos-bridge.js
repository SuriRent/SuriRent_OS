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

const PAGE_MAP = { terminals: 'pairing', payments: 'log', history: 'log', refunds: 'soon', daily: 'soon', images: 'soon', security: 'soon' };
function show(page) {
  if (page === 'pairdlg') { page = 'pairing'; setTimeout(() => $('tcode').focus(), 50); }
  const target = PAGE_MAP[page] || page;
  document.querySelectorAll('nav button').forEach((b) => b.classList.toggle('active', b.dataset.page === page));
  document.querySelectorAll('.page').forEach((p) => p.classList.toggle('active', p.id === `page-${target}`));
  if (target === 'soon') {
    $('soon-title').textContent = (document.querySelector(`nav button[data-page="${page}"]`) || {}).textContent || '';
    renderTool(page);
  }
  if (['dashboard', 'pairing', 'log'].includes(target)) loadOverview();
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
  $('b-state').textContent = state.status === 'online' ? 'Terminal Online' : state.text;
  $('b-sub').textContent = state.status === 'online' ? 'Alles werkt naar behoren' : 'Controleer Instellingen als dit blijft staan.';
}

function tick() {
  if (!onlineSince) { $('b-up').textContent = '00:00:00'; return; }
  const s = Math.floor((Date.now() - onlineSince) / 1000);
  $('b-up').textContent = [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((n) => String(n).padStart(2, '0')).join(':');
}
setInterval(tick, 1000);

function txTable(rows) {
  if (!rows.length) return '<div class="empty">Nog geen transacties.</div>';
  return `<table class="tbl"><tr><th>Datum &amp; Tijd</th><th>Type</th><th>Bedrag</th><th>Status</th><th>Referentie</th></tr>${rows.map((t) => {
    const cls = t.status === 'SUCCESS' ? '' : (t.status === 'FAILED' ? 'bad' : 'warn');
    const label = { SUCCESS: 'Succes', FAILED: 'Mislukt' }[t.status] || t.status;
    return `<tr class="click" data-tx="${esc(t.id || t.transaction_id)}"><td>${esc(when(t.created_at))}</td><td>${esc(t.category === 'sale' ? 'Sale' : t.category)}</td><td>${esc(money(t.amount_minor, t.currency))}</td>`
      + `<td><span class="pill ${cls}">${esc(label)}</span></td><td>${esc((t.invoice_numbers || []).join(', ') || t.transaction_id || '-')}</td></tr>`;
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
  setTile('qr', h.qr_display);
  setTile('bk', h.basket_display);
  $('s-agent').textContent = h.agent_version || '-';
  $('s-busy').textContent = h.busy === undefined ? '-' : (h.busy ? 'Ja' : 'Nee');
}

function setTile(prefix, value) {
  const on = value === true || value === 'true' || value === 'available' || value === 'enabled';
  const known = value !== undefined && value !== null;
  $(`${prefix}-tile`).textContent = on ? 'Beschikbaar' : (known ? 'Niet beschikbaar' : 'Onbekend');
  $(`${prefix}-tile`).style.color = on ? '#16a34a' : (known ? '#b91c1c' : '#6b7280');
  $(`${prefix}-dot`).className = `dot ${on ? 'online' : (known ? 'offline' : '')}`;
}

// ---- dialogen (snelle acties, transactiedetails)
let qrTimer = null;
let activeQr = null;
let basketId = null;
let txRows = [];
function openDlg(html) { $('dlg').innerHTML = html; $('modal').classList.add('open'); }
async function closeDlg() {
  clearInterval(qrTimer); qrTimer = null;
  if (activeQr) { const id = activeQr; activeQr = null; await api.call('POST', `/qr/${id}/dismiss`, {}); }
  $('modal').classList.remove('open');
}
$('modal').addEventListener('click', (e) => { if (e.target === $('modal') || (e.target.dataset && e.target.dataset.close)) closeDlg(); });

function qrSvg(text) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  return qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true });
}
const normAmount = (v) => String(v || '').trim().replace(',', '.');

function pairDlg() {
  const t = terminals[0];
  openDlg(`<h2>Terminal Koppelen</h2><p class="sub">Voer de pairingcode in die op de terminal verschijnt.</p>
    <label for="pd-addr">Terminaladres</label><input id="pd-addr" placeholder="192.168.100.28:9089" value="${esc(t ? t.base_url : '')}">
    <label for="pd-code">Pairing Code</label><input id="pd-code" maxlength="6" inputmode="numeric" placeholder="123456">
    <p class="sub">Code is 5 minuten geldig.</p><div id="pd-out" class="msg"></div>
    <div class="row"><button class="btn" id="pd-go">Koppelen</button><button class="btn ghost" data-close="1">Annuleren</button></div>`);
  $('pd-code').focus();
  $('pd-go').addEventListener('click', async () => {
    $('pd-out').className = 'msg'; $('pd-out').textContent = 'Koppelen...';
    const r = await api.pairTerminal({ name: (t && t.name) || 'Pinterminal', address: $('pd-addr').value, code: $('pd-code').value });
    $('pd-out').className = `msg ${r.ok ? 'ok' : 'bad'}`;
    $('pd-out').textContent = r.ok ? 'Terminal gekoppeld.' : r.error;
    if (r.ok) loadOverview();
  });
}

function failDlg(message, code, retry) {
  openDlg(`<h2>Betaling Mislukt</h2><div class="failbox">De betaling kon niet worden verwerkt. Controleer de kaart of probeer het opnieuw.</div>
    <table class="kv"><tr><td>Foutcode</td><td>${esc(code || '-')}</td></tr><tr><td>Bericht</td><td>${esc(message || '-')}</td></tr></table>
    <div class="row">${retry ? '<button class="btn" id="fd-retry">Opnieuw Proberen</button>' : ''}<button class="btn ghost" data-close="1">Sluiten</button></div>`);
  if (retry) $('fd-retry').addEventListener('click', retry);
}

function pinDlg() {
  openDlg(`<h2>PIN Betaling</h2><p class="sub">Voer het bedrag in en start de betaling.</p>
    <label for="pn-amount">Bedrag (SRD)</label><input id="pn-amount" inputmode="decimal" placeholder="25.00">
    <label for="pn-ref">Omschrijving (optioneel)</label><input id="pn-ref" placeholder="Huis 7A - Maandhuur">
    <div id="pn-out" class="msg"></div>
    <div class="row"><button class="btn" id="pn-go">Betaling Starten</button><button class="btn ghost" data-close="1">Annuleren</button></div>`);
  $('pn-go').addEventListener('click', () => runPin(normAmount($('pn-amount').value), $('pn-ref').value));
}

async function runPin(amount, reference) {
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(amount) || Number(amount) <= 0) { if ($('pn-out')) { $('pn-out').className = 'msg bad'; $('pn-out').textContent = 'Vul een geldig bedrag in.'; } return; }
  openDlg(`<h2>PIN Betaling</h2><div class="big">Wachten op de terminal...</div><p class="sub">SRD ${esc(amount)} &ndash; laat de klant pinnen.</p><div class="row"><button class="btn ghost" data-close="1">Sluiten</button></div>`);
  const res = await api.call('POST', '/sale', { amount, currency: 'SRD', reference });
  if (!res.ok) { failDlg(res.error, '', () => runPin(amount, reference)); return; }
  const id = res.data.transaction_id;
  const timer = setInterval(async () => {
    if (!$('modal').classList.contains('open')) { clearInterval(timer); return; }
    const st = await api.call('GET', `/transactions/${id}`);
    if (!st.ok) return;
    const s = st.data.status;
    if (s === 'SUCCESS') { clearInterval(timer); loadOverview(); openDlg(`<h2>Betaling Geslaagd</h2><div class="big ok">SRD ${esc(amount)} ontvangen</div><div class="row"><button class="btn ghost" data-close="1">Sluiten</button></div>`); }
    else if (s === 'FAILED' || s === 'TIMEOUT') { clearInterval(timer); loadOverview(); const f = st.data.provider_fields || {}; failDlg(st.data.message || f.rsp_msg, f.rsp_code, () => runPin(amount, reference)); }
  }, 3000);
}

const TOOLS = {
  refunds: { title: 'Terugbetalingen', html: `<p class="sub">Terugbetaling van een eerdere PIN-betaling (de klant hoeft de kaart niet te tonen).</p>
    <label for="rf-ref">Originele referentie (zie Transactie Details)</label><input id="rf-ref">
    <label for="rf-amount">Bedrag (SRD)</label><input id="rf-amount" inputmode="decimal">
    <label for="rf-reason">Reden</label><input id="rf-reason">
    <div class="row"><button class="btn" id="rf-go">Terugbetaling starten</button></div><div id="tool-out" class="msg"></div>`,
  go: 'rf-go', body: () => ({ category: 'refund', amount: normAmount($('rf-amount').value), original_ref_no: $('rf-ref').value.trim(), reason: $('rf-reason').value.trim() }), confirm: 'Weet je zeker dat je dit bedrag wilt terugbetalen?' },
  daily: { title: 'Dagafsluiting', html: `<p class="sub">Sluit de dag af op de terminal (settlement). Doe dit pas als alle betalingen klaar zijn.</p>
    <label for="dg-reason">Reden / opmerking</label><input id="dg-reason" value="Dagafsluiting">
    <div class="row"><button class="btn" id="dg-go">Dagafsluiting starten</button></div><div id="tool-out" class="msg"></div>`,
  go: 'dg-go', body: () => ({ category: 'settle', reason: $('dg-reason').value.trim() }), confirm: 'Dagafsluiting uitvoeren op de terminal?' },
};

function renderTool(key) {
  if (key === 'images') {
    $('soon-body').innerHTML = `<p class="sub">Afbeeldingen die op het klantendisplay van de terminal staan.</p><div id="img-out" class="msg"></div><div class="row"><button class="btn ghost" id="img-load">Vernieuwen</button><button class="btn ghost" id="img-clear">Alle afbeeldingen wissen</button></div>`;
    const load = async () => { const r = await api.call('GET', '/basket/images'); $('img-out').className = `msg ${r.ok ? '' : 'bad'}`; $('img-out').textContent = r.ok ? JSON.stringify(r.data) : r.error; };
    $('img-load').addEventListener('click', load);
    $('img-clear').addEventListener('click', async () => { if (!confirm('Alle afbeeldingen van de terminal wissen?')) return; const r = await api.call('POST', '/basket/images/clear', {}); $('img-out').className = `msg ${r.ok ? 'ok' : 'bad'}`; $('img-out').textContent = r.ok ? 'Gewist.' : r.error; });
    load();
    return;
  }
  if (key === 'security') {
    const t = terminals.find((x) => x.paired) || terminals[0] || {};
    $('soon-body').innerHTML = `<table class="kv"><tr><td>Authenticatie</td><td>${t.paired ? 'Ingeschakeld (HMAC-SHA256)' : 'Niet gekoppeld'}</td></tr>
      <tr><td>Terminal</td><td>${esc(t.name || '-')}</td></tr><tr><td>Verbinding met SuriRent</td><td>${lastStatus === 'online' ? 'Verbonden (versleuteld)' : 'Niet verbonden'}</td></tr>
      <tr><td>Sleutel</td><td>Lokaal versleuteld opgeslagen op deze pc</td></tr></table>
      <p class="sub" style="margin-top:10px">Een nieuwe bridge-sleutel maak je in SuriRent bij Instellingen &gt; PIN-terminal; die maakt de oude ongeldig.</p>`;
    return;
  }
  const tool = TOOLS[key];
  $('soon-body').innerHTML = tool.html;
  $(tool.go).addEventListener('click', async () => {
    if (!confirm(tool.confirm)) return;
    $('tool-out').className = 'msg'; $('tool-out').textContent = 'Bezig...';
    const r = await api.call('POST', '/admin-tx', { ...tool.body(), currency: 'SRD' });
    $('tool-out').className = `msg ${r.ok ? 'ok' : 'bad'}`;
    $('tool-out').textContent = r.ok ? 'Opdracht gestart op de terminal. Zie Transacties voor het resultaat.' : r.error;
    if (r.ok) loadOverview();
  });
}

function qrDlg() {
  openDlg(`<h2>QR Betaling</h2><p class="sub">Toon een QR-code op de terminal.</p>
    <label for="qr-content">QR-inhoud (betaallink of tekst)</label><input id="qr-content" placeholder="https://...">
    <label for="qr-amount">Bedrag (optioneel, bijv. 25.00)</label><input id="qr-amount" inputmode="decimal">
    <div id="qr-out"></div>
    <div class="row"><button class="btn" id="qr-go">Toon op terminal</button><button class="btn ghost" data-close="1">Sluiten</button></div>`);
  $('qr-go').addEventListener('click', async () => {
    const content = $('qr-content').value.trim();
    const amount = normAmount($('qr-amount').value);
    if (!content) { $('qr-out').innerHTML = '<div class="msg bad">Vul de QR-inhoud in.</div>'; return; }
    let preview = '';
    try { preview = qrSvg(content); } catch { $('qr-out').innerHTML = '<div class="msg bad">Deze inhoud is te lang voor een QR-code.</div>'; return; }
    $('qr-go').disabled = true;
    const body = { qr_content: content, title: 'SuriRent', currency: 'SRD' };
    if (amount) body.amount = amount;
    const res = await api.call('POST', '/qr', body);
    $('qr-go').disabled = false;
    if (!res.ok) { $('qr-out').innerHTML = `<div class="failbox">Betaling mislukt: ${esc(res.error)}</div>`; return; }
    activeQr = res.data.qr_id;
    $('qr-out').innerHTML = `<div class="qrbox">${preview}</div><div class="big" id="qr-status">Wachten op betaling...</div>`;
    clearInterval(qrTimer);
    qrTimer = setInterval(async () => {
      if (!activeQr) return;
      const st = await api.call('GET', `/qr/${activeQr}`);
      const s = st.ok ? String(st.data.status || st.data.outcome || '').toUpperCase() : '';
      if (['SUCCESS', 'PAID', 'COMPLETED'].includes(s)) { clearInterval(qrTimer); activeQr = null; $('qr-status').textContent = 'Betaling ontvangen'; }
      else if (['CANCELLED', 'EXPIRED', 'FAILED'].includes(s)) { clearInterval(qrTimer); activeQr = null; $('qr-out').innerHTML = `<div class="failbox">Betaling mislukt (${esc(s)}).</div>`; }
    }, 3000);
  });
}

function basketDlg() {
  basketId = basketId || `srb-${Date.now()}`;
  openDlg(`<h2>Klantendisplay &ndash; Winkelmandje</h2><p class="sub">Een regel per artikel: naam; aantal; prijs per stuk</p>
    <textarea id="bk-items" rows="5" style="width:100%;padding:10px;border:1px solid #d1d5db;border-radius:8px" placeholder="Huur januari; 1; 250.00"></textarea>
    <div id="bk-out" class="msg"></div>
    <div class="row"><button class="btn" id="bk-go">Toon op terminal</button><button class="btn ghost" id="bk-clear">Wissen</button><button class="btn ghost" data-close="1">Sluiten</button></div>`);
  $('bk-go').addEventListener('click', async () => {
    let total = 0;
    const items = [];
    for (const line of $('bk-items').value.split('\n').map((l) => l.trim()).filter(Boolean)) {
      const [name, q, p] = line.split(';').map((x) => x.trim());
      const qty = Math.max(1, parseInt(q, 10) || 1);
      const price = Number(normAmount(p));
      if (!name || !Number.isFinite(price) || price < 0) { $('bk-out').className = 'msg bad'; $('bk-out').textContent = `Ongeldige regel: ${line}`; return; }
      total += qty * price;
      items.push({ name, quantity: qty, unit_price: price.toFixed(2), amount: (qty * price).toFixed(2) });
    }
    if (!items.length) { $('bk-out').className = 'msg bad'; $('bk-out').textContent = 'Voeg minstens een artikel toe.'; return; }
    const res = await api.call('POST', '/basket', { basket_id: basketId, title: 'SuriRent', currency: 'SRD', items, total: total.toFixed(2), footer: 'Bedankt voor uw betaling!' });
    $('bk-out').className = `msg ${res.ok ? 'ok' : 'bad'}`;
    $('bk-out').textContent = res.ok ? 'Winkelmandje staat op de terminal.' : res.error;
  });
  $('bk-clear').addEventListener('click', async () => {
    const res = await api.call('POST', '/basket/clear', { basket_id: basketId });
    $('bk-out').className = `msg ${res.ok ? 'ok' : 'bad'}`;
    $('bk-out').textContent = res.ok ? 'Winkelmandje gewist.' : res.error;
  });
}

function txDlg(id) {
  const t = txRows.find((x) => x.id === id || x.transaction_id === id);
  if (!t) return;
  if (['FAILED', 'TIMEOUT', 'CANCELLED'].includes(t.status)) {
    const f = t.provider_fields || {};
    failDlg(t.message || f.rsp_msg || `Status: ${t.status}`, f.rsp_code, null);
    return;
  }
  const f = t.provider_fields || {};
  const row = (k, v) => `<tr><td>${k}</td><td>${esc(v || '-')}</td></tr>`;
  openDlg(`<h2>Transactie Details</h2>
    <table class="kv">${row('Transactie ID', t.transaction_id)}${row('Categorie', t.category)}${row('Status', t.status)}${row('Bedrag', money(t.amount_minor, t.currency))}
    ${row('Auth', f.auth_code)}${row('Card Entry', f.card_entry_mode)}${row('Masked PAN', f.masked_pan)}${row('Trace NO', f.trace_no)}${row('Batch No', f.batch_no)}
    ${row('Voucher NO', f.voucher_no)}${row('Referentie', f.reference_no)}${row('Tijd', when(t.created_at))}${row('Facturen', (t.invoice_numbers || []).join(', '))}</table>
    <div class="row"><button class="btn ghost" data-close="1">Sluiten</button></div>`);
}

document.querySelector('.quick').addEventListener('click', (event) => {
  const btn = event.target.closest('[data-act]');
  if (!btn) return;
  ({ pair: pairDlg, pin: pinDlg, qr: qrDlg, basket: basketDlg, tx: () => show('log') })[btn.dataset.act]();
});
document.addEventListener('click', (event) => {
  if (event.target.closest('#bk-tile')) basketDlg();
  const row = event.target.closest('tr[data-tx]');
  if (row) txDlg(row.dataset.tx);
});

async function loadOverview() {
  const data = await api.getOverview();
  if (!data.ok) {
    const html = `<div class="empty">${esc(data.error)}</div>`;
    ['dash-tx', 'tx-list', 'term-list'].forEach((id) => { $(id).innerHTML = html; });
    return;
  }
  terminals = data.terminals;
  txRows = data.transactions;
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
$('dash-pin').addEventListener('click', pinDlg);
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
