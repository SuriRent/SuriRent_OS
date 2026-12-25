// Android-variant van de Electron-hoofdprocesogica (pos-bridge-main.js + pos-bridge-core.js):
// zelfde window.bridgeApi, maar HTTP en opslag gaan via de native laag (NativeBridge).
(function () {
  const VERSION = '1.0.0';
  const STATUS_TEXT = {
    stopped: 'Gestopt', connecting: 'Verbinden...', online: 'Verbonden met SuriRent',
    offline: 'Geen verbinding met SuriRent', 'invalid-key': 'Sleutel ongeldig',
  };
  const native = window.NativeBridge;
  const pending = new Map();
  let nextId = 1;
  window.__nativeHttp = (id, json) => {
    const resolve = pending.get(id);
    if (!resolve) return;
    pending.delete(id);
    try { resolve(JSON.parse(json)); } catch { resolve({ error: 'network' }); }
  };
  const http = (req) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    native.http(id, JSON.stringify(req));
  });
  const json = (res) => { try { return JSON.parse(res.body || '{}'); } catch { return {}; } };
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  let status = 'stopped';
  let generation = 0;
  const logs = [];
  let listener = null;
  const time = () => new Date().toLocaleTimeString('nl-NL');
  const push = () => { if (listener) listener({ status, text: STATUS_TEXT[status], logs }); };
  const setStatus = (next) => { status = next; push(); };
  const log = (line) => { logs.push(`${time()}  ${line}`); if (logs.length > 100) logs.shift(); push(); };

  const cfg = () => ({ server: native.getPref('server'), key: native.getPref('key') });
  const normServer = (v) => {
    let s = String(v || '').trim().replace(/\/+$/, '');
    if (s && !/^https?:\/\//i.test(s)) s = `https://${s}`;
    return s;
  };
  const normLocal = (v) => {
    let s = String(v || '').trim().replace(/\/+$/, '');
    if (s && !/^https?:\/\//i.test(s)) s = `http://${s}`;
    return s;
  };
  const auth = (key) => ({ Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' });
  const api = (server, path, key, method, body, timeout) => http({
    url: `${server}/api/pos/bridge${path}`, method, headers: auth(key),
    body: body === undefined ? '' : JSON.stringify(body), timeout,
  });

  async function runJob(job) {
    if (typeof job.path !== 'string' || !job.path.startsWith('/') || job.path.includes('://')) {
      return { job_id: job.id, error: 'Ongeldig pad.' };
    }
    let url;
    try { url = new URL(String(job.base_url).replace(/\/+$/, '') + job.path); } catch { return { job_id: job.id, error: 'Ongeldig pad.' }; }
    Object.entries(job.params || {}).forEach(([k, v]) => url.searchParams.set(k, String(v)));
    const res = await http({
      url: url.toString(), method: String(job.method || 'GET').toUpperCase(), headers: job.headers || {},
      body: job.body || '', timeout: (Number(job.timeout) || 15) * 1000, localOnly: true,
    });
    if (res.error) {
      return { job_id: job.id, error: res.error === 'network' ? 'Terminal niet bereikbaar of antwoord uitgebleven.' : res.error };
    }
    let payload;
    try { payload = JSON.parse(res.body); } catch { payload = res.body ? { raw: res.body.slice(0, 300) } : {}; }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) payload = { data: payload };
    return { job_id: job.id, http_status: res.status, payload };
  }

  async function loop(server, key, mine) {
    let backoff = 2000;
    setStatus('connecting');
    while (generation === mine) {
      const res = await api(server, '/poll', key, 'POST', { version: VERSION, name: native.deviceName() }, 40000);
      if (generation !== mine) break;
      if (res.status === 401) {
        setStatus('invalid-key');
        log('Bridge-sleutel is ongeldig. Maak een nieuwe aan in Instellingen > PIN-terminal.');
        await sleep(15000);
        continue;
      }
      if (res.error || res.status >= 400) {
        setStatus('offline');
        log(`Verbinding met webapp mislukt; opnieuw over ${backoff / 1000}s`);
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 30000);
        continue;
      }
      backoff = 2000;
      setStatus('online');
      const { job } = json(res);
      if (!job) continue;
      const result = await runJob(job);
      log(`${job.method} ${job.path} -> ${result.http_status || result.error}`);
      if (result.http_status >= 400) log(`  antwoord terminal: ${JSON.stringify(result.payload).slice(0, 300)}`);
      await api(server, '/result', key, 'POST', result, 20000);
    }
  }

  function start(server, key) {
    generation += 1;
    native.setRunning(true);
    loop(server, key, generation);
  }

  const apiPathOk = /^\/(qr|basket|sale|transactions|admin-tx)(\/[\w-]+)*(\/dismiss|\/clear|\/images)?$/;

  window.bridgeApi = {
    getConfig: async () => ({ server: cfg().server, hasKey: !!cfg().key, status, text: STATUS_TEXT[status], logs }),
    getInfo: async () => ({
      version: VERSION, hostname: native.deviceName(), autostart: false,
      server: cfg().server, status, text: STATUS_TEXT[status],
    }),
    setAutostart: async () => ({ ok: true }),
    onState: (callback) => { listener = callback; },
    saveAndStart: async (input) => {
      const current = cfg();
      const server = normServer(input.server);
      const key = String(input.key || '').trim() || current.key;
      if (!server || !key) return { ok: false, error: 'Vul het webapp-adres en de sleutel in.' };
      native.setPref('server', server);
      native.setPref('key', key);
      start(server, key);
      return { ok: true };
    },
    stop: async () => { generation += 1; native.setRunning(false); setStatus('stopped'); },
    getOverview: async () => {
      const { server, key } = cfg();
      if (!server || !key) return { ok: false, error: 'Nog niet verbonden met SuriRent.' };
      const res = await api(server, '/overview', key, 'GET', undefined, 15000);
      if (res.error) return { ok: false, error: 'Geen verbinding met SuriRent.' };
      if (res.status === 401) return { ok: false, error: 'Bridge-sleutel ongeldig.' };
      if (res.status >= 400) return { ok: false, error: `SuriRent gaf HTTP ${res.status}.` };
      return { ok: true, ...json(res) };
    },
    call: async (method, path, body) => {
      const { server, key } = cfg();
      if (!server || !key) return { ok: false, error: 'Nog niet verbonden met SuriRent.' };
      if (!apiPathOk.test(String(path)) || !['GET', 'POST'].includes(method)) return { ok: false, error: 'Niet toegestaan.' };
      const res = await api(server, path, key, method, method === 'POST' ? (body || {}) : undefined, 30000);
      if (res.error) return { ok: false, error: 'Geen verbinding met SuriRent.' };
      const data = json(res);
      if (res.status >= 400) {
        const detail = Array.isArray(data.detail) ? data.detail.map((d) => d.msg).join('; ') : data.detail;
        return { ok: false, error: detail || `SuriRent gaf HTTP ${res.status}.` };
      }
      return { ok: true, data };
    },
    testTerminal: async (address) => {
      const base = normLocal(address);
      const started = Date.now();
      const res = await http({ url: `${base}/health`, method: 'GET', timeout: 8000, localOnly: true });
      if (res.error && res.error !== 'network') return { ok: false, error: 'Dit is geen lokaal netwerkadres.' };
      if (res.error) return { ok: false, error: 'Terminal niet bereikbaar. Controleer adres, poort en netwerk.' };
      if (res.status >= 400) return { ok: false, error: `Terminal antwoordde met HTTP ${res.status}.` };
      return { ok: true, ms: Date.now() - started, health: json(res) };
    },
    pairTerminal: async (input) => {
      const { server, key } = cfg();
      if (!server || !key) return { ok: false, error: 'Verbind eerst met SuriRent (stap 1).' };
      const name = String(input.name || '').trim() || 'Pinterminal';
      const code = String(input.code || '').trim();
      if (!/^\d{6}$/.test(code)) return { ok: false, error: 'De pairingcode bestaat uit 6 cijfers.' };
      const base = normLocal(input.address);
      const clientName = (native.deviceName().replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 30) || 'SURIRENT').toUpperCase();
      const res = await http({
        url: `${base}/pair`, method: 'POST', headers: { 'Content-Type': 'application/json' }, timeout: 15000, localOnly: true,
        body: JSON.stringify({ client_name: clientName, machine_fingerprint: `${clientName}/android`, pairing_code: code }),
      });
      if (res.error === 'network') return { ok: false, error: 'Terminal niet bereikbaar. Controleer het adres en of deze telefoon op hetzelfde wifi zit.' };
      if (res.error) return { ok: false, error: 'Vul het lokale adres van de terminal in, bijvoorbeeld 192.168.1.50:8080.' };
      const paired = json(res);
      if (res.status >= 400 || !paired.client_id || !paired.secret) {
        return { ok: false, error: 'Koppelen mislukt. Code ongeldig of verlopen; open een nieuw koppelvenster op de terminal.' };
      }
      const saved = await api(server, '/terminal', key, 'POST', {
        name, base_url: base, client_id: String(paired.client_id), secret: String(paired.secret), client_name: clientName,
      }, 15000);
      if (saved.error) return { ok: false, error: 'Geen verbinding met SuriRent om de koppeling op te slaan.' };
      if (saved.status >= 400) return { ok: false, error: `Koppeling opslaan bij SuriRent mislukt (HTTP ${saved.status}).` };
      log(`Terminal "${name}" gekoppeld`);
      return { ok: true };
    },
  };

  const saved = cfg();
  if (saved.server && saved.key) start(saved.server, saved.key);
})();
