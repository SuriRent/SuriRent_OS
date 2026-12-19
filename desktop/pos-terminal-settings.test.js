'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createTerminalSettings } = require('./pos-terminal-settings');

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'surirent-pos-settings-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'terminal-settings.json');
  return { file, settings: createTerminalSettings(file) };
}

test('stores, reloads and replaces local settings without connecting', async t => {
  const { file, settings } = await fixture(t);
  assert.equal(await settings.load(), null);
  await settings.save('192.168.1.50', '1234', 'Kassa 1');
  assert.deepEqual(await createTerminalSettings(file).load(), { address: '192.168.1.50', port: '1234', name: 'Kassa 1' });
  await settings.save('10.2.3.4', '65535');
  assert.deepEqual(await settings.load(), { address: '10.2.3.4', port: '65535', name: '' });
  await settings.close();
  assert.throws(() => settings.save('10.2.3.4', '1234'), /afgesloten/);
});

test('rejects invalid endpoints and preserves previous settings', async t => {
  const { settings } = await fixture(t);
  await settings.save('172.16.0.5', '80');
  for (const [address, port] of [
    ['127.0.0.1', '80'], ['8.8.8.8', '80'], ['172.32.0.1', '80'],
    ['192.168.1.50', '0'], ['192.168.1.50', '65536'], ['192.168.1.50', '080'],
    ['192.168.1.50', '80/path'], ['example.com', '80'], ['192.168.1.50', 80],
  ]) {
    assert.throws(() => settings.save(address, port), /lokaal IPv4-adres/);
  }
  assert.deepEqual(await settings.load(), { address: '172.16.0.5', port: '80', name: '' });
});

test('reads existing settings without a name and preserves them until explicitly saved', async t => {
  const { file, settings } = await fixture(t);
  const legacy = '{"address":"192.168.1.20","port":"8080"}';
  await fs.writeFile(file, legacy);
  assert.deepEqual(await settings.load(), { address: '192.168.1.20', port: '8080', name: '' });
  assert.equal(await fs.readFile(file, 'utf8'), legacy);
  await settings.save('192.168.1.20', '8080', 'Kassa café');
  assert.deepEqual(await settings.load(), { address: '192.168.1.20', port: '8080', name: 'Kassa café' });
});

test('rejects invalid names without changing previously stored settings', async t => {
  const { settings } = await fixture(t);
  await settings.save('192.168.1.20', '8080', 'Kassa 1');
  for (const name of ['x'.repeat(81), ' Kassa', 'Kassa ', 'Kassa\n2', null, 3]) {
    assert.throws(() => settings.save('192.168.1.20', '8080', name), /herkenbare naam/);
  }
  assert.deepEqual(await settings.load(), { address: '192.168.1.20', port: '8080', name: 'Kassa 1' });
});

test('reports corrupted configuration rather than treating it as absent', async t => {
  const { file, settings } = await fixture(t);
  await fs.writeFile(file, '{"address":"8.8.8.8","port":"80"}');
  await assert.rejects(settings.load(), /lokaal IPv4-adres/);
  await fs.writeFile(file, '{');
  await assert.rejects(settings.load(), SyntaxError);
});
