'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createLivePresence } = require('./pos-live-presence');

function fixture() {
  let next;
  let id = 'connector-1';
  let calls = 0;
  let fail = false;
  const service = createLivePresence({
    registration: {
      localIdentity: async () => ({ id, incomplete: false }),
      heartbeat: async () => {
        calls++;
        if (fail) throw new Error('offline');
        return { status: 'connected', id };
      },
    },
    setTimer: callback => { next = callback; return 1; },
    clearTimer: () => { next = undefined; },
  });
  return {
    service,
    tick: async () => { const callback = next; next = undefined; callback(); await new Promise(resolve => setImmediate(resolve)); },
    setId: value => { id = value; },
    setFail: value => { fail = value; },
    calls: () => calls,
    hasTimer: () => Boolean(next),
  };
}

test('only keeps the cloud connection alive after an explicit start and stops cleanly', async () => {
  const f = fixture();
  assert.deepEqual(f.service.status(), { phase: 'stopped' });
  assert.equal(f.calls(), 0);
  assert.deepEqual(await f.service.start(), { phase: 'connected' });
  assert.equal(f.calls(), 1);
  assert.equal(f.service.matchesIdentity('connector-1'), true);
  await f.tick();
  assert.equal(f.calls(), 2);
  assert.equal(f.hasTimer(), true);
  await f.service.stop();
  assert.equal(f.hasTimer(), false);
  assert.deepEqual(f.service.status(), { phase: 'stopped' });
});

test('stops polling when the connection fails or the local registration changes', async () => {
  const f = fixture();
  await f.service.start();
  f.setFail(true);
  await f.tick();
  assert.deepEqual(f.service.status(), { phase: 'error' });
  assert.equal(f.hasTimer(), false);
  assert.equal(f.calls(), 2);
  f.setFail(false);
  await f.service.start();
  f.setId('another-connector');
  await f.tick();
  assert.deepEqual(f.service.status(), { phase: 'error' });
  assert.equal(f.hasTimer(), false);
  assert.equal(f.calls(), 3);
});

test('stopping an in-flight connection prevents another heartbeat', async () => {
  let finish;
  let calls = 0;
  const waiting = new Promise(resolve => { finish = resolve; });
  const service = createLivePresence({
    registration: {
      localIdentity: async () => ({ id: 'connector', incomplete: false }),
      heartbeat: async () => { calls++; return waiting; },
    },
  });
  const start = service.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  let stopped = false;
  const stop = service.stop().then(() => { stopped = true; });
  await Promise.resolve();
  assert.equal(stopped, false);
  finish({ id: 'connector', status: 'connected' });
  await start;
  await stop;
  assert.deepEqual(service.status(), { phase: 'stopped' });
  assert.equal(calls, 1);
});

test('a connection is fresh only for a limited time after a confirmed heartbeat', async () => {
  let time = 100000;
  let tick;
  const service = createLivePresence({
    registration: {
      localIdentity: async () => ({ id: 'connector', incomplete: false }),
      heartbeat: async () => ({ id: 'connector', status: 'connected' }),
    },
    now: () => time,
    setTimer: callback => { tick = callback; return 1; },
    clearTimer: () => {},
  });
  assert.equal(service.isFresh(), false);
  await service.start();
  assert.equal(service.isFresh(), true);
  time += 30001;
  assert.equal(service.isFresh(), false);
  tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(service.isFresh(), true);
  time -= 1;
  assert.equal(service.isFresh(), false);
  await service.stop();
  assert.equal(service.isFresh(), false);
});
