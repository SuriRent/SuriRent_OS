const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { changesIdentity, isAllowedPopup, isTrustedOrigin, persistAdminSessionCookie } = require('./navigation');
const { coversDisplay } = require('./window-layout');
const { NavigationRecovery } = require('./navigation-recovery');

function recoveryFixture() {
  let nextId = 0;
  const timers = new Map();
  const loaded = [];
  const recovery = new NavigationRecovery({
    isTrusted: isTrustedOrigin,
    reload: (url) => loaded.push(url),
    setTimer: (fn, delay) => { const id = ++nextId; timers.set(id, { fn, delay }); return id; },
    clearTimer: (id) => timers.delete(id),
  });
  const url = 'https://app.surirent.sr/login';
  const start = (target = url, method = 'GET', resourceType = 'mainFrame', webContentsId = 1) => {
    recovery.navigationStarted(target);
    recovery.requestStarted({ url: target, method, resourceType, webContentsId }, 1);
  };
  const run = () => {
    const [id, timer] = timers.entries().next().value;
    timers.delete(id);
    timer.fn();
    return timer.delay;
  };
  return { recovery, url, timers, loaded, start, run };
}

test('herstelt tijdelijke HTTP-fouten met begrensde wachttijd en stopt na succes', () => {
  const f = recoveryFixture();
  for (const [status, delay] of [[502, 2000], [503, 4000], [504, 8000], [502, 15000], [502, 30000], [502, 30000]]) {
    f.start();
    assert.equal(f.recovery.navigated(f.url, status), true);
    assert.equal(f.run(), delay);
  }
  assert.deepEqual(f.loaded, Array(6).fill(f.url));
  f.start();
  assert.equal(f.recovery.navigated(f.url, 200), false);
  f.start();
  f.recovery.navigated(f.url, 502);
  assert.equal(f.run(), 2000);
});

test('herhaalt geen formulieren, API, subframes of externe navigaties', () => {
  const cases = [
    ['https://app.surirent.sr/login', 'POST', 'mainFrame', 1],
    ['https://app.surirent.sr/api/test', 'GET', 'mainFrame', 1],
    ['https://andere.example/login', 'GET', 'mainFrame', 1],
    ['https://app.surirent.sr/login', 'GET', 'subFrame', 1],
    ['https://app.surirent.sr/login', 'GET', 'mainFrame', 2],
  ];
  for (const [url, method, resourceType, webContentsId] of cases) {
    const f = recoveryFixture();
    f.start(url, method, resourceType, webContentsId);
    assert.equal(f.recovery.navigated(url, 502), false);
    assert.equal(f.recovery.networkFailed(url, -106), false);
    assert.equal(f.timers.size, 0);
  }
});

test('annuleert herstel bij een nieuwe navigatie of sluiten en herhaalt geen andere fouten', () => {
  const f = recoveryFixture();
  f.start();
  assert.equal(f.recovery.networkFailed(f.url, -106), true);
  f.recovery.navigationStarted('https://app.surirent.sr/other');
  assert.equal(f.timers.size, 0);
  f.start();
  assert.equal(f.recovery.navigated(f.url, 404), false);
  assert.equal(f.recovery.networkFailed(f.url, -200), false);
  f.start();
  assert.equal(f.recovery.navigated(f.url, 503), true);
  f.recovery.reset();
  assert.equal(f.timers.size, 0);
});

test('herkent via navigatiebewaking alleen het hoofdframe en respecteert de HTTP-methode', () => {
  const f = recoveryFixture();
  f.recovery.navigationStarted(f.url);
  f.recovery.debuggerRequest({ type: 'Document', frameId: 'sub', request: { url: f.url, method: 'GET' } }, 'main');
  assert.equal(f.recovery.navigated(f.url, 502), false);
  f.recovery.debuggerRequest({ type: 'Document', frameId: 'main', request: { url: f.url, method: 'POST' } }, 'main');
  assert.equal(f.recovery.navigated(f.url, 502), false);
  f.recovery.debuggerRequest({ type: 'Document', frameId: 'main', request: { url: f.url, method: 'GET' } }, 'main');
  assert.equal(f.recovery.navigated(`${f.url}#deel`, 502), true);
  assert.equal(f.run(), 2000);
  assert.deepEqual(f.loaded, [`${f.url}#deel`]);
});

test('vertrouwt alleen de SuriRent-origin voor toestemmingen', () => {
  assert.equal(isTrustedOrigin('https://app.surirent.sr/admin'), true);
  assert.equal(isTrustedOrigin('https://app.surirent.sr.example.com'), false);
  assert.equal(isTrustedOrigin('http://app.surirent.sr'), false);
  assert.equal(isAllowedPopup('javascript:alert(1)'), false);
});

test('herkent aanmeld- en afmeldverzoeken voor het stoppen van privé-meldingen', () => {
  for (const route of ['/api/auth/logout', '/api/auth/login', '/api/auth/google/callback', '/api/auth/admin-to-kiosk', '/api/tenant-portal/pin-login']) {
    assert.equal(changesIdentity('POST', route), true, route);
  }
  assert.equal(changesIdentity('GET', '/api/auth/qr/status/test'), true);
  assert.equal(changesIdentity('GET', '/api/auth/me'), false);
  assert.equal(changesIdentity('POST', '/api/auth/device-qr-token/issue'), false);
});

test('bewaart de beheersessie na herstart zonder uitloggen of andere cookies te veranderen', () => {
  const headers = { 'Set-Cookie': [
    'access_token=secret; HttpOnly; Secure; Path=/; SameSite=Lax',
    'kiosk_token=other; HttpOnly; Secure; Path=/',
    'access_token=; Max-Age=0; Path=/',
    'access_token=old; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/',
    'access_token=limited; Max-Age=60; Path=/',
    'access_token=insecure; Path=/',
  ] };
  const result = persistAdminSessionCookie('https://app.surirent.sr/api/auth/login', headers);
  assert.equal(result['Set-Cookie'][0], `${headers['Set-Cookie'][0]}; Max-Age=31536000`);
  assert.deepEqual(result['Set-Cookie'].slice(1), headers['Set-Cookie'].slice(1));
  assert.deepEqual(persistAdminSessionCookie('https://other.example/api/auth/login', headers), headers);
  assert.deepEqual(persistAdminSessionCookie('https://app.surirent.sr/page', headers), headers);
});

test('herkent vensters die het volledige scherm bedekken', () => {
  const screen = { x: 0, y: 0, width: 1920, height: 1080 };
  assert.equal(coversDisplay({ x: 0, y: 0, width: 1920, height: 1080 }, screen), true);
  assert.equal(coversDisplay({ x: 0, y: 0, width: 1920, height: 1000 }, screen), false);
  assert.equal(coversDisplay({ x: -5, y: -5, width: 1930, height: 1090 }, screen), true);
});

test('taakbalkhulp weigert ongeldige invoer', () => {
  const build = spawnSync(process.execPath, [path.join(__dirname, 'scripts', 'build-taskbar-helper.js')], { encoding: 'utf8' });
  assert.equal(build.status, 0, build.stderr || build.stdout || String(build.error));
  const helper = path.join(__dirname, 'build', 'taskbar-helper.exe');
  for (const args of [[], ['0', '1'], ['123', 'invalid']]) {
    const result = spawnSync(helper, args, { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 1, result.stderr || String(result.error));
    assert.match(result.stderr, /Ongeldige/);
  }
  const invalidWindow = spawnSync(helper, ['0', 'fit'], { encoding: 'utf8', windowsHide: true });
  assert.equal(invalidWindow.status, 1);
  assert.match(invalidWindow.stderr, /Ongeldige/);
  const missingWindow = spawnSync(helper, ['123', 'fit'], { encoding: 'utf8', windowsHide: true });
  assert.equal(missingWindow.status, 1);
  assert.match(missingWindow.stderr, /Het venster bestaat niet meer/);
});
