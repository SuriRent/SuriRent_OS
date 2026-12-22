'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createCloudDiagnostics } = require('./pos-cloud-diagnostics');
const { createLivePresence } = require('./pos-live-presence');

function withLog(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pos-cloud-diagnostics-'));
  try { return run(path.join(dir, 'cloud-diagnose.log')); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('stores only allowed diagnostics, without exception text or credentials', () => {
  withLog(file => {
    const log = createCloudDiagnostics(file);
    const error = Object.assign(new Error('secret token and terminal data'), {
      code: 'POS_CLOUD_TEMPORARY',
      cause: Object.assign(new Error('https://secret.example/credentials'), { code: 'ENOTFOUND' }),
    });
    log({ event: 'failed', stage: 'cloud', error, token: 'secret' });
    log({ event: 'failed', stage: 'cloud', error: { code: 'POS_CLOUD_TEMPORARY', cloudStatus: 503 } });
    log({ event: 'failed', stage: 'cloud', error: { code: 'secret', cause: { code: 'secret' } } });
    log({ event: 'failed', stage: 'cloud', error: {
      cause: { errors: [{ code: 'ECONNRESET', message: 'secret' }] },
    } });
    const text = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /secret|credentials|https:/);
    const rows = text.trim().split('\n').map(JSON.parse);
    assert.equal(rows[0].reason, 'ENOTFOUND');
    assert.equal(rows[0].retryable, true);
    assert.equal(rows[1].http_status, 503);
    assert.equal(rows[2].reason, 'unknown');
    assert.equal(rows[3].reason, 'ECONNRESET');
    assert.throws(() => log({ event: 'secret' }), /Ongeldige/);
  });
});

test('rotates bounded diagnostic logs', () => {
  withLog(file => {
    fs.writeFileSync(file, 'x'.repeat(64 * 1024));
    const log = createCloudDiagnostics(file);
    log({ event: 'started' });
    assert.equal(fs.statSync(`${file}.1`).size, 64 * 1024);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).event, 'started');
  });
});

test('records delayed timers, failed checks and recovery without changing retries', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pos-cloud-presence-'));
  const file = path.join(dir, 'cloud-diagnose.log');
  try {
    let tick;
    let time = 0;
    let offline = false;
    const service = createLivePresence({
      registration: {
        localIdentity: async () => ({ id: 'connector', incomplete: false }),
        heartbeat: async () => {
          if (offline) {
            throw Object.assign(new Error('secret'), {
              code: 'POS_CLOUD_TEMPORARY', cause: { name: 'TimeoutError' },
            });
          }
          return { id: 'connector', status: 'connected' };
        },
      },
      now: () => time,
      setTimer: callback => { tick = callback; return 1; },
      clearTimer: () => { tick = undefined; },
      onDiagnostic: createCloudDiagnostics(file),
    });
    await service.start();
    time = 27000;
    offline = true;
    tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(service.status().phase, 'reconnecting');
    offline = false;
    time += 20000;
    tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(service.status().phase, 'connected');
    await service.stop();
    const text = fs.readFileSync(file, 'utf8');
    const rows = text.trim().split('\n').map(JSON.parse);
    assert.deepEqual(rows.map(row => row.event), ['started', 'timer_delayed', 'failed', 'recovered', 'stopped']);
    assert.equal(rows[1].delay_ms, 7000);
    assert.equal(rows[2].reason, 'timeout');
    assert.doesNotMatch(text, /secret|connector/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a diagnostic write failure does not interrupt the connection', async () => {
  let tick;
  const service = createLivePresence({
    registration: {
      localIdentity: async () => ({ id: 'connector', incomplete: false }),
      heartbeat: async () => ({ id: 'connector', status: 'connected' }),
    },
    setTimer: callback => { tick = callback; return 1; },
    clearTimer: () => {},
    onDiagnostic: () => { throw new Error('disk unavailable'); },
  });
  await service.start();
  assert.equal(service.status().phase, 'connected');
  assert.equal(typeof tick, 'function');
  await service.stop();
});
