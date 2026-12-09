const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { changesIdentity, isAllowedPopup, isTrustedOrigin } = require('./navigation');
const { coversDisplay } = require('./window-layout');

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
});
