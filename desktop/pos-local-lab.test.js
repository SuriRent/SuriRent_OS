'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function makeElements() {
  const elements = {};
  for (const id of ['create', 'revoke', 'send', 'resolve', 'connector-status', 'job-status',
    'connection-warning', 'error', 'connector-id', 'connector-code', 'credentials', 'hide', 'refresh',
    'release', 'release-choice', 'revoked-connector', 'release-credentials', 'release-connector-id',
    'release-token', 'hide-release', 'history-connector', 'show-history', 'history', 'history-list', 'history-empty']) {
    elements[id] = {
      disabled: false, hidden: false, textContent: '', value: '',
      addEventListener(type, callback) { this[type] = callback; },
      replaceChildren(...options) { this.options = options; this.value = options[0]?.value || ''; },
    };
  }
  return elements;
}

test('refreshes the simulated status and disables actions when the connection fails', async () => {
  const elements = makeElements();
  let tick;
  let offline = false;
  let item = { id: 'connector', status: 'active', online: true, simulation_job: null };
  const context = {
    document: {
      hidden: false,
      getElementById: id => elements[id],
      createElement: () => ({}),
      querySelector: () => ({ content: 'token' }),
      addEventListener() {},
    },
    window: { confirm: () => false },
    AbortSignal,
    setInterval: callback => { tick = callback; },
    fetch: async (_url, options) => {
      assert.equal(options.method, 'GET');
      if (offline) throw new Error('offline');
      return { ok: true, json: async () => [item] };
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-local-lab.js'), 'utf8'), context);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(elements['connector-status'].textContent, /recent contact/);
  assert.equal(elements.send.disabled, false);
  item = { ...item, online: false, simulation_job: { id: 'job', mode: 'simulation', state: 'review' } };
  await tick();
  assert.match(elements['connector-status'].textContent, /geen recent contact/);
  assert.match(elements['job-status'].textContent, /controle vereist/);
  assert.equal(elements.resolve.hidden, false);
  offline = true;
  await tick();
  assert.match(elements['connection-warning'].textContent, /niet actueel/);
  assert.equal(elements.resolve.disabled, true);
  offline = false;
  await tick();
  assert.equal(elements['connection-warning'].textContent, '');
});

test('allows an explicit release-code request after revocation', async () => {
  const elements = makeElements();
  const calls = [];
  let tick;
  const context = {
    document: {
      hidden: false, getElementById: id => elements[id],
      createElement: () => ({}),
      querySelector: () => ({ content: 'token' }), addEventListener() {},
    },
    window: { confirm: () => true }, AbortSignal, setInterval(callback) { tick = callback; },
    fetch: async (url, options) => {
      calls.push({ url, method: options.method });
      if (url.endsWith('/simulation-review-history')) return { ok: true, json: async () => ({
        connector_id: 'original', entries: [{ job_id: 'job-1', resolved_at: '2026-01-01T10:00:00Z',
          resolved_by: 'beheerder', outcome: 'closed_without_payment' }],
      }) };
      return { ok: true, json: async () => options.method === 'GET'
        ? [{ id: 'pending', name: 'Nieuwe', status: 'pending' },
          { id: 'newer', name: 'Kassa', status: 'revoked' },
          { id: 'original', name: 'Kassa', status: 'revoked' }]
        : { id: 'original', release_token: 'one-time-code' } };
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-local-lab.js'), 'utf8'), context);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements['release-choice'].hidden, false);
  assert.equal(elements['revoked-connector'].options.length, 2);
  elements['revoked-connector'].value = 'original';
  await tick();
  assert.equal(elements['revoked-connector'].value, 'original');
  elements.release.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.filter(call => call.method === 'POST').length, 1);
  assert.match(calls.find(call => call.method === 'POST').url, /\/original\/local-release-code$/);
  assert.equal(elements['release-token'].value, 'one-time-code');
  elements['revoked-connector'].value = 'newer';
  elements['revoked-connector'].change();
  assert.equal(elements['release-token'].value, '');
  assert.equal(elements['release-credentials'].hidden, true);
  elements['history-connector'].value = 'original';
  elements['show-history'].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements.history.hidden, false);
  assert.equal(elements['history-empty'].hidden, true);
  assert.match(elements['history-list'].options[0].textContent, /beheerder.*job-1/);
  elements['history-connector'].value = 'newer';
  elements['history-connector'].change();
  assert.equal(elements.history.hidden, true);
});
