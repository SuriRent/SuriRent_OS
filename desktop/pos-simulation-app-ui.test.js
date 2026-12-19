'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('shows only the local connector identity and clears it after release', async () => {
  const elements = {};
  for (const id of ['status', 'enroll', 'start', 'stop', 'release', 'show-identity', 'simulate-timeout',
    'error', 'local-identity', 'release-id', 'release-code', 'id', 'token']) {
    elements[id] = { disabled: false, textContent: '', value: '',
      addEventListener(type, callback) { this[type] = callback; } };
  }
  let releaseArgs;
  const context = {
    document: { getElementById: id => elements[id] },
    window: { posSimulation: {
      status: async () => ({ ok: true, value: { registered: true, phase: 'stopped' } }),
      identity: async () => ({ ok: true, value: { id: 'connector-id', incomplete: true } }),
      release: async (...args) => { releaseArgs = args; return { ok: true }; },
    } },
    setInterval() {},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-simulation-app-ui.js'), 'utf8'), context);
  await new Promise(resolve => setImmediate(resolve));
  elements['show-identity'].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(elements['local-identity'].textContent, /connector-id.*niet afgerond/);
  assert.equal(elements['release-id'].value, 'connector-id');
  elements['release-code'].value = 'one-time-code';
  elements.release.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(releaseArgs, ['connector-id', 'one-time-code']);
  assert.equal(elements['release-code'].value, '');
  assert.equal(elements['local-identity'].textContent, '');
});
