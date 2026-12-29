const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Bridge, isLocalTarget, VERSION } = require('./pos-bridge-core');

const STATUS_TEXT = {
  stopped: 'Gestopt',
  connecting: 'Verbinden...',
  online: 'Verbonden met SuriRent',
  offline: 'Geen verbinding met SuriRent',
  'invalid-key': 'Sleutel ongeldig',
};

// POS Bridge-logica voor de Launcher (zelfde gedrag als pos-bridge-main.js).
function createBridgeService({ app, ipcMain, safeStorage, getContents, onStatus, loginArgs = ['--hidden'] }) {
  let status = 'stopped';
  const logs = [];
  const configFile = () => path.join(app.getPath('userData'), 'bridge-config.json');

  function loadConfig() {
    try {
      const raw = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
      const key = raw.keyEnc && safeStorage.isEncryptionAvailable()
        ? safeStorage.decryptString(Buffer.from(raw.keyEnc, 'base64')) : (raw.key || '');
      return { server: raw.server || '', key };
    } catch {
      return { server: '', key: '' };
    }
  }

  function saveConfig({ server, key }) {
    const data = safeStorage.isEncryptionAvailable()
      ? { server, keyEnc: safeStorage.encryptString(key).toString('base64') }
      : { server, key };
    fs.mkdirSync(path.dirname(configFile()), { recursive: true });
    fs.writeFileSync(configFile(), JSON.stringify(data));
  }

  function push() {
    const contents = getContents();
    if (contents && !contents.isDestroyed()) contents.send('state', { status, text: STATUS_TEXT[status], logs });
    if (onStatus) onStatus(status, STATUS_TEXT[status]);
  }

  const bridge = new Bridge({
    hostname: os.hostname().slice(0, 60),
    onStatus: (next) => { status = next; push(); },
    onLog: (line) => {
      logs.push(`${new Date().toLocaleTimeString('nl-NL')}  ${line}`);
      if (logs.length > 100) logs.shift();
      push();
    },
  });

  function normalizeServer(value) {
    let server = String(value || '').trim().replace(/\/+$/, '');
    if (server && !/^https?:\/\//i.test(server)) server = `https://${server}`;
    return server;
  }

  ipcMain.handle('get-config', () => ({ server: loadConfig().server, hasKey: !!loadConfig().key, status, text: STATUS_TEXT[status], logs }));
  ipcMain.handle('save-and-start', (_event, input) => {
    const current = loadConfig();
    const server = normalizeServer(input.server);
    const key = String(input.key || '').trim() || current.key;
    if (!server || !key) return { ok: false, error: 'Vul het webapp-adres en de sleutel in.' };
    saveConfig({ server, key });
    bridge.start(server, key);
    return { ok: true };
  });
  ipcMain.handle('stop', () => { bridge.stop(); });
  ipcMain.handle('get-info', () => ({
    version: VERSION, hostname: os.hostname(), autostart: app.getLoginItemSettings().openAtLogin,
    server: loadConfig().server, status, text: STATUS_TEXT[status],
  }));
  ipcMain.handle('set-autostart', (_event, enabled) => {
    app.setLoginItemSettings({ openAtLogin: !!enabled, args: loginArgs });
    return { ok: true };
  });
  ipcMain.handle('get-overview', async () => {
    const { server, key } = loadConfig();
    if (!server || !key) return { ok: false, error: 'Nog niet verbonden met SuriRent.' };
    try {
      const response = await fetch(`${server}/api/pos/bridge/overview`, {
        headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15000),
      });
      if (response.status === 401) return { ok: false, error: 'Bridge-sleutel ongeldig.' };
      if (!response.ok) return { ok: false, error: `SuriRent gaf HTTP ${response.status}.` };
      return { ok: true, ...(await response.json()) };
    } catch {
      return { ok: false, error: 'Geen verbinding met SuriRent.' };
    }
  });
  ipcMain.handle('bridge-call', async (_event, { method, path: apiPath, body }) => {
    const { server, key } = loadConfig();
    if (!server || !key) return { ok: false, error: 'Nog niet verbonden met SuriRent.' };
    if (!/^\/(qr|basket|sale|transactions|admin-tx)(\/[\w-]+)*(\/dismiss|\/clear|\/images)?$/.test(String(apiPath)) || !['GET', 'POST'].includes(method)) {
      return { ok: false, error: 'Niet toegestaan.' };
    }
    try {
      const response = await fetch(`${server}/api/pos/bridge${apiPath}`, {
        method, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: method === 'POST' ? JSON.stringify(body || {}) : undefined, signal: AbortSignal.timeout(30000),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const detail = Array.isArray(data.detail) ? data.detail.map((d) => d.msg).join('; ') : data.detail;
        return { ok: false, error: detail || `SuriRent gaf HTTP ${response.status}.` };
      }
      return { ok: true, data };
    } catch {
      return { ok: false, error: 'Geen verbinding met SuriRent.' };
    }
  });
  ipcMain.handle('test-terminal', async (_event, address) => {
    let baseUrl = String(address || '').trim().replace(/\/+$/, '');
    if (baseUrl && !/^https?:\/\//i.test(baseUrl)) baseUrl = `http://${baseUrl}`;
    if (!(await isLocalTarget(baseUrl))) return { ok: false, error: 'Dit is geen lokaal netwerkadres.' };
    const started = Date.now();
    try {
      const response = await fetch(`${baseUrl}/health`, { redirect: 'manual', signal: AbortSignal.timeout(8000) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) return { ok: false, error: `Terminal antwoordde met HTTP ${response.status}.` };
      return { ok: true, ms: Date.now() - started, health: data };
    } catch {
      return { ok: false, error: 'Terminal niet bereikbaar. Controleer adres, poort en netwerk.' };
    }
  });
  ipcMain.handle('pair-terminal', async (_event, input) => {
    const { server, key } = loadConfig();
    if (!server || !key) return { ok: false, error: 'Verbind eerst met SuriRent (stap 1).' };
    const name = String(input.name || '').trim() || 'Pinterminal';
    const code = String(input.code || '').trim();
    if (!/^\d{6}$/.test(code)) return { ok: false, error: 'De pairingcode bestaat uit 6 cijfers.' };
    let baseUrl = String(input.address || '').trim().replace(/\/+$/, '');
    if (baseUrl && !/^https?:\/\//i.test(baseUrl)) baseUrl = `http://${baseUrl}`;
    if (!(await isLocalTarget(baseUrl))) return { ok: false, error: 'Vul het lokale adres van de terminal in, bijvoorbeeld 192.168.1.50:8080.' };
    const clientName = (os.hostname().replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 30) || 'SURIRENT').toUpperCase();
    let paired;
    try {
      const response = await fetch(`${baseUrl}/pair`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'manual',
        body: JSON.stringify({ client_name: clientName, machine_fingerprint: `${clientName}/${os.hostname()}`, pairing_code: code }),
        signal: AbortSignal.timeout(15000),
      });
      paired = await response.json().catch(() => ({}));
      if (!response.ok || !paired.client_id || !paired.secret) {
        return { ok: false, error: 'Koppelen mislukt. Code ongeldig of verlopen; open een nieuw koppelvenster op de terminal.' };
      }
    } catch {
      return { ok: false, error: 'Terminal niet bereikbaar. Controleer het adres en of deze pc op hetzelfde netwerk zit.' };
    }
    try {
      const response = await fetch(`${server}/api/pos/bridge/terminal`, {
        method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, base_url: baseUrl, client_id: String(paired.client_id), secret: String(paired.secret), client_name: clientName }),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) return { ok: false, error: `Koppeling opslaan bij SuriRent mislukt (HTTP ${response.status}).` };
    } catch {
      return { ok: false, error: 'Geen verbinding met SuriRent om de koppeling op te slaan.' };
    }
    logs.push(`${new Date().toLocaleTimeString('nl-NL')}  Terminal "${name}" gekoppeld`);
    push();
    return { ok: true };
  });

  return {
    push,
    start() {
      const saved = loadConfig();
      if (saved.server && saved.key) bridge.start(saved.server, saved.key);
    },
    stop: () => bridge.stop(),
  };
}

module.exports = { createBridgeService };
