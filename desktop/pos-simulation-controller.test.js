'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createSimulationController } = require('./pos-simulation-controller');

test('requires explicit enrollment and start, then stops the running simulator', async () => {
  let present = false;
  let claims = 0;
  let reports = 0;
  let claimed;
  const firstClaim = new Promise(resolve => { claimed = resolve; });
  const registration = {
    enroll: async () => { present = true; },
    heartbeat: async () => {},
    claimSimulationJob: async () => { claims++; claimed(); return null; },
    reportSimulationJob: async () => { reports++; },
  };
  const controller = createSimulationController({ registration, credentialExists: async () => present });
  assert.equal((await controller.status()).phase, 'unregistered');
  await assert.rejects(controller.start(), /Koppel eerst/);
  assert.equal(claims, 0);
  await controller.enroll('id', 'code');
  assert.equal((await controller.status()).phase, 'registered');
  await controller.start();
  await firstClaim;
  await controller.stop();
  assert.equal((await controller.status()).phase, 'stopped');
  assert.equal(claims, 1);
  assert.equal(reports, 0);
  await controller.close();
  assert.throws(() => controller.start(), /afgesloten/);
});

test('waits for enrollment to finish before closing and rejects concurrent actions', async () => {
  let release;
  let completed = false;
  const controller = createSimulationController({
    credentialExists: async () => false,
    registration: { enroll: () => new Promise(resolve => { release = () => { completed = true; resolve(); }; }) },
  });
  const enrolling = controller.enroll('id', 'code');
  await Promise.resolve();
  assert.throws(() => controller.start(), /bezig/);
  let closed = false;
  const closing = controller.close().then(() => { closed = true; });
  await Promise.resolve();
  assert.equal(closed, false);
  release();
  await enrolling;
  await closing;
  assert.equal(completed, true);
  assert.equal(closed, true);
});

test('does not silently retry a failed or uncertain claim', async () => {
  let attempts = 0;
  let failed;
  const failure = new Promise(resolve => { failed = resolve; });
  const controller = createSimulationController({
    credentialExists: async () => true,
    registration: {
      heartbeat: async () => {},
      claimSimulationJob: async () => { attempts++; failed(); throw new Error('uncertain'); },
    },
  });
  await controller.start();
  await failure;
  await new Promise(resolve => setImmediate(resolve));
  const state = await controller.status();
  assert.equal(state.phase, 'error');
  assert.match(state.error, /Controleer de opdracht/);
  assert.equal(attempts, 1);
  await controller.close();
});

test('only enables simulated timeouts when explicitly requested', async () => {
  let options;
  const service = { start: async () => {}, status: () => ({ phase: 'review' }) };
  const controller = createSimulationController({
    credentialExists: async () => true,
    registration: {},
    serviceFactory: (_registration, settings) => { options = settings; return service; },
  });
  assert.throws(() => controller.start('true'), /Ongeldige proefstand/);
  await controller.start(true);
  assert.deepEqual(options, { simulateTimeout: true });
  await controller.close();
});

test('requires stopping the connector before local release', async () => {
  let present = true;
  let claimed;
  const firstClaim = new Promise(resolve => { claimed = resolve; });
  const registration = {
    heartbeat: async () => {},
    claimSimulationJob: async () => { claimed(); return null; },
    releaseLocal: async () => { present = false; },
  };
  const controller = createSimulationController({ registration, credentialExists: async () => present });
  await controller.start();
  await firstClaim;
  await assert.rejects(controller.release('id', 'code'), /Stop eerst/);
  assert.equal(present, true);
  await controller.stop();
  await controller.release('id', 'code');
  assert.equal((await controller.status()).phase, 'unregistered');
  await controller.close();
});
