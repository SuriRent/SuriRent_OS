'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { runOneSimulation } = require('./pos-simulation-worker');

const job = { id: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  amount_cents: 1000, currency: 'SRD', mode: 'simulation', state: 'dispatched' };

test('claims and reports a simulated payment exactly once', async () => {
  const reports = [];
  let claims = 0;
  const registration = {
    claimSimulationJob: async () => { claims++; return job; },
    reportSimulationJob: async (id, status) => reports.push({ id, status }),
  };
  assert.deepEqual(await runOneSimulation(registration), { id: job.id, status: 'simulated_success' });
  assert.equal(claims, 1);
  assert.deepEqual(reports, [{ id: job.id, status: 'simulated_success' }]);
});

test('reports uncertainty without attempting a new sale', async () => {
  const reports = [];
  const registration = {
    claimSimulationJob: async () => job,
    reportSimulationJob: async (id, status) => reports.push({ id, status }),
  };
  assert.deepEqual(await runOneSimulation(registration, { simulateTimeout: true }), { id: job.id, status: 'review' });
  assert.deepEqual(reports, [{ id: job.id, status: 'review' }]);
});

test('does nothing if there is no job and surfaces an unconfirmed report', async () => {
  let reports = 0;
  assert.equal(await runOneSimulation({
    claimSimulationJob: async () => null,
    reportSimulationJob: async () => { reports++; },
  }), null);
  assert.equal(reports, 0);
  await assert.rejects(runOneSimulation({
    claimSimulationJob: async () => job,
    reportSimulationJob: async () => { reports++; throw new Error('status unknown'); },
  }), /status unknown/);
  assert.equal(reports, 1);
});
