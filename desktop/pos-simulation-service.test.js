'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createSimulationService } = require('./pos-simulation-service');

const job = { id: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  amount_cents: 1000, currency: 'SRD', mode: 'simulation', state: 'dispatched' };

test('polls sequentially and stops after the current result is reported', async () => {
  const calls = [];
  let service;
  const registration = {
    heartbeat: async () => { calls.push('heartbeat'); },
    claimSimulationJob: async () => { calls.push('claim'); return job; },
    reportSimulationJob: async (_id, status) => {
      calls.push(status);
      service.stop();
    },
  };
  service = createSimulationService(registration);
  await service.start();
  assert.deepEqual(calls, ['heartbeat', 'claim', 'simulated_success']);
  assert.deepEqual(service.status(), { phase: 'stopped' });
  await assert.rejects(service.start(), /niet opnieuw/);
});

test('stops without claiming when stopped during heartbeat', async () => {
  let release;
  let claims = 0;
  const service = createSimulationService({
    heartbeat: () => new Promise(resolve => { release = resolve; }),
    claimSimulationJob: async () => { claims++; },
  });
  const running = service.start();
  service.stop();
  release();
  await running;
  assert.equal(claims, 0);
  assert.equal(service.status().phase, 'stopped');
});

test('halts and surfaces an uncertain claim without retrying', async () => {
  let claims = 0;
  const service = createSimulationService({
    heartbeat: async () => {},
    claimSimulationJob: async () => { claims++; throw new Error('uncertain'); },
  }, { intervalMs: 1 });
  await assert.rejects(service.start(), /gestopt/);
  assert.equal(claims, 1);
  assert.equal(service.status().phase, 'error');
  await assert.rejects(service.start(), /niet opnieuw/);
});

test('stops polling when a simulated result needs review', async () => {
  let claims = 0;
  const reports = [];
  const service = createSimulationService({
    heartbeat: async () => {},
    claimSimulationJob: async () => { claims++; return job; },
    reportSimulationJob: async (id, status) => reports.push({ id, status }),
  }, { intervalMs: 1, simulateTimeout: true });
  await service.start();
  assert.equal(claims, 1);
  assert.deepEqual(reports, [{ id: job.id, status: 'review' }]);
  assert.deepEqual(service.status(), { phase: 'review', jobId: job.id });
});

test('stops when the result report is not confirmed', async () => {
  let claims = 0;
  const service = createSimulationService({
    heartbeat: async () => {},
    claimSimulationJob: async () => { claims++; return job; },
    reportSimulationJob: async () => { throw new Error('unconfirmed report'); },
  }, { intervalMs: 1 });
  await assert.rejects(service.start(), /gestopt/);
  assert.equal(claims, 1);
  assert.equal(service.status().phase, 'error');
});

test('continues polling when no job is available and can be stopped while waiting', async () => {
  let claims = 0;
  let done;
  const secondClaim = new Promise(resolve => { done = resolve; });
  const service = createSimulationService({
    heartbeat: async () => {},
    claimSimulationJob: async () => { if (++claims === 2) done(); return null; },
  }, { intervalMs: 1 });
  const running = service.start();
  await secondClaim;
  service.stop();
  await running;
  assert.equal(claims, 2);
  assert.equal(service.status().phase, 'stopped');
});
