const { app, BrowserWindow, Menu, Tray, WebContentsView, ipcMain, nativeImage, net, safeStorage, screen, shell } = require('electron');
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { BASE_URL, ORIGIN, APPS, parseUpdateYml, matchInstalled, appStatus } = require('./launcher-core');
const { buildWindowsWifiProfile, parseWindowsNetworkStatus, parseWindowsWifiInterfaces, parseWindowsWifiNetworks } = require('./launcher-network');
const { startAutoUpdate } = require('./auto-update');
const { installDesktopFeatures } = require('./launcher-features');
const { createBridgeService } = require('./pos-bridge-service');

const DEFAULT_PIN = '0000';
let mainWindow = null;
let busy = false;
let latestVersions = {};
let online = false;

if (process.platform === 'win32') app.setAppUserModelId('sr.surirent.launcher');
const IS_OS = process.platform === 'linux';
const LAUNCHER_ICON = path.join(__dirname, 'assets', IS_OS ? 'surirent-logo.png' : 'surirent.ico');
// Op Linux worden de .ico-bestanden als png meegeleverd (os-*.png, zelfde afbeelding)
const iconFile = (item) => (IS_OS ? 'os-' + item.icon.replace(/\.ico$/, '.png') : item.icon);
if (!app.requestSingleInstanceLock()) {
  app.quit();
}

const configFile = () => path.join(app.getPath('userData'), 'launcher-config.json');
const hashPin = (pin) => crypto.createHash('sha256').update(String(pin)).digest('hex');

function readConfig() {
  try {
    return { autoStart: '', secondScreen: 'klantenscherm', startWithWindows: false, pinHash: hashPin(DEFAULT_PIN), ...JSON.parse(fs.readFileSync(configFile(), 'utf8')) };
  } catch (_error) {
    return { autoStart: '', secondScreen: 'klantenscherm', startWithWindows: false, pinHash: hashPin(DEFAULT_PIN) };
  }
}

function writeConfig(config) {
  fs.mkdirSync(path.dirname(configFile()), { recursive: true });
  fs.writeFileSync(configFile(), JSON.stringify(config, null, 2));
}

const pinOk = (pin) => hashPin(pin) === readConfig().pinHash;

const INSTALLED_TTL = 30000;
let installedCache = { at: 0, value: {} };

async function readInstalled(force) {
  if (!force && Date.now() - installedCache.at < INSTALLED_TTL) return installedCache.value;
  const value = await scanInstalled();
  installedCache = { at: Date.now(), value };
  return value;
}

function scanInstalled() {
  if (process.platform !== 'win32') return Promise.resolve({});
  const script = "Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -and $_.DisplayIcon } | Select-Object DisplayName,DisplayVersion,DisplayIcon | ConvertTo-Json -Compress";
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 20000 }, (error, stdout) => {
      if (error || !stdout.trim()) return resolve({});
      try { resolve(matchInstalled(JSON.parse(stdout))); } catch (_e) { resolve({}); }
    });
  });
}

async function fetchText(url) {
  const response = await net.fetch(url, { cache: 'no-store' });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response.text();
}

async function refreshLatest() {
  const results = await Promise.all(APPS.map(async (item) => {
    try { return [item.id, parseUpdateYml(await fetchText(`${BASE_URL}/${item.channel}.yml?t=${Date.now()}`))]; } catch (_e) { return [item.id, null]; }
  }));
  latestVersions = Object.fromEntries(results.filter(([, value]) => value && value.version));
  online = results.some(([, value]) => value);
  if (!online) {
    try { online = net.isOnline(); } catch (_e) { online = false; }
  }
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('launcher:changed');
}

async function buildState() {
  const installed = await readInstalled();
  return {
    online,
    network: await getNetworkStatus(),
    version: app.getVersion(),
    busy,
    config: { autoStart: readConfig().autoStart },
    apps: APPS.map((item) => {
      const latest = latestVersions[item.id];
      if (item.embed) {
        return { id: item.id, name: item.name, location: item.location || 'home', embed: true, iconUrl: 'file:///' + path.join(__dirname, 'assets', iconFile(item)).replace(/\\/g, '/'), installedVersion: '', latestVersion: '', status: 'ready' };
      }
      return {
        id: item.id,
        name: item.name,
        location: item.location || 'home',
        iconUrl: 'file:///' + path.join(__dirname, 'assets', iconFile(item)).replace(/\\/g, '/'),
        installedVersion: installed[item.id] ? installed[item.id].version : '',
        latestVersion: latest ? latest.version : '',
        status: appStatus(installed[item.id], latest && latest.version),
      };
    }),
  };
}

function sendProgress(id, text, percent) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('launcher:progress', { id, text, percent });
}

async function download(url, target, id) {
  const response = await net.fetch(url, { cache: 'no-store' });
  if (!response.ok || !response.body) throw new Error('Download mislukt (HTTP ' + response.status + ')');
  const total = Number(response.headers.get('content-length')) || 0;
  const out = fs.createWriteStream(target);
  let received = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.length;
      if (!out.write(Buffer.from(value))) await new Promise((resolve) => out.once('drain', resolve));
      if (total) sendProgress(id, 'Downloaden...', Math.round((received / total) * 100));
    }
  } finally {
    await new Promise((resolve) => out.end(resolve));
  }
}

function runInstaller(file) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, ['/S'], { windowsHide: true });
    child.once('error', reject);
    child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error('Installatie mislukt (code ' + code + ')'))));
  });
}

async function install(item) {
  const latest = latestVersions[item.id];
  if (!latest || !latest.path) throw new Error('Geen verbinding met de downloadserver.');
  const target = path.join(os.tmpdir(), latest.path);
  sendProgress(item.id, 'Downloaden...', 0);
  await download(`${BASE_URL}/${encodeURIComponent(latest.path)}`, target, item.id);
  sendProgress(item.id, 'Installeren...', 100);
  try { await runInstaller(target); } finally { fs.rm(target, { force: true }, () => {}); }
  installedCache.at = 0;
}

const PERMISSIONS = ['media', 'notifications', 'clipboard-sanitized-write', 'fullscreen'];
const BAR_HEIGHT = 56;
const embedded = new Map();
let activeId = '';
let features = null;
let posBridge = null;
let tray = null;
let quitting = false;
let displayWindow = null;
let displayItemId = '';

function showLauncher() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// Tweede beeldscherm: schermvullend venster op het eerste scherm dat niet het hoofdscherm is.
function findSecondDisplay() {
  const primary = screen.getPrimaryDisplay();
  return screen.getAllDisplays().find((d) => d.id !== primary.id);
}

function openOnSecondScreen(item) {
  const second = findSecondDisplay();
  if (!second) return false;
  if (displayWindow && !displayWindow.isDestroyed()) {
    if (displayItemId === item.id) {
      displayWindow.focus();
      return true;
    }
    displayWindow.destroy();
  }
  displayItemId = item.id;
  const win = new BrowserWindow({
    ...second.bounds, fullscreen: true, autoHideMenuBar: true, backgroundColor: '#ff7a1a',
    icon: path.join(__dirname, 'assets', iconFile(item)),
    webPreferences: { partition: 'persist:launcher-' + item.id + '-display', contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, backgroundThrottling: false },
  });
  displayWindow = win;
  const contents = win.webContents;
  contents.session.setPermissionCheckHandler(() => false);
  contents.session.setPermissionRequestHandler((_c, _p, callback) => callback(false));
  const guard = (event, url) => { if (!isTrusted(url)) event.preventDefault(); };
  contents.on('will-navigate', guard);
  contents.on('will-redirect', guard);
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('did-fail-load', (_e, code, _d, _u, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    setTimeout(() => { if (!contents.isDestroyed()) contents.loadURL(item.url).catch(() => {}); }, 5000);
  });
  contents.on('render-process-gone', () => { if (!contents.isDestroyed()) contents.reload(); });
  win.on('closed', () => { if (displayWindow === win) { displayWindow = null; displayItemId = ''; } });
  contents.loadURL(item.url).catch(() => {});
  return true;
}

// Opent (of sluit) de ingestelde inhoud voor het tweede scherm.
function applySecondScreen() {
  const item = APPS.find((entry) => entry.id === readConfig().secondScreen && entry.url);
  if (!item) {
    if (displayWindow && !displayWindow.isDestroyed()) displayWindow.destroy();
    return;
  }
  openOnSecondScreen(item);
}

function isTrusted(url) {
  try { return new URL(url).origin === ORIGIN; } catch (_e) { return false; }
}

function layoutActive() {
  const view = embedded.get(activeId);
  if (!view || !mainWindow || mainWindow.isDestroyed()) return;
  const [width, height] = mainWindow.getContentSize();
  view.setBounds({ x: 0, y: BAR_HEIGHT, width, height: Math.max(0, height - BAR_HEIGHT) });
}

function createEmbedded(item) {
  const view = new WebContentsView({
    webPreferences: {
      partition: 'persist:launcher-' + item.id, contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, backgroundThrottling: false,
      ...(item.id === 'desktop' ? { preload: path.join(__dirname, 'preload.js') } : {}),
      ...(item.id === 'posbridge' ? { preload: path.join(__dirname, 'pos-bridge-preload.js') } : {}),
    },
  });
  const contents = view.webContents;
  if (item.id === 'desktop') {
    features = installDesktopFeatures({
      contents,
      getWindow: () => mainWindow,
      showWindow: showLauncher,
      openUrl: (url) => { openEmbedded(APPS.find((a) => a.id === 'desktop')); if (isTrusted(url)) contents.loadURL(url).catch(() => {}); },
    });
  }
  contents.session.setPermissionCheckHandler((_c, permission, origin) => isTrusted(origin) && PERMISSIONS.includes(permission));
  contents.session.setPermissionRequestHandler((_c, permission, callback, details) =>
    callback(isTrusted(details.requestingUrl || '') && PERMISSIONS.includes(permission)));
  const guard = (event, url) => {
    if (isTrusted(url) || url === 'about:blank') return;
    event.preventDefault();
    if (/^https:\/\//.test(url)) shell.openExternal(url);
  };
  contents.on('will-navigate', guard);
  contents.on('will-redirect', guard);
  contents.setWindowOpenHandler(({ url }) => {
    if (isTrusted(url)) contents.loadURL(url).catch(() => {});
    else if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  let retry;
  contents.on('did-fail-load', (_e, code, _description, _url, isMainFrame) => {
    if (!isMainFrame || code === -3 || item.local) return;
    clearTimeout(retry);
    retry = setTimeout(() => { if (!contents.isDestroyed()) contents.loadURL(item.url).catch(() => {}); }, 5000);
  });
  contents.on('render-process-gone', () => { if (!contents.isDestroyed()) contents.reload(); });
  if (item.local) contents.loadFile(path.join(__dirname, item.local)).catch(() => {});
  else contents.loadURL(item.url).catch(() => {});
  return view;
}

function ensureEmbedded(item) {
  let view = embedded.get(item.id);
  if (!view) {
    view = createEmbedded(item);
    view.setVisible(false);
    embedded.set(item.id, view);
  }
  return view;
}

function attachOnly(activeView) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  for (const view of embedded.values()) {
    try {
      if (view === activeView) mainWindow.contentView.addChildView(view);
      else mainWindow.contentView.removeChildView(view);
    } catch (_e) { /* niet gekoppeld */ }
    view.setVisible(view === activeView);
  }
}

function openEmbedded(item) {
  if (item.id === 'klantenscherm' && openOnSecondScreen(item)) return;
  const view = ensureEmbedded(item);
  attachOnly(view);
  activeId = item.id;
  layoutActive();
  view.webContents.focus();
  mainWindow.webContents.send('launcher:mode', { id: item.id, name: item.name });
}

function goHome() {
  attachOnly(null);
  activeId = '';
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('launcher:mode', null);
    mainWindow.webContents.focus();
  }
}

async function launch(item) {
  const installed = (await readInstalled())[item.id];
  if (!installed) throw new Error('Niet geinstalleerd.');
  const exe = installed.exePath;
  if (!fs.existsSync(exe)) throw new Error('Programma niet gevonden: ' + exe);
  spawn(exe, [], { detached: true, stdio: 'ignore', cwd: path.dirname(exe) }).unref();
}

async function withBusy(task) {
  if (busy) return { ok: false, error: 'Er is al een taak bezig.' };
  busy = true;
  try {
    await task();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error.message };
  } finally {
    busy = false;
    sendProgress('', '', 0);
  }
}

ipcMain.handle('launcher:state', async () => buildState());

ipcMain.handle('launcher:home', () => { goHome(); return { ok: true }; });

ipcMain.handle('launcher:reload', () => {
  const view = embedded.get(activeId);
  if (view) view.webContents.reloadIgnoringCache();
  return { ok: true };
});

ipcMain.handle('launcher:open', (_event, id) => withBusy(async () => {
  const item = APPS.find((entry) => entry.id === id);
  if (!item) throw new Error('Onbekende app.');
  if (item.embed) {
    openEmbedded(item);
    return;
  }
  const installed = (await readInstalled())[id];
  if (!installed) await install(item);
  await launch(item);
}));

ipcMain.handle('launcher:update-all', () => withBusy(async () => {
  await refreshLatest();
  const installed = await readInstalled(true);
  for (const item of APPS) {
    if (!item.embed && appStatus(installed[item.id], latestVersions[item.id] && latestVersions[item.id].version) === 'update') await install(item);
  }
}));

ipcMain.handle('launcher:get-settings', (_event, pin) => {
  if (!pinOk(pin)) return { ok: false, error: 'Onjuiste pincode.' };
  const config = readConfig();
  return { ok: true, settings: { autoStart: config.autoStart, startWithWindows: config.startWithWindows, secondScreen: config.secondScreen, hasSecondScreen: Boolean(findSecondDisplay()) } };
});

ipcMain.handle('launcher:save-settings', (_event, { pin, settings }) => {
  if (!pinOk(pin)) return { ok: false, error: 'Onjuiste pincode.' };
  const config = readConfig();
  config.autoStart = APPS.some((item) => item.id === settings.autoStart) ? settings.autoStart : '';
  config.secondScreen = APPS.some((item) => item.id === settings.secondScreen && item.url) ? settings.secondScreen : '';
  config.startWithWindows = Boolean(settings.startWithWindows);
  if (settings.newPin) {
    if (!/^\d{4,8}$/.test(settings.newPin)) return { ok: false, error: 'De pincode moet 4 tot 8 cijfers zijn.' };
    config.pinHash = hashPin(settings.newPin);
  }
  writeConfig(config);
  app.setLoginItemSettings({ openAtLogin: config.startWithWindows });
  applySecondScreen();
  return { ok: true };
});

function nmcli(args) {
  return new Promise((resolve) => {
    execFile('sudo', ['-n', '/usr/bin/nmcli', ...args], { timeout: 45000 }, (err, stdout, stderr) => resolve({ err, out: String(stdout || ''), error: String(stderr || '') }));
  });
}

function runCommand(file, args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout }, (err, stdout, stderr) => resolve({
      err,
      out: String(stdout || ''),
      error: String(stderr || ''),
    }));
  });
}

async function getWindowsNetworkStatus() {
  const script = "$ErrorActionPreference='Stop'; $adapters = @(Get-NetAdapter -Physical -ErrorAction Stop | ForEach-Object { $kind = if ($_.MediaType -eq '802.3' -or $_.Name -match 'Ethernet|LAN' -or $_.InterfaceDescription -match 'Ethernet|LAN') { 'ethernet' } elseif ($_.NdisPhysicalMedium -in @(1,9) -or $_.Name -match 'Wi-?Fi|WLAN|Wireless' -or $_.InterfaceDescription -match 'Wi-?Fi|WLAN|Wireless|802\\.11') { 'wifi' } else { 'other' }; [pscustomobject]@{ name=$_.Name; kind=$kind; status=[string]$_.Status; linkSpeed=[string]$_.LinkSpeed } }); [pscustomobject]@{ adapters=$adapters } | ConvertTo-Json -Compress -Depth 3";
  const result = await runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], 10000);
  if (result.err || !result.out.trim()) return { ok: false, canManageWifi: true, summary: 'Netwerkstatus niet beschikbaar', error: 'Netwerkstatus kon niet worden gelezen.' };

  try {
    const data = JSON.parse(result.out);
    if ((Array.isArray(data.adapters) ? data.adapters : [data.adapters]).some((adapter) => adapter && adapter.kind === 'wifi')) {
      data.wifiInterfaces = await getWindowsWifiInterfaces();
    }
    return parseWindowsNetworkStatus(data);
  } catch (_error) {
    return { ok: false, canManageWifi: true, summary: 'Netwerkstatus niet beschikbaar', error: 'Netwerkstatus kon niet worden gelezen.' };
  }
}

async function getWindowsWifiInterfaces() {
  const result = await runCommand('netsh.exe', ['wlan', 'show', 'interfaces'], 10000);
  return result.err ? [] : parseWindowsWifiInterfaces(result.out);
}

function windowsCommandError(result, fallback) {
  const detail = `${result.error}\n${result.out}`.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0];
  return detail ? `${fallback} ${detail.slice(0, 220)}` : fallback;
}

async function getNetworkStatus() {
  if (process.platform === 'win32') return getWindowsNetworkStatus();
  if (!IS_OS) return { ok: false, canManageWifi: false, summary: 'Netwerkstatus niet beschikbaar', error: 'Netwerkbeheer is niet beschikbaar op dit systeem.' };

  const result = await nmcli(['-t', '-f', 'DEVICE,TYPE,STATE,CONNECTION', 'device', 'status']);
  if (result.err) return { ok: false, canManageWifi: true, summary: 'Netwerkstatus niet beschikbaar', error: 'Netwerkstatus kon niet worden gelezen.' };
  const rows = result.out.split('\n').map((line) => line.split(/(?<!\\):/).map((part) => part.replace(/\\:/g, ':')));
  const connected = rows.filter(([, , status]) => /^connected/i.test(status || ''));
  const ethernet = connected.find(([, type]) => type === 'ethernet');
  const wifi = connected.find(([, type]) => type === 'wifi');
  const summary = ethernet ? `Kabel · ${ethernet[3] || ethernet[0]}` : wifi ? `Wi-Fi · ${wifi[3] || wifi[0]}` : 'Geen verbinding';
  return {
    ok: true,
    canManageWifi: true,
    connected: Boolean(ethernet || wifi),
    summary,
    wifi: { available: true, connected: Boolean(wifi), ssid: wifi ? wifi[3] : '' },
    ethernet: { connected: Boolean(ethernet), name: ethernet ? (ethernet[3] || ethernet[0]) : '', speed: '' },
  };
}

async function listWindowsWifi() {
  const status = await getWindowsNetworkStatus();
  if (status.ok && !status.wifi.available) return { ok: false, error: 'Geen wifi-adapter gevonden.' };
  if (!status.ok) return { ok: false, error: status.error };
  const result = await runCommand('netsh.exe', ['wlan', 'show', 'networks', 'mode=bssid'], 20000);
  if (result.err) return { ok: false, error: windowsCommandError(result, 'Wifi-netwerken zoeken is mislukt:') };
  return { ok: true, networks: parseWindowsWifiNetworks(result.out, status.wifi.ssid) };
}

async function connectWindowsWifi(ssid, password, auth) {
  const profile = buildWindowsWifiProfile(ssid, password, auth);
  const networkStatus = await getWindowsNetworkStatus();
  if (!networkStatus.ok) return { ok: false, error: networkStatus.error };
  if (!networkStatus.wifi.available) return { ok: false, error: 'Geen wifi-adapter gevonden.' };
  const folder = fs.mkdtempSync(path.join(app.getPath('temp'), 'surirent-wifi-'));
  const profilePath = path.join(folder, 'network.xml');
  try {
    fs.writeFileSync(profilePath, profile, { encoding: 'utf8', mode: 0o600 });
    const added = await runCommand('netsh.exe', ['wlan', 'add', 'profile', `filename=${profilePath}`, 'user=current']);
    if (added.err) return { ok: false, error: windowsCommandError(added, 'Wifi-profiel toevoegen is mislukt:') };
    const connected = await runCommand('netsh.exe', ['wlan', 'connect', `name=${ssid}`, `ssid=${ssid}`, `interface=${networkStatus.wifi.name}`], 20000);
    if (connected.err) return { ok: false, error: windowsCommandError(connected, 'Verbinden met wifi is mislukt:') };
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const interfaces = await getWindowsWifiInterfaces();
      if (interfaces.some((item) => item.name === networkStatus.wifi.name && item.connected && item.ssid === ssid)) return { ok: true };
    }
    return { ok: false, error: 'Verbinding is niet bevestigd. Controleer het wachtwoord en het wifi-signaal.' };
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

ipcMain.handle('wifi:list', async () => {
  if (process.platform === 'win32') return listWindowsWifi();
  if (!IS_OS) return { ok: false, error: 'Wifi-beheer is niet beschikbaar op dit systeem.' };
  const radio = await nmcli(['radio', 'wifi', 'on']);
  if (radio.err) return { ok: false, error: radio.error || 'Wifi inschakelen mislukt.' };
  const scan = await nmcli(['--wait', '20', 'device', 'wifi', 'rescan']);
  if (scan.err) return { ok: false, error: scan.error || 'Wifi-scan mislukt.' };
  const result = await nmcli(['--wait', '10', '-t', '-f', 'IN-USE,SSID,SIGNAL,SECURITY', 'device', 'wifi', 'list']);
  if (result.err) return { ok: false, error: result.error || 'Geen wifi-adapter gevonden.' };
  const seen = new Map();
  for (const line of result.out.split('\n')) {
    const parts = line.split(/(?<!\\):/).map((part) => part.replace(/\\:/g, ':'));
    const [inUse, ssid, signal, security] = parts;
    if (!ssid) continue;
    const entry = { ssid, signal: Number(signal) || 0, auth: security || '', secure: !!(security && security.trim()), connected: inUse === '*' };
    const old = seen.get(ssid);
    if (!old || entry.signal > old.signal || entry.connected) seen.set(ssid, entry);
  }
  return { ok: true, networks: [...seen.values()].sort((a, b) => Number(b.connected) - Number(a.connected) || b.signal - a.signal) };
});

ipcMain.handle('wifi:connect', async (_event, { ssid, password, auth } = {}) => {
  if (typeof ssid !== 'string' || !ssid) return { ok: false, error: 'Ongeldig netwerk.' };
  try {
    if (process.platform === 'win32') {
      const result = await connectWindowsWifi(ssid, String(password || ''), String(auth || ''));
      if (!result.ok) return result;
    } else if (IS_OS) {
      const args = ['device', 'wifi', 'connect', ssid];
      if (password) args.push('password', String(password));
      const result = await nmcli(args);
      if (result.err) return { ok: false, error: /secrets|password/i.test(result.error) ? 'Onjuist wachtwoord.' : 'Verbinden mislukt.' };
    } else {
      return { ok: false, error: 'Wifi-beheer is niet beschikbaar op dit systeem.' };
    }
    await refreshLatest();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('launcher:quit', (_event, pin) => {
  if (!pinOk(pin)) return { ok: false, error: 'Onjuiste pincode.' };
  if (process.platform === 'linux') {
    // SuriRent OS: Afsluiten zet de computer uit
    execFile('sudo', ['-n', '/usr/bin/systemctl', 'poweroff'], (err) => { if (err) app.exit(0); });
    return { ok: true };
  }
  app.exit(0);
  return { ok: true };
});

function createWindow() {
  const hidden = process.argv.includes('--hidden');
  mainWindow = new BrowserWindow({
    fullscreen: true,
    show: !IS_OS && !hidden,
    backgroundColor: '#f2f5f9',
    autoHideMenuBar: true,
    icon: LAUNCHER_ICON,
    webPreferences: { preload: path.join(__dirname, 'launcher-preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  mainWindow.removeMenu();
  mainWindow.loadFile(path.join(__dirname, 'launcher.html'));
  mainWindow.once('ready-to-show', () => {
    if (!hidden) mainWindow.show();
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.on('resize', layoutActive);
  // Sluiten verbergt het venster; de bridge draait door in het systeemvak.
  mainWindow.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    if (!IS_OS) mainWindow.hide();
  });
  mainWindow.on('closed', () => { mainWindow = null; embedded.clear(); activeId = ''; });
}

app.on('second-instance', showLauncher);

app.whenReady().then(async () => {
  posBridge = createBridgeService({
    app, ipcMain, safeStorage,
    getContents: () => (embedded.get('posbridge') ? embedded.get('posbridge').webContents : null),
    loginArgs: ['--hidden'],
  });
  posBridge.start();
  createWindow();
  ensureEmbedded(APPS.find((item) => item.id === 'desktop'));
  applySecondScreen();
  screen.on('display-added', () => setTimeout(applySecondScreen, 1500));
  if (!IS_OS) {
    tray = new Tray(nativeImage.createFromPath(LAUNCHER_ICON));
    tray.setToolTip('SuriRent Launcher');
    tray.setContextMenu(Menu.buildFromTemplate([{ label: 'Launcher openen', click: showLauncher }]));
    tray.on('click', showLauncher);
  }
  const autoStart = APPS.find((item) => item.id === readConfig().autoStart);
  if (autoStart && autoStart.embed) {
    mainWindow.webContents.once('did-finish-load', () => { if (mainWindow) openEmbedded(autoStart); });
  }
  if (!IS_OS) startAutoUpdate();
  await refreshLatest();
  setInterval(() => { if (!busy) refreshLatest(); }, 10 * 60 * 1000).unref();
  if (IS_OS) setInterval(() => { if (!busy && !online) refreshLatest(); }, 10 * 1000).unref();
  if (autoStart && !autoStart.embed) {
    const installed = (await readInstalled())[autoStart.id];
    if (installed) launch(autoStart).catch(() => {});
  }
});

app.on('before-quit', () => { quitting = true; if (features) features.close(); if (posBridge) posBridge.stop(); });
app.on('window-all-closed', () => app.quit());
