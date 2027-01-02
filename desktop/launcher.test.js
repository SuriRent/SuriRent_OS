const test = require('node:test');
const assert = require('node:assert/strict');
const { APPS, parseUpdateYml, compareVersions, matchInstalled, appStatus } = require('./launcher-core');

test('only Boekhouding and POS are on the Launcher home; Huurder and Klantenscherm open from settings', () => {
  const homeApps = APPS.filter((item) => item.location !== 'settings').map((item) => item.id);
  const settingsApps = APPS.filter((item) => item.location === 'settings').map((item) => item.id);
  assert.deepEqual(homeApps, ['desktop', 'posbridge']);
  assert.deepEqual(settingsApps, ['huurder', 'klantenscherm']);
  assert.equal(APPS.some((item) => item.id === 'kasgeld'), false);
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
