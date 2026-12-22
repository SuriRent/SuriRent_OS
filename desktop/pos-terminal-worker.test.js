'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createTerminalWorker: createGuardedWorker, createTerminalInspector } = require('./pos-terminal-worker');

function createTerminalWorker(options) {
  return createGuardedWorker({
    ...options,
    terminal: { claimDispatchAttempt: async () => {}, claimReportAttempt: async () => {},
      recordReportConfirmation: async () => {}, ...options.terminal },
  });
}

const job = {
  mode: 'live', state: 'dispatched', company_id: 'company', connector_id: 'connector',
  obligation_kind: 'invoice', obligation_id: 'invoice-1', transaction_id: 'txn-1',
  amount_cents: 1025, currency: 'SRD',
};
const request = { obligation_kind: job.obligation_kind, obligation_id: job.obligation_id,
  transaction_id: job.transaction_id, amount_cents: job.amount_cents, currency: job.currency };

function acknowledgement(report) {
  return { ...job, state: report === 'unverified_terminal_pending' ? 'dispatched' : 'review', terminal_report: report };
}

test('requires a durable report guard before dispatching', () => {
  assert.throws(() => createGuardedWorker({
    companyId: 'company', connectorId: 'connector',
    gateway: { dispatchPayment: async () => {}, reportPayment: async () => {} },
    terminal: { startSale: async () => {} },
  }), /onvolledig/);
});

test('does not send a report when its durable guard fails', async () => {
  let reports = 0;
  const worker = createTerminalWorker({
    companyId: 'company', connectorId: 'connector',
    gateway: {
      dispatchPayment: async () => ({ ...job }),
      reportPayment: async () => { reports++; },
    },
    terminal: {
      startSale: async () => ({ state: 'review' }),
      claimReportAttempt: async () => { throw new Error('disk error'); },
    },
  });
  await assert.rejects(worker.executeOnce(request), /statusmelding is niet bevestigd/);
  assert.equal(reports, 0);
  assert.equal(worker.status().phase, 'halted');
});

test('halts when a server acknowledgement cannot be recorded locally', async () => {
  let reports = 0;
  const worker = createTerminalWorker({
    companyId: 'company', connectorId: 'connector',
    gateway: {
      dispatchPayment: async () => ({ ...job }),
      reportPayment: async value => { reports++; return acknowledgement(value.report); },
    },
    terminal: {
      startSale: async () => ({ state: 'review' }),
      recordReportConfirmation: async () => { throw new Error('disk error'); },
    },
  });
  await assert.rejects(worker.executeOnce(request), /statusmelding is niet bevestigd/);
  await assert.rejects(worker.executeOnce(request), /start geen nieuwe opdracht/);
  assert.equal(reports, 1);
});

test('dispatches once, reports an unverified outcome and halts', async () => {
  const calls = [];
  const worker = createTerminalWorker({
    companyId: 'company', connectorId: 'connector',
    gateway: {
      dispatchPayment: async value => { calls.push(['dispatch', value]); return { ...job }; },
      reportPayment: async value => { calls.push(['report', value]); return acknowledgement(value.report); },
    },
    terminal: { startSale: async value => { calls.push(['terminal', value]); return { state: 'unverified_terminal_success' }; } },
  });
  assert.deepEqual(await worker.executeOnce(request), { transactionId: 'txn-1', report: 'unverified_terminal_success' });
  assert.deepEqual(calls.map(call => call[0]), ['dispatch', 'terminal', 'report']);
  assert.deepEqual(calls[0][1], {
    company_id: 'company', connector_id: 'connector', obligation_kind: 'invoice', obligation_id: 'invoice-1',
    transaction_id: 'txn-1', expected_amount_cents: 1025, expected_currency: 'SRD',
  });
  assert.deepEqual(calls[1][1], {
    transactionId: 'txn-1', amountCents: 1025, currency: 'SRD',
    companyId: 'company', connectorId: 'connector', obligationKind: 'invoice', obligationId: 'invoice-1',
  });
  assert.equal(calls[2][1].report, 'unverified_terminal_success');
  assert.equal(worker.status().phase, 'halted');
  await assert.rejects(worker.executeOnce(request), /start geen nieuwe opdracht/);
  assert.equal(calls.length, 3);
});

test('refuses another company, simulation, prior report or changed transaction before reaching the terminal', async () => {
  for (const changes of [
    { company_id: 'other' }, { connector_id: 'other' }, { transaction_id: 'other' },
    { mode: 'simulation' }, { state: 'queued' }, { terminal_report: 'unverified_terminal_pending' },
    { amount_cents: 0 }, { amount_cents: 1026 }, { currency: 'USD' },
  ]) {
    let terminalCalls = 0;
    const worker = createTerminalWorker({
      companyId: 'company', connectorId: 'connector',
      gateway: {
        dispatchPayment: async () => ({ ...job, ...changes }),
        reportPayment: async () => { throw new Error('must not report'); },
      },
      terminal: { startSale: async () => { terminalCalls++; } },
    });
    await assert.rejects(worker.executeOnce(request));
    assert.equal(terminalCalls, 0);
    assert.equal(worker.status().phase, 'halted');
  }
});

test('requires a valid expected amount and currency before issuing a job', async () => {
  for (const changes of [
    { amount_cents: undefined }, { amount_cents: 0 }, { amount_cents: true },
    { amount_cents: 1.5 }, { currency: undefined }, { currency: 'XXX' },
  ]) {
    let claims = 0;
    const worker = createTerminalWorker({
      companyId: 'company', connectorId: 'connector',
      gateway: { dispatchPayment: async () => { claims++; }, reportPayment: async () => {} },
      terminal: { startSale: async () => { throw new Error('must not start'); } },
    });
    await assert.rejects(worker.executeOnce({ ...request, ...changes }));
    assert.equal(claims, 0);
    assert.equal(worker.status().phase, 'halted');
  }
});

test('uses the original expected amount if the caller changes its request during dispatch', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let sends = 0;
  const worker = createTerminalWorker({
    companyId: 'company', connectorId: 'connector',
    gateway: {
      dispatchPayment: async () => { await gate; return { ...job, amount_cents: 2000 }; },
      reportPayment: async () => { throw new Error('must not report'); },
    },
    terminal: { startSale: async () => { sends++; } },
  });
  const mutable = { ...request };
  const action = worker.executeOnce(mutable);
  mutable.amount_cents = 2000;
  release();
  await assert.rejects(action, /betaalopdracht vereist controle/);
  assert.equal(sends, 0);
});

test('marks a failed terminal request for review once and never repeats it', async () => {
  let claims = 0;
  let sends = 0;
  let reports = 0;
  const worker = createTerminalWorker({
    companyId: 'company', connectorId: 'connector',
    gateway: {
      dispatchPayment: async () => { claims++; return { ...job }; },
      reportPayment: async value => { reports++; assert.equal(value.report, 'review'); return acknowledgement('review'); },
    },
    terminal: { startSale: async () => { sends++; throw new Error('timeout'); } },
  });
  await assert.rejects(worker.executeOnce(request), /uitkomst is onzeker/);
  await assert.rejects(worker.executeOnce(request), /start geen nieuwe opdracht/);
  assert.deepEqual([claims, sends, reports], [1, 1, 1]);
});

test('stops if dispatch or the report acknowledgement is uncertain', async () => {
  let sends = 0;
  const failedDispatch = createTerminalWorker({
    companyId: 'company', connectorId: 'connector',
    gateway: { dispatchPayment: async () => { throw new Error('timeout'); }, reportPayment: async () => {} },
    terminal: { startSale: async () => { sends++; } },
  });
  await assert.rejects(failedDispatch.executeOnce(request));
  await assert.rejects(failedDispatch.executeOnce(request), /start geen nieuwe opdracht/);
  assert.equal(sends, 0);

  const failedReport = createTerminalWorker({
    companyId: 'company', connectorId: 'connector',
    gateway: {
      dispatchPayment: async () => ({ ...job }),
      reportPayment: async () => ({ ...acknowledgement('unverified_terminal_pending'), amount_cents: 1 }),
    },
    terminal: { startSale: async () => { sends++; return { state: 'unverified_terminal_pending' }; } },
  });
  await assert.rejects(failedReport.executeOnce(request), /statusmelding is niet bevestigd/);
  await assert.rejects(failedReport.executeOnce(request), /start geen nieuwe opdracht/);
  assert.equal(sends, 1);
});

test('does not allow overlapping executions', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let claims = 0;
  const worker = createTerminalWorker({
    companyId: 'company', connectorId: 'connector',
    gateway: {
      dispatchPayment: async () => { claims++; await gate; return { ...job }; },
      reportPayment: async value => acknowledgement(value.report),
    },
    terminal: { startSale: async () => ({ state: 'review' }) },
  });
  const first = worker.executeOnce(request);
  await assert.rejects(worker.executeOnce(request), /start geen nieuwe opdracht/);
  release();
  await first;
  assert.equal(claims, 1);
});

test('explicitly inspects an issued transaction without issuing, reporting or starting a sale', async () => {
  const calls = [];
  const worker = createTerminalWorker({
    companyId: 'company', connectorId: 'connector',
    gateway: {
      dispatchPayment: async () => { throw new Error('must not dispatch'); },
      reportPayment: async () => { throw new Error('must not report'); },
      inspectPayment: async identity => { calls.push(['inspect', identity]); return { ...job, state: 'review' }; },
    },
    terminal: {
      startSale: async () => { throw new Error('must not start'); },
      status: async payment => { calls.push(['status', payment]); return { state: 'unverified_terminal_success' }; },
    },
  });
  assert.deepEqual(await worker.inspectExisting(request), { transactionId: 'txn-1', report: 'unverified_terminal_success' });
  assert.deepEqual(calls.map(call => call[0]), ['inspect', 'status']);
  assert.deepEqual(calls[1][1], {
    transactionId: 'txn-1', amountCents: 1025, currency: 'SRD',
    companyId: 'company', connectorId: 'connector', obligationKind: 'invoice', obligationId: 'invoice-1',
  });
  assert.equal(worker.status().phase, 'halted');
  await assert.rejects(worker.executeOnce(request), /start geen nieuwe opdracht/);
});

test('a status-only inspector has no capability to issue or report payments', async () => {
  const inspector = createTerminalInspector({
    companyId: 'company', connectorId: 'connector',
    gateway: { inspectPayment: async () => ({ ...job }) },
    terminal: { status: async () => ({ state: 'unverified_terminal_pending' }) },
  });
  assert.deepEqual(Object.keys(inspector).sort(), ['inspectExisting', 'inspectLocal', 'status']);
  assert.deepEqual(await inspector.inspectExisting(request), { transactionId: 'txn-1', report: 'unverified_terminal_pending' });
  assert.equal(inspector.status().phase, 'halted');
});

test('checks only the local registration against the server job, without terminal or report capability', async () => {
  const calls = [];
  const inspector = createTerminalInspector({
    companyId: 'company', connectorId: 'connector',
    gateway: { inspectPayment: async value => { calls.push(['inspect', value]); return { ...job }; } },
    terminal: { checkLocal: async value => { calls.push(['local', value]); return { state: 'local_match' }; } },
  });
  assert.deepEqual(await inspector.inspectLocal(request), { transactionId: 'txn-1', localRegistration: 'matches' });
  assert.deepEqual(calls.map(call => call[0]), ['inspect', 'local']);
  assert.deepEqual(calls[1][1], {
    transactionId: 'txn-1', amountCents: 1025, currency: 'SRD',
    companyId: 'company', connectorId: 'connector', obligationKind: 'invoice', obligationId: 'invoice-1',
  });
  await assert.rejects(inspector.inspectExisting(request), /statuscontrole is niet beschikbaar/);
  assert.equal(calls.length, 2);
  assert.equal(inspector.status().phase, 'halted');
});

test('local inspection rejects invalid server jobs and nonmatching local results', async () => {
  for (const changes of [{ company_id: 'other' }, { state: 'queued' }, { amount_cents: 0 }]) {
    let checks = 0;
    const inspector = createTerminalInspector({
      companyId: 'company', connectorId: 'connector',
      gateway: { inspectPayment: async () => ({ ...job, ...changes }) },
      terminal: { checkLocal: async () => { checks++; return { state: 'local_match' }; } },
    });
    await assert.rejects(inspector.inspectLocal(request));
    assert.equal(checks, 0);
    assert.equal(inspector.status().phase, 'halted');
  }
  const inspector = createTerminalInspector({
    companyId: 'company', connectorId: 'connector', gateway: { inspectPayment: async () => ({ ...job }) },
    terminal: { checkLocal: async () => ({ state: 'unverified_terminal_success' }) },
  });
  await assert.rejects(inspector.inspectLocal(request), /lokale registratie vereist controle/);
});

test('local inspection rejects references without a matching unverified success', async () => {
  for (const result of [
    { localOutcome: 'review', localReferences: { reference_no: 'REF-1' } },
    { localOutcome: 'unverified_terminal_success', localReferences: { reference_no: '1234-5678-9012-3456' } },
    { localOutcome: 'unverified_terminal_success', localReferences: { masked_pan: 'secret' } },
  ]) {
    const inspector = createTerminalInspector({
      companyId: 'company', connectorId: 'connector', gateway: { inspectPayment: async () => ({ ...job }) },
      terminal: { checkLocal: async () => ({ state: 'local_match', ...result }) },
    });
    await assert.rejects(inspector.inspectLocal(request), /terminalreferenties vereisen controle/);
  }
});

test('status inspection rejects mismatched or unissued jobs without contacting the terminal', async () => {
  for (const changes of [
    { company_id: 'other' }, { connector_id: 'other' }, { transaction_id: 'other' },
    { obligation_kind: 'other' }, { obligation_id: 'other' }, { mode: 'simulation' },
    { state: 'queued' }, { amount_cents: 0 },
  ]) {
    let queries = 0;
    const worker = createTerminalWorker({
      companyId: 'company', connectorId: 'connector',
      gateway: {
        dispatchPayment: async () => { throw new Error('must not dispatch'); },
        reportPayment: async () => { throw new Error('must not report'); },
        inspectPayment: async () => ({ ...job, ...changes }),
      },
      terminal: { startSale: async () => { throw new Error('must not start'); }, status: async () => { queries++; } },
    });
    await assert.rejects(worker.inspectExisting(request));
    assert.equal(queries, 0);
    assert.equal(worker.status().phase, 'halted');
  }
});

test('status inspection rejects overlaps and leaves the worker halted on failure', async () => {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const worker = createTerminalWorker({
    companyId: 'company', connectorId: 'connector',
    gateway: {
      dispatchPayment: async () => { throw new Error('must not dispatch'); },
      reportPayment: async () => { throw new Error('must not report'); },
      inspectPayment: async () => { await waiting; return { ...job }; },
    },
    terminal: {
      startSale: async () => { throw new Error('must not start'); },
      status: async () => { throw new Error('journal missing'); },
    },
  });
  const check = worker.inspectExisting(request);
  await assert.rejects(worker.inspectExisting(request), /bezig/);
  await assert.rejects(worker.inspectLocal(request), /bezig/);
  await assert.rejects(worker.executeOnce(request), /start geen nieuwe opdracht/);
  release();
  await assert.rejects(check, /journal missing/);
  assert.equal(worker.status().phase, 'halted');
});
