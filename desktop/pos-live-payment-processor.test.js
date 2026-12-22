'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createLivePaymentProcessor } = require('./pos-live-payment-processor');

function fixture() {
  let scheduled;
  let connected = true;
  let result = { blocked: false, operation: null };
  let executed = 0;
  let reads = 0;
  const processor = createLivePaymentProcessor({
    registration: {
      localIdentity: async () => ({ id: 'connector', incomplete: false }),
      nextAuthorization: async () => { reads++; return result; },
    },
    presence: { status: () => ({ phase: connected ? 'connected' : 'error' }), matchesIdentity: id => id === 'connector' },
    executePayment: async () => { executed++; },
    setTimer: callback => { scheduled = callback; return 1; },
    clearTimer: () => { scheduled = undefined; },
  });
  return {
    processor, setResult: value => { result = value; }, disconnect: () => { connected = false; },
    reads: () => reads, executed: () => executed,
    tick: async () => { const callback = scheduled; scheduled = undefined; callback(); await new Promise(resolve => setImmediate(resolve)); },
    scheduled: () => Boolean(scheduled),
  };
}

test('polls only after explicit start, processes one authorization and stops for review', async () => {
  const f = fixture();
  assert.equal(f.reads(), 0);
  assert.deepEqual(await f.processor.start(), { phase: 'waiting' });
  await f.tick();
  assert.equal(f.reads(), 1);
  assert.equal(f.scheduled(), true);
  f.setResult({ blocked: false, operation: {
    connector_id: 'connector', authorization_expires_at: new Date(Date.now() + 30000).toISOString(),
  } });
  await f.tick();
  assert.equal(f.executed(), 1);
  assert.equal(f.scheduled(), false);
  assert.deepEqual(f.processor.status(), { phase: 'review' });
  await assert.rejects(f.processor.start(), /vereist controle/);
  await f.processor.stop();
});

test('blocks a previous uncertain payment and stops when the connection changes', async () => {
  const f = fixture();
  f.setResult({ blocked: true, operation: null });
  await f.processor.start();
  await f.tick();
  assert.equal(f.executed(), 0);
  assert.deepEqual(f.processor.status(), { phase: 'review' });
  await f.processor.stop();
  await f.processor.start();
  f.disconnect();
  await f.tick();
  assert.deepEqual(f.processor.status(), { phase: 'error' });
  assert.equal(f.scheduled(), false);
  assert.equal(f.reads(), 1);
  await f.processor.stop();
});

test('stopping an in-flight queue read prevents a payment from starting', async () => {
  let finish;
  let tick;
  let executed = 0;
  const waiting = new Promise(resolve => { finish = resolve; });
  const processor = createLivePaymentProcessor({
    registration: {
      localIdentity: async () => ({ id: 'connector', incomplete: false }),
      nextAuthorization: async () => waiting,
    },
    presence: { status: () => ({ phase: 'connected' }), matchesIdentity: () => true },
    executePayment: async () => { executed++; },
    setTimer: callback => { tick = callback; return 1; }, clearTimer: () => {},
  });
  await processor.start();
  tick();
  await new Promise(resolve => setImmediate(resolve));
  const stopped = processor.stop();
  finish({ blocked: false, operation: {
    connector_id: 'connector', authorization_expires_at: new Date(Date.now() + 30000).toISOString(),
  } });
  await stopped;
  assert.equal(executed, 0);
  assert.deepEqual(processor.status(), { phase: 'stopped' });
});

test('stopping waits for an already-started payment without starting another', async () => {
  let finish;
  let tick;
  let executed = 0;
  const pending = new Promise(resolve => { finish = resolve; });
  const processor = createLivePaymentProcessor({
    registration: {
      localIdentity: async () => ({ id: 'connector', incomplete: false }),
      nextAuthorization: async () => ({ blocked: false, operation: {
        connector_id: 'connector', authorization_expires_at: new Date(Date.now() + 30000).toISOString(),
      } }),
    },
    presence: { status: () => ({ phase: 'connected' }), matchesIdentity: () => true },
    executePayment: async () => { executed++; await pending; },
    setTimer: callback => { tick = callback; return 1; }, clearTimer: () => {},
  });
  await processor.start();
  tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(processor.status(), { phase: 'processing' });
  let stopped = false;
  const stopping = processor.stop().then(() => { stopped = true; });
  await Promise.resolve();
  assert.equal(stopped, false);
  assert.deepEqual(processor.status(), { phase: 'stopping' });
  finish();
  await stopping;
  assert.equal(executed, 1);
  assert.deepEqual(processor.status(), { phase: 'stopped' });
});
