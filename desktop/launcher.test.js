const test = require('node:test');
const assert = require('node:assert/strict');
const { ORIGIN, APPS, sessionPartition, parseUpdateYml, compareVersions, matchInstalled, appStatus } = require('./launcher-core');

test('Kasgeld opens as a Launcher app with the Boekhouding session and no second-screen exposure', () => {
  const bookkeeping = APPS.find((item) => item.id === 'desktop');
  const kasgeld = APPS.find((item) => item.id === 'kasgeld');
  assert.ok(kasgeld);
  assert.equal(kasgeld.url, `${ORIGIN}/launcher/kasgeld`);
  assert.equal(sessionPartition(kasgeld), sessionPartition(bookkeeping));
  assert.equal(kasgeld.secondScreen, false);
});

test('parseUpdateYml leest versie en bestandsnaam', () => {
  const yml = "version: 1.2.3\nfiles:\n  - url: a.exe\npath: SuriRent-Setup-1.2.3-x64.exe\nsha512: x\n";
  assert.deepEqual(parseUpdateYml(yml), { version: '1.2.3', path: 'SuriRent-Setup-1.2.3-x64.exe' });
});

test('compareVersions vergelijkt numeriek', () => {
  assert.equal(compareVersions('1.10.0', '1.2.0'), 1);
  assert.equal(compareVersions('1.2.0', '1.2.0'), 0);
  assert.equal(compareVersions('1.2.0', '1.2.1'), -1);
});

test('matchInstalled koppelt registervermeldingen aan apps', () => {
  const found = matchInstalled([
    { DisplayName: 'SuriRent 1.2.3', DisplayVersion: '1.2.3', DisplayIcon: 'C:\\Apps\\SuriRent\\SuriRent.exe,0' },
    { DisplayName: 'SuriRent Launcher 1.0.0', DisplayVersion: '1.0.0', DisplayIcon: 'C:\\Apps\\L\\SuriRentLauncher.exe,0' },
  ]);
  assert.deepEqual(found, { desktop: { version: '1.2.3', exePath: 'C:\\Apps\\SuriRent\\SuriRent.exe' } });
});

test('appStatus geeft missing, update of ready', () => {
  assert.equal(appStatus(undefined, '1.0.0'), 'missing');
  assert.equal(appStatus({ version: '1.0.0' }, '1.0.1'), 'update');
  assert.equal(appStatus({ version: '1.0.1' }, '1.0.1'), 'ready');
  assert.equal(appStatus({ version: '1.0.1' }, ''), 'ready');
});
