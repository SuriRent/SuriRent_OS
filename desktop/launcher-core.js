const BASE_URL = 'https://github.com/SuriRent/App/releases/download/live';

const ORIGIN = 'https://app.surirent.sr';

const APPS = [
  { id: 'desktop', embed: true, url: ORIGIN + '/login?source=pwa', name: 'Boekhouding', productName: 'SuriRent', exe: 'SuriRent.exe', channel: 'desktop', icon: 'surirent.ico' },
  { id: 'kasgeld', embed: true, url: ORIGIN + '/launcher/kasgeld', name: 'Kasgeld', icon: 'surirent.ico', sessionPartition: 'persist:launcher-desktop', secondScreen: false },
  { id: 'huurder', embed: true, url: ORIGIN + '/kiosk/huurder', name: 'Huurder', productName: 'SuriRent Huurder', exe: 'SuriRentHuurder.exe', channel: 'huurder', icon: 'tenant.ico' },
  { id: 'klantenscherm', embed: true, url: ORIGIN + '/klantenscherm', name: 'Klantenscherm', productName: 'SuriRent Klantenscherm', exe: 'SuriRentKlantenscherm.exe', channel: 'klantenscherm', icon: 'customer-display.ico' },
  { id: 'posbridge', embed: true, local: 'pos-bridge.html', name: 'POS Bridge', productName: 'SuriRent POS Bridge', exe: 'SuriRentPosBridge.exe', channel: 'posbridge', icon: 'pos-bridge.ico' },
];

function sessionPartition(item) {
  return item.sessionPartition || `persist:launcher-${item.id}`;
}

// Leest de velden "version" en "path" uit een latest.yml van electron-builder.
function parseUpdateYml(text) {
  const read = (key) => {
    const match = new RegExp('^' + key + ':\\s*(.+)$', 'm').exec(String(text || ''));
    return match ? match[1].trim().replace(/^['"]|['"]$/g, '') : '';
  };
  return { version: read('version'), path: read('path') };
}

function compareVersions(a, b) {
  const parts = (value) => String(value || '').split(/[.+-]/).slice(0, 3).map((part) => parseInt(part, 10) || 0);
  const left = parts(a);
  const right = parts(b);
  for (let i = 0; i < 3; i += 1) {
    if ((left[i] || 0) !== (right[i] || 0)) return (left[i] || 0) > (right[i] || 0) ? 1 : -1;
  }
  return 0;
}

// Zet de uitvoer van de Windows-register (uninstall-sleutels) om naar de status per app.
// De naam bevat bij electron-builder het versienummer ("SuriRent 1.2.3") en het pad staat in DisplayIcon.
function matchInstalled(entries, apps = APPS) {
  const list = Array.isArray(entries) ? entries : entries ? [entries] : [];
  const result = {};
  for (const app of apps) {
    const entry = list.find((item) => item && item.DisplayIcon && new RegExp('^' + app.productName + '( \\d[\\w.+-]*)?$', 'i').test(String(item.DisplayName || '')));
    if (!entry) continue;
    const exePath = String(entry.DisplayIcon).replace(/,\s*-?\d+\s*$/, '').replace(/^"|"$/g, '');
    result[app.id] = { version: entry.DisplayVersion || '', exePath };
  }
  return result;
}
function appStatus(installed, latest) {
  if (!installed) return 'missing';
  if (latest && compareVersions(latest, installed.version) > 0) return 'update';
  return 'ready';
}

module.exports = { BASE_URL, ORIGIN, APPS, sessionPartition, parseUpdateYml, compareVersions, matchInstalled, appStatus };
