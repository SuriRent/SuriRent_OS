'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createLivePresence } = require('./pos-live-presence');
const { createLivePaymentProcessor } = require('./pos-live-payment-processor');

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

test('retries temporary cloud failures, recovers, and allows stopping retries', async () => {
  let callback;
  const delays = [];
  let failures = 0;
  const service = createLivePresence({
    registration: {
      localIdentity: async () => ({ id: 'connector', incomplete: false }),
      heartbeat: async () => {
        if (failures > 0) {
          failures--;
          throw Object.assign(new Error('offline'), { code: 'POS_CLOUD_TEMPORARY' });
        }
        return { status: 'connected', id: 'connector' };
      },
    },
    setTimer: (fn, delay) => { callback = fn; delays.push(delay); return 1; },
    clearTimer: () => { callback = undefined; },
  });
  const tick = async () => {
    const fn = callback;
    callback = undefined;
    fn();
    await new Promise(resolve => setImmediate(resolve));
  };
  await service.start();
  failures = 3;
  await tick();
  assert.deepEqual(service.status(), { phase: 'reconnecting' });
  assert.equal(service.isFresh(), false);
  await tick();
  await tick();
  assert.deepEqual(delays, [20000, 20000, 40000, 60000]);
  await tick();
  assert.deepEqual(service.status(), { phase: 'connected' });
  assert.equal(service.isFresh(), true);
  failures = 1;
  await tick();
  await service.stop();
  assert.equal(callback, undefined);
  assert.deepEqual(service.status(), { phase: 'stopped' });
});

test('initial temporary outage retries without enabling payment processing', async () => {
  let cloudTick;
  let paymentTick;
  let offline = true;
  let executed = 0;
  let processor;
  const presence = createLivePresence({
    registration: {
      localIdentity: async () => ({ id: 'connector', incomplete: false }),
      heartbeat: async () => {
        if (offline) throw Object.assign(new Error('offline'), { code: 'POS_CLOUD_TEMPORARY' });
        return { status: 'connected', id: 'connector' };
      },
    },
    setTimer: fn => { cloudTick = fn; return 1; },
    clearTimer: () => { cloudTick = undefined; },
    onDisconnect: () => {
      if (['starting', 'waiting'].includes(processor?.status().phase)) void processor.stop();
    },
  });
  processor = createLivePaymentProcessor({
    registration: {
      localIdentity: async () => ({ id: 'connector', incomplete: false }),
      nextAuthorization: async () => ({ blocked: false, operation: null }),
    },
    presence,
    executePayment: async () => { executed++; },
    setTimer: fn => { paymentTick = fn; return 1; },
    clearTimer: () => { paymentTick = undefined; },
  });
  assert.deepEqual(await presence.start(), { phase: 'reconnecting' });
  assert.equal(processor.status().phase, 'stopped');
  offline = false;
  cloudTick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(presence.status().phase, 'connected');
  await processor.start();
  assert.ok(paymentTick);
  offline = true;
  cloudTick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(presence.status().phase, 'reconnecting');
  assert.equal(processor.status().phase, 'stopped');
  assert.equal(paymentTick, undefined);
  offline = false;
  cloudTick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(presence.status().phase, 'connected');
  assert.equal(processor.status().phase, 'stopped');
  assert.equal(executed, 0);
  await presence.stop();
});

test('a changed registration ends reconnect attempts', async () => {
  let connectorId = 'connector';
  let tick;
  let offline = false;
  const service = createLivePresence({
    registration: {
      localIdentity: async () => ({ id: connectorId, incomplete: false }),
      heartbeat: async () => {
        if (offline) throw Object.assign(new Error('offline'), { code: 'POS_CLOUD_TEMPORARY' });
        return { status: 'connected', id: connectorId };
      },
    },
    setTimer: callback => { tick = callback; return 1; },
    clearTimer: () => { tick = undefined; },
  });
  await service.start();
  offline = true;
  tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(service.status().phase, 'reconnecting');
  connectorId = 'other';
  tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(service.status().phase, 'error');
  await service.stop();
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
