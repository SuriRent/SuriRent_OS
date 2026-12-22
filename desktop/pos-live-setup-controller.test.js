'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createLiveSetupController } = require('./pos-live-setup-controller');

test('only enrolls, checks and releases when explicitly requested', async () => {
  let registered = false;
  const calls = [];
  const controller = createLiveSetupController({
    credentialExists: async () => registered,
    registration: {
      enroll: async (id, token) => { calls.push(['enroll', id, token]); registered = true; return { id }; },
      heartbeat: async () => { calls.push(['heartbeat']); return { status: 'connected', id: 'id' }; },
      localIdentity: async () => ({ id: 'id', incomplete: false }),
      releaseLocal: async (id, token) => { calls.push(['release', id, token]); registered = false; return { status: 'released' }; },
    },
  });
  assert.deepEqual(await controller.status(), { registered: false, registrationState: 'absent', busy: false, error: '', connectionChecked: false, presencePhase: 'stopped', presenceFresh: false, paymentPhase: 'stopped' });
  assert.deepEqual(calls, []);
  await controller.enroll('id', 'enrollment-code');
  assert.equal((await controller.status()).connectionChecked, false);
  await controller.checkConnection();
  assert.equal((await controller.status()).connectionChecked, true);
  assert.deepEqual(await controller.identity(), { id: 'id', incomplete: false });
  await controller.release('id', 'release-code');
  assert.deepEqual(await controller.status(), { registered: false, registrationState: 'absent', busy: false, error: '', connectionChecked: false, presencePhase: 'stopped', presenceFresh: false, paymentPhase: 'stopped' });
  assert.deepEqual(calls, [['enroll', 'id', 'enrollment-code'], ['heartbeat'], ['release', 'id', 'release-code']]);
});

test('requires explicit confirmation and stops payment processing before disconnecting', async () => {
  const calls = [];
  let confirmed = false;
  let phase = 'stopped';
  const controller = createLiveSetupController({
    credentialExists: async () => true,
    registration: { localIdentity: async () => ({ id: 'id', incomplete: false }) },
    presence: {
      status: () => ({ phase: 'connected' }), matchesIdentity: () => true,
      stop: async () => { calls.push('presence-stop'); },
    },
    paymentProcessor: {
      status: () => ({ phase }),
      start: async () => { calls.push('start'); phase = 'waiting'; return { phase }; },
      stop: async () => { calls.push('stop'); phase = 'stopped'; },
    },
    confirmPaymentProcessing: async () => confirmed,
  });
  assert.deepEqual(await controller.startPaymentProcessing(), { phase: 'cancelled' });
  assert.deepEqual(calls, []);
  confirmed = true;
  assert.deepEqual(await controller.startPaymentProcessing(), { phase: 'waiting' });
  assert.throws(() => controller.checkConnection(), /bezig/);
  await controller.stopPresence();
  assert.deepEqual(calls, ['start', 'stop', 'presence-stop']);
});

test('serializes actions and waits for an in-flight enrollment before closing', async () => {
  let finish;
  const waiting = new Promise(resolve => { finish = resolve; });
  const controller = createLiveSetupController({
    credentialExists: async () => false,
    registration: { enroll: async () => waiting },
  });
  const enrollment = controller.enroll('id', 'code');
  assert.equal((await controller.status()).busy, true);
  assert.throws(() => controller.checkConnection(), /bezig/);
  let closed = false;
  const closing = controller.close().then(() => { closed = true; });
  await Promise.resolve();
  assert.equal(closed, false);
  assert.throws(() => controller.enroll('id', 'code'), /afgesloten/);
  finish();
  await enrollment;
  await closing;
  assert.equal(closed, true);
});

test('serializes pairing against terminal actions and payments, and waits for the full pairing before closing', async () => {
  let finish;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const pending = new Promise(resolve => { finish = resolve; });
  const controller = createLiveSetupController({
    credentialExists: async () => false,
    registration: {},
    pairTerminal: async (code, replaceExisting) => {
      assert.equal(code, 'test-code');
      assert.equal(replaceExisting, true);
      entered();
      return pending;
    },
  });
  const pairing = controller.terminalPair('test-code', true);
  await started;
  assert.throws(() => controller.terminalPair('other-code'), /bezig/);
  assert.throws(() => controller.terminalAction(() => {}), /bezig/);
  assert.throws(() => controller.startPaymentProcessing(), /bezig/);
  let closed = false;
  const closing = controller.close().then(() => { closed = true; });
  await Promise.resolve();
  assert.equal(closed, false);
  finish({ state: 'local_pairing_saved_unverified' });
  await pairing;
  await closing;
  assert.equal(closed, true);
});

test('surfaces uncertain enrollment and connection errors without retrying', async () => {
  let calls = 0;
  const controller = createLiveSetupController({
    credentialExists: async () => true,
    registration: {
      enroll: async () => { calls++; throw new Error('timeout'); },
      heartbeat: async () => { calls++; throw new Error('offline'); },
    },
  });
  await assert.rejects(controller.enroll('id', 'code'), /timeout/);
  assert.match((await controller.status()).error, /Trek deze in SuriRent in/);
  await assert.rejects(controller.checkConnection(), /offline/);
  assert.match((await controller.status()).error, /Verbinding niet bevestigd/);
  assert.equal((await controller.status()).connectionChecked, false);
  assert.equal(calls, 2);
});

test('only retrieves recovery candidates on request and serializes the operation', async () => {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const controller = createLiveSetupController({
    credentialExists: async () => true,
    registration: { listRecoveryCandidates: async () => { calls++; return waiting; } },
  });
  await controller.status();
  assert.equal(calls, 0);
  const request = controller.recoveryCandidates();
  assert.equal((await controller.status()).busy, true);
  assert.throws(() => controller.recoveryCandidates(), /bezig/);
  assert.throws(() => controller.release('id', 'token'), /bezig/);
  release({ operations: [], truncated: false });
  assert.deepEqual(await request, { operations: [], truncated: false });
  assert.equal(calls, 1);
  assert.equal((await controller.status()).busy, false);
});

test('does not present a failed recovery list as an empty result', async () => {
  let calls = 0;
  const controller = createLiveSetupController({
    credentialExists: async () => true,
    registration: { listRecoveryCandidates: async () => { calls++; throw new Error('disabled'); } },
  });
  await assert.rejects(controller.recoveryCandidates(), /disabled/);
  assert.match((await controller.status()).error, /niet beschikbaar.*geen nieuwe betaling/);
  assert.equal(calls, 1);
});

test('only reads prepared invoices on request and does not overlap connector actions', async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  let calls = 0;
  const controller = createLiveSetupController({
    credentialExists: async () => true,
    registration: { listPreparedInvoices: async () => { calls++; return pending; } },
  });
  await controller.status();
  assert.equal(calls, 0);
  const request = controller.preparedInvoices();
  assert.throws(() => controller.recoveryCandidates(), /bezig/);
  finish({ operations: [], truncated: false });
  assert.deepEqual(await request, { operations: [], truncated: false });
  assert.equal(calls, 1);
});

test('runs local recovery inspection only on request and serializes connector actions', async () => {
  let finish;
  let calls = 0;
  const pending = new Promise(resolve => { finish = resolve; });
  const controller = createLiveSetupController({
    credentialExists: async () => true,
    registration: {},
    recoveryInspector: { inspect: async () => { calls++; return pending; } },
  });

  await controller.status();
  assert.equal(calls, 0);
  const checking = controller.inspectLocalRecovery({ transaction_id: 'txn' });
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.throws(() => controller.recoveryCandidates(), /bezig/);
  finish({ transactionId: 'txn', localRegistration: 'matches' });
  assert.deepEqual(await checking, { transactionId: 'txn', localRegistration: 'matches' });
});

test('serializes the explicitly requested prepared invoice marker check', async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const calls = [];
  const controller = createLiveSetupController({
    credentialExists: async () => false, registration: {},
    recoveryInspector: { inspectPreparedInvoice: identity => { calls.push(identity); return pending; } },
  });
  const identity = { invoice_id: 'invoice-1', transaction_id: 'txn' };
  const checking = controller.inspectPreparedInvoice(identity);
  await Promise.resolve();
  assert.deepEqual(calls, [identity]);
  assert.throws(() => controller.preparedInvoices(), /bezig/);
  finish({ invoiceId: 'invoice-1', transactionId: 'txn', state: 'recorded' });
  assert.equal((await checking).state, 'recorded');
});

test('requires explicit confirmation before reporting and serializes connector actions', async () => {
  let confirm;
  const pending = new Promise(resolve => { confirm = resolve; });
  let reports = 0;
  const identity = { transaction_id: 'txn' };
  const controller = createLiveSetupController({
    credentialExists: async () => true,
    registration: {},
    confirmRecoveryReport: async (value, outcome) => { assert.equal(value, identity); assert.equal(outcome, 'review'); return pending; },
    recoveryReporter: { report: async (value, outcome) => { assert.equal(value, identity); assert.equal(outcome, 'review'); reports++; return { transactionId: 'txn', report: 'review' }; } },
  });
  const action = controller.reportLocalRecovery(identity, 'review');
  await Promise.resolve();
  assert.throws(() => controller.recoveryCandidates(), /bezig/);
  assert.equal(reports, 0);
  confirm(false);
  assert.deepEqual(await action, { status: 'cancelled' });
  assert.equal(reports, 0);

  const approved = createLiveSetupController({
    credentialExists: async () => true,
    registration: {},
    confirmRecoveryReport: async () => true,
    recoveryReporter: { report: async (_identity, outcome) => { assert.equal(outcome, 'review'); reports++; return { transactionId: 'txn', report: 'review' }; } },
  });
  assert.deepEqual(await approved.reportLocalRecovery(identity, 'review'), { transactionId: 'txn', report: 'review' });
  assert.equal(reports, 1);
});

test('surfaces an unconfirmed recovery report without retrying', async () => {
  let calls = 0;
  const controller = createLiveSetupController({
    credentialExists: async () => false,
    registration: {},
    confirmRecoveryReport: async () => true,
    recoveryReporter: { report: async () => { calls++; throw new Error('timeout'); } },
  });
  await assert.rejects(controller.reportLocalRecovery({ transaction_id: 'txn' }), /timeout/);
  assert.match((await controller.status()).error, /niet bevestigd.*geen nieuwe betaling/);
  assert.equal(calls, 1);
});

test('requires confirmation before reporting a stored follow-up and serializes actions', async () => {
  let confirm;
  const pending = new Promise(resolve => { confirm = resolve; });
  let reports = 0;
  const identity = { transaction_id: 'txn' };
  const controller = createLiveSetupController({
    credentialExists: async () => true,
    registration: {},
    confirmFollowUpReport: async (value, outcome) => {
      assert.equal(value, identity);
      assert.equal(outcome, 'review');
      return pending;
    },
    followUpReporter: { report: async () => { reports++; return { transactionId: 'txn', report: 'review' }; } },
  });
  const action = controller.reportLocalFollowUp(identity, 'review');
  await Promise.resolve();
  assert.throws(() => controller.recoveryCandidates(), /bezig/);
  assert.equal(reports, 0);
  confirm(false);
  assert.deepEqual(await action, { status: 'cancelled' });
  assert.equal(reports, 0);

  const approved = createLiveSetupController({
    credentialExists: async () => true,
    registration: {},
    confirmFollowUpReport: async () => true,
    followUpReporter: { report: async (value, outcome) => {
      assert.equal(value, identity);
      assert.equal(outcome, 'review');
      reports++;
      return { transactionId: 'txn', report: outcome };
    } },
  });
  assert.deepEqual(await approved.reportLocalFollowUp(identity, 'review'), { transactionId: 'txn', report: 'review' });
  assert.equal(reports, 1);
});

test('requires separate consent for a pending terminal status check', async () => {
  let confirm;
  const pending = new Promise(resolve => { confirm = resolve; });
  let checks = 0;
  const identity = { transaction_id: 'txn' };
  const settings = { address: '192.168.1.50', port: '1234' };
  const controller = createLiveSetupController({
    credentialExists: async () => true,
    registration: {},
    confirmPendingStatus: async value => { assert.equal(value, identity); return pending; },
    pendingStatusChecker: { check: async () => { checks++; } },
  });
  const action = controller.checkPendingStatus(identity);
  await Promise.resolve();
  assert.throws(() => controller.recoveryCandidates(), /bezig/);
  assert.equal(checks, 0);
  confirm(null);
  assert.deepEqual(await action, { status: 'cancelled' });
  assert.equal(checks, 0);

  const approved = createLiveSetupController({
    credentialExists: async () => true,
    registration: {},
    confirmPendingStatus: async () => settings,
    pendingStatusChecker: { check: async (value, approvedSettings) => {
      assert.equal(value, identity);
      assert.equal(approvedSettings, settings);
      checks++;
      return { transactionId: 'txn', report: 'unverified_terminal_pending' };
    } },
  });
  assert.deepEqual(await approved.checkPendingStatus(identity), {
    transactionId: 'txn', report: 'unverified_terminal_pending',
  });
  assert.equal(checks, 1);
});

test('distinguishes an incomplete, unreadable and complete local registration without contacting the server', async () => {
  let state = 'incomplete';
  const registration = {
    localIdentity: async () => {
      if (state === 'unreadable') throw new Error('cannot decrypt');
      return { id: 'id', incomplete: state === 'incomplete' };
    },
    heartbeat: async () => { throw new Error('must not contact server'); },
  };
  const controller = createLiveSetupController({ credentialExists: async () => true, registration });
  assert.equal((await controller.status()).registrationState, 'incomplete');
  state = 'unreadable';
  assert.equal((await controller.status()).registrationState, 'unreadable');
  state = 'ready';
  assert.equal((await controller.status()).registrationState, 'ready');
});

test('does not attribute an earlier cloud check to a different local connector', async () => {
  let id = 'first';
  const controller = createLiveSetupController({
    credentialExists: async () => true,
    registration: {
      localIdentity: async () => ({ id, incomplete: false }),
      heartbeat: async () => ({ id, status: 'connected' }),
    },
  });
  await controller.checkConnection();
  assert.equal((await controller.status()).connectionChecked, true);
  id = 'second';
  assert.equal((await controller.status()).connectionChecked, false);
});

test('stops cloud presence before releasing credentials and when closing', async () => {
  const calls = [];
  let phase = 'stopped';
  const presence = {
    start: async () => { calls.push('start'); phase = 'connected'; return { phase }; },
    stop: async () => { calls.push('stop'); phase = 'stopped'; },
    status: () => ({ phase }),
    matchesIdentity: id => id === 'id',
  };
  const controller = createLiveSetupController({
    presence, credentialExists: async () => true,
    registration: {
      localIdentity: async () => ({ id: 'id', incomplete: false }),
      releaseLocal: async () => { calls.push('release'); return { status: 'released' }; },
    },
  });
  await controller.startPresence();
  assert.equal((await controller.status()).presencePhase, 'connected');
  await controller.release('id', 'code');
  assert.deepEqual(calls, ['start', 'stop', 'release']);
  await controller.startPresence();
  await controller.close();
  assert.deepEqual(calls, ['start', 'stop', 'release', 'start', 'stop']);
});

test('stops presence if checking the local credential file fails', async () => {
  let stopped = false;
  const controller = createLiveSetupController({
    registration: {},
    credentialExists: async () => { throw new Error('disk error'); },
    presence: { status: () => ({ phase: 'connected' }), stop: async () => { stopped = true; } },
  });
  await assert.rejects(controller.status(), /disk error/);
  assert.equal(stopped, true);
});
