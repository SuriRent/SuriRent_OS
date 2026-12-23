'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createSingleTrialGuard } = require('./pos-single-trial');
const { createLivePaymentProcessor } = require('./pos-live-payment-processor');

async function trialDirectory(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'surirent-single-trial-'));
  t.after(async () => {
    await fs.unlink(path.join(directory, 'single-srd1-trial.attempt')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    await fs.rmdir(directory);
  });
  return directory;
}

function processorFor(guard, operation, executePayment) {
  let tick;
  const processor = createLivePaymentProcessor({
    registration: {
      localIdentity: async () => ({ id: 'connector', incomplete: false }),
      nextAuthorization: async () => ({ blocked: false, operation }),
    },
    presence: { status: () => ({ phase: 'connected' }), matchesIdentity: id => id === 'connector' },
    singleTrialGuard: guard,
    executePayment,
    setTimer: callback => { tick = callback; return 1; }, clearTimer: () => {},
  });
  return { processor, tick: () => tick() };
}

async function waitForPhase(processor, phase) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (processor.status().phase === phase) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(`Expected ${phase}, got ${processor.status().phase}`);
}

test('one trial marker is exclusive and remains after a new guard is created', async t => {
  const directory = await trialDirectory(t);
  const first = createSingleTrialGuard({ directory });
  const second = createSingleTrialGuard({ directory });
  await first.check();
  const claims = await Promise.allSettled([first.claim(), second.claim()]);
  assert.equal(claims.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(claims.filter(result => result.status === 'rejected').length, 1);
  await assert.rejects(createSingleTrialGuard({ directory }).check(), /handmatige controle/);
});

test('trial accepts only SRD 1 and blocks a new processor after an uncertain attempt', async t => {
  const directory = await trialDirectory(t);
  const guard = createSingleTrialGuard({ directory });
  const expiry = new Date(Date.now() + 30000).toISOString();
  let executed = 0;
  for (const [amount, currency] of [[101, 'SRD'], [100, 'USD']]) {
    const wrong = processorFor(guard, {
      connector_id: 'connector', authorization_expires_at: expiry, amount_cents: amount, currency,
    }, async () => { executed++; });
    await wrong.processor.start();
    wrong.tick();
    await waitForPhase(wrong.processor, 'error');
    await wrong.processor.stop();
    await guard.check();
  }

  const operation = { connector_id: 'connector', authorization_expires_at: expiry, amount_cents: 100, currency: 'SRD' };
  const first = processorFor(guard, operation, async () => { executed++; throw new Error('uncertain'); });
  await first.processor.start();
  first.tick();
  await waitForPhase(first.processor, 'error');
  await first.processor.stop();
  assert.equal(executed, 1);

  const restarted = processorFor(createSingleTrialGuard({ directory }), operation, async () => { executed++; });
  await assert.rejects(restarted.processor.start(), /handmatige controle/);
  assert.equal(executed, 1);
  await restarted.processor.stop();
});

test('stopping while claiming the trial prevents the terminal request', async () => {
  let finish;
  let started;
  let executed = 0;
  const began = new Promise(resolve => { started = resolve; });
  const claiming = new Promise(resolve => { finish = resolve; });
  const guard = { check: async () => {}, claim: async () => { started(); await claiming; } };
  const operation = {
    connector_id: 'connector', authorization_expires_at: new Date(Date.now() + 30000).toISOString(),
    amount_cents: 100, currency: 'SRD',
  };
  const trial = processorFor(guard, operation, async () => { executed++; });
  await trial.processor.start();
  trial.tick();
  await began;
  assert.equal(trial.processor.status().phase, 'processing');
  const stopped = trial.processor.stop();
  finish();
  await stopped;
  assert.equal(executed, 0);
});
