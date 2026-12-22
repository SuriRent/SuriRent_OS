'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createTerminalJournal } = require('./pos-terminal-journal');
const {
  createLiveRecoveryInspector, createLiveRecoveryReporter, createLiveFollowUpReporter, createLivePendingStatusChecker,
} = require('./pos-live-recovery-inspector');

const identity = {
  company_id: 'company', connector_id: 'connector', obligation_kind: 'invoice',
  obligation_id: 'invoice-1', transaction_id: 'transaction-1',
};
const payment = {
  companyId: 'company', connectorId: 'connector', obligationKind: 'invoice', obligationId: 'invoice-1',
  transactionId: 'transaction-1', amountCents: 5000, currency: 'SRD', terminalEndpoint: 'http://192.168.1.50:1234',
};
const job = { ...identity, mode: 'live', state: 'review', amount_cents: 5000, currency: 'SRD' };
const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: value => Buffer.from(value),
  decryptString: value => value.toString(),
};

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'surirent-pos-recovery-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const journal = createTerminalJournal({ directory: dir, safeStorage });
  let settings = { address: '192.168.1.50', port: '1234' };
  let response = job;
  const calls = [];
  const inspector = createLiveRecoveryInspector({
    journalDirectory: dir, safeStorage,
    terminalSettings: { load: async () => settings },
    registration: { inspectPayment: async request => { calls.push(request); return response; } },
  });
  return {
    dir, journal, inspector, calls,
    setSettings: value => { settings = value; },
    setResponse: value => { response = value; },
  };
}

test('compares server details with the existing local journal without writing', async t => {
  const f = await fixture(t);
  await f.journal.claim(payment);
  const [file] = await fs.readdir(f.dir);
  const before = await fs.readFile(path.join(f.dir, file));
  assert.deepEqual(await f.inspector.inspect(identity),
    { transactionId: 'transaction-1', localRegistration: 'matches', amountCents: 5000, currency: 'SRD', localOutcome: 'not_recorded',
      localReportAttempt: 'not_attempted', localReportConfirmation: 'unconfirmed' });
  assert.deepEqual(f.calls, [identity]);
  assert.deepEqual(await fs.readFile(path.join(f.dir, file)), before);
  assert.deepEqual(await fs.readdir(f.dir), [file]);
});

test('does not confirm missing, mismatched or unconfigured local registrations', async t => {
  const f = await fixture(t);
  await assert.rejects(f.inspector.inspect(identity), /Geen lokale betaalopdracht/);
  await f.journal.claim(payment);
  f.setResponse({ ...job, amount_cents: 5100 });
  await assert.rejects(f.inspector.inspect(identity), /komt niet overeen/);
  f.setResponse(job);
  f.setSettings({ address: '192.168.1.51', port: '1234' });
  await assert.rejects(f.inspector.inspect(identity), /komt niet overeen/);
  const callCount = f.calls.length;
  f.setSettings(null);
  await assert.rejects(f.inspector.inspect(identity), /instellingen ontbreken/);
  assert.equal(f.calls.length, callCount);
});

test('identifies only a matching dispatch attempt without inferring a terminal result', async t => {
  const f = await fixture(t);
  await f.journal.claimDispatchAttempt(payment);
  const file = (await fs.readdir(f.dir)).find(name => name.endsWith('.dispatch-attempt'));
  const before = await fs.readFile(path.join(f.dir, file));
  assert.deepEqual(await f.inspector.inspect(identity), {
    transactionId: 'transaction-1', localRegistration: 'dispatch_attempt_only', amountCents: 5000, currency: 'SRD',
  });
  assert.deepEqual(await fs.readFile(path.join(f.dir, file)), before);
  f.setResponse({ ...job, amount_cents: 5100 });
  await assert.rejects(f.inspector.inspect(identity), /uitgiftepoging vereist controle/);
  f.setResponse(job);
  f.setSettings({ address: '192.168.1.51', port: '1234' });
  await assert.rejects(f.inspector.inspect(identity), /uitgiftepoging vereist controle/);
  f.setSettings({ address: '192.168.1.50', port: '1234' });
  await fs.writeFile(path.join(f.dir, file), 'damaged');
  await assert.rejects(f.inspector.inspect(identity), /lokale betaalopdracht vereist controle/);
});

test('checks a prepared invoice obligation marker without modifying the journal or contacting the terminal', async t => {
  const f = await fixture(t);
  const row = { ...job, invoice_id: payment.obligationId, state: 'coordinated_not_dispatchable', dispatch_allowed: false };
  let operations = [row];
  let lists = 0;
  const inspector = createLiveRecoveryInspector({
    journalDirectory: f.dir, safeStorage,
    registration: { listPreparedInvoices: async () => { lists++; return { operations, truncated: false }; } },
    terminalSettings: { load: async () => { throw new Error('terminal settings must not be read'); } },
  });
  const request = { invoice_id: 'invoice-1', transaction_id: 'transaction-1' };
  assert.deepEqual(await inspector.inspectPreparedInvoice(request),
    { invoiceId: 'invoice-1', transactionId: 'transaction-1', state: 'not_recorded' });
  assert.deepEqual(await fs.readdir(f.dir), []);
  await f.journal.claimDispatchAttempt(payment);
  const attempt = (await fs.readdir(f.dir)).find(name => name.endsWith('.dispatch-attempt'));
  await fs.unlink(path.join(f.dir, attempt));
  const [marker] = await fs.readdir(f.dir);
  const original = await fs.readFile(path.join(f.dir, marker));
  assert.deepEqual(await inspector.inspectPreparedInvoice(request),
    { invoiceId: 'invoice-1', transactionId: 'transaction-1', state: 'recorded' });
  assert.deepEqual(await fs.readdir(f.dir), [marker]);
  assert.deepEqual(await fs.readFile(path.join(f.dir, marker)), original);
  operations = [{ ...row, company_id: 'another-company' }];
  assert.equal((await inspector.inspectPreparedInvoice(request)).state, 'not_recorded');
  operations = [{ ...row, state: 'dispatched' }];
  await assert.rejects(inspector.inspectPreparedInvoice(request), /gewijzigd of niet beschikbaar/);
  operations = [{ ...row, transaction_id: 'another-transaction' }];
  await assert.rejects(inspector.inspectPreparedInvoice(request), /gewijzigd of niet beschikbaar/);
  operations = [row];
  await fs.writeFile(path.join(f.dir, marker), 'damaged');
  await assert.rejects(inspector.inspectPreparedInvoice(request), /vereist controle/);
  assert.equal(lists, 6);
});

test('rechecks the selected page using the original invoice and transaction references', async t => {
  const f = await fixture(t);
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  let receivedCursor;
  const row = { ...job, invoice_id: payment.obligationId, state: 'coordinated_not_dispatchable', dispatch_allowed: false };
  const inspector = createLiveRecoveryInspector({
    journalDirectory: f.dir, safeStorage,
    registration: { listPreparedInvoices: async after => { receivedCursor = after; return waiting; } },
  });
  const request = { invoice_id: 'invoice-1', transaction_id: 'transaction-1', after: 'a'.repeat(64) };
  const result = inspector.inspectPreparedInvoice(request);
  request.invoice_id = 'changed';
  request.transaction_id = 'changed';
  request.after = 'b'.repeat(64);
  release({ operations: [row], truncated: false, next_cursor: null });
  assert.deepEqual(await result, { invoiceId: 'invoice-1', transactionId: 'transaction-1', state: 'not_recorded' });
  assert.equal(receivedCursor, 'a'.repeat(64));
});

test('rejects a marker with mismatched obligation details rather than treating it as absent', async t => {
  const f = await fixture(t);
  await f.journal.claimDispatchAttempt(payment);
  const marker = (await fs.readdir(f.dir)).find(name => name.endsWith('.obligation-attempt'));
  await fs.writeFile(path.join(f.dir, marker), safeStorage.encryptString(JSON.stringify({
    version: 1, ...payment, obligationId: 'another-invoice',
  })));
  await assert.rejects(f.journal.checkObligation({
    companyId: payment.companyId, obligationKind: payment.obligationKind, obligationId: payment.obligationId,
  }), /verplichtingsblokkade vereist controle/);
});

test('finds an older transaction and dispatch attempt by obligation without changing them', async t => {
  for (const kind of ['transaction', 'dispatch']) {
    const f = await fixture(t);
    const oldPayment = { ...payment, transactionId: 'earlier-transaction', connectorId: 'earlier-connector' };
    if (kind === 'transaction') {
      await f.journal.claim(oldPayment);
    } else {
      const name = `${crypto.createHash('sha256').update(oldPayment.transactionId).digest('hex')}.bin.dispatch-attempt`;
      await fs.writeFile(path.join(f.dir, name), safeStorage.encryptString(JSON.stringify({ version: 1, ...oldPayment })));
    }
    const [file] = await fs.readdir(f.dir);
    const before = await fs.readFile(path.join(f.dir, file));
    const row = { ...job, invoice_id: payment.obligationId, state: 'coordinated_not_dispatchable', dispatch_allowed: false };
    const inspector = createLiveRecoveryInspector({
      journalDirectory: f.dir, safeStorage,
      registration: { listPreparedInvoices: async () => ({ operations: [row], truncated: false }) },
    });
    const request = { invoice_id: payment.obligationId, transaction_id: payment.transactionId };
    assert.deepEqual(await inspector.inspectPreparedInvoice(request),
      { invoiceId: request.invoice_id, transactionId: request.transaction_id, state: 'history_recorded' });
    assert.deepEqual(await fs.readdir(f.dir), [file]);
    assert.deepEqual(await fs.readFile(path.join(f.dir, file)), before);
    assert.deepEqual(await f.journal.checkObligation({
      companyId: 'other-company', obligationKind: 'invoice', obligationId: payment.obligationId,
    }), { state: 'not_recorded' });
    assert.deepEqual(await f.journal.checkObligation({
      companyId: payment.companyId, obligationKind: 'deposit', obligationId: payment.obligationId,
    }), { state: 'not_recorded' });
    await fs.writeFile(path.join(f.dir, file), 'damaged');
    await assert.rejects(inspector.inspectPreparedInvoice(request), /vereist controle/);
    await assert.rejects(f.journal.checkObligation({
      companyId: 'other-company', obligationKind: 'invoice', obligationId: payment.obligationId,
    }), /vereist controle/);
  }
});

test('does not create a missing journal directory for a local obligation inspection', async t => {
  const f = await fixture(t);
  const directory = path.join(f.dir, 'missing-journal');
  const journal = createTerminalJournal({ directory, safeStorage });
  assert.deepEqual(await journal.checkObligation({
    companyId: payment.companyId, obligationKind: payment.obligationKind, obligationId: payment.obligationId,
  }), { state: 'not_recorded' });
  await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
});

test('reports an orphaned journal record as needing review, not as absent', async t => {
  const f = await fixture(t);
  await f.journal.claim(payment);
  await f.journal.recordOutcome(payment, 'review');
  const primary = (await fs.readdir(f.dir)).find(name => name.endsWith('.bin'));
  await fs.unlink(path.join(f.dir, primary));
  await assert.rejects(f.journal.checkObligation({
    companyId: payment.companyId, obligationKind: payment.obligationKind, obligationId: payment.obligationId,
  }), /betaalhistorie is onvolledig/);
});

test('shows only an unverified local terminal report after comparing the same operation', async t => {
  const f = await fixture(t);
  await f.journal.claim(payment);
  await f.journal.recordOutcome(payment, 'unverified_terminal_success');
  assert.deepEqual(await f.inspector.inspect(identity), {
    transactionId: 'transaction-1', localRegistration: 'matches', amountCents: 5000, currency: 'SRD',
    localOutcome: 'unverified_terminal_success',
    localReportAttempt: 'not_attempted', localReportConfirmation: 'unconfirmed',
  });
});

test('rejects a changed terminal setting before confirming a comparison', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'surirent-pos-recovery-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await createTerminalJournal({ directory: dir, safeStorage }).claim(payment);
  let reads = 0;
  const inspector = createLiveRecoveryInspector({
    journalDirectory: dir, safeStorage,
    terminalSettings: { load: async () => ++reads === 1
      ? { address: '192.168.1.50', port: '1234' }
      : { address: '192.168.1.51', port: '1234' } },
    registration: { inspectPayment: async () => job },
  });
  await assert.rejects(inspector.inspect(identity), /gewijzigd tijdens de controle/);
});

async function reporterFixture(t, reportPayment) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'surirent-pos-recovery-report-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const journal = createTerminalJournal({ directory: dir, safeStorage });
  let serverJob = job;
  const options = {
    journalDirectory: dir, safeStorage,
    terminalSettings: { load: async () => ({ address: '192.168.1.50', port: '1234' }) },
    registration: { inspectPayment: async () => serverJob, reportPayment },
  };
  return { dir, journal, reporter: createLiveRecoveryReporter(options),
    restart: () => createLiveRecoveryReporter(options), setJob: value => { serverJob = value; } };
}

function acknowledgement(report) {
  return { ...job, state: report === 'unverified_terminal_pending' ? 'dispatched' : 'review',
    terminal_report: report };
}

test('reports only the locally recorded outcome after comparing the issued job', async t => {
  const reports = [];
  const f = await reporterFixture(t, async value => {
    reports.push(value);
    return acknowledgement(value.report);
  });
  await f.journal.claim(payment);
  await f.journal.recordOutcome(payment, 'unverified_terminal_success');
  assert.deepEqual(await f.reporter.report({ ...identity, report: 'review', amount_cents: 1 }, 'unverified_terminal_success'), {
    transactionId: 'transaction-1', report: 'unverified_terminal_success',
  });
  assert.deepEqual(reports, [{ ...identity, report: 'unverified_terminal_success' }]);
  assert.equal(await createTerminalJournal({ directory: f.dir, safeStorage }).reportConfirmationState(payment), 'confirmed');
  await assert.rejects(f.reporter.report(identity, 'unverified_terminal_success'), /al geprobeerd/);
  assert.equal(reports.length, 1);
});

test('does not report missing or mismatched local data', async t => {
  let calls = 0;
  const f = await reporterFixture(t, async () => { calls++; });
  await assert.rejects(f.reporter.report(identity, 'review'), /Geen lokale betaalopdracht/);
  await f.journal.claim(payment);
  await assert.rejects(f.reporter.report(identity, 'review'), /Geen lokale terminalmelding/);
  await f.journal.recordOutcome(payment, 'review');
  await assert.rejects(f.reporter.report(identity, 'unverified_terminal_success'), /melding is gewijzigd/);
  f.setJob({ ...job, amount_cents: 5001 });
  await assert.rejects(f.reporter.report(identity, 'review'), /komt niet overeen/);
  assert.equal(calls, 0);
});

test('does not retry an uncertain report or accept a mismatched acknowledgement', async t => {
  for (const response of [new Error('timeout'), { ...acknowledgement('review'), amount_cents: 1 }]) {
    let calls = 0;
    const f = await reporterFixture(t, async () => {
      calls++;
      if (response instanceof Error) throw response;
      return response;
    });
    await f.journal.claim(payment);
    await f.journal.recordOutcome(payment, 'review');
    await assert.rejects(f.reporter.report(identity, 'review'), /niet bevestigd/);
    assert.equal(await f.journal.reportConfirmationState(payment), 'unconfirmed');
    await assert.rejects(f.reporter.report(identity, 'review'), /al geprobeerd/);
    await assert.rejects(f.restart().report(identity, 'review'), /al geprobeerd/);
    assert.equal(calls, 1);
  }
});

test('a damaged or mismatched confirmation never becomes a confirmed status', async t => {
  const f = await reporterFixture(t, async value => acknowledgement(value.report));
  await f.journal.claim(payment);
  await f.journal.recordOutcome(payment, 'review');
  await f.journal.claimReportAttempt(payment, 'review');
  const filename = (await fs.readdir(f.dir)).find(name => name.endsWith('.bin'));
  const confirmation = path.join(f.dir, `${filename}.report-confirmation`);
  for (const value of ['', '{', JSON.stringify({ version: 1, ...payment, companyId: 'other', report: 'review' })]) {
    await fs.writeFile(confirmation, value);
    await assert.rejects(f.journal.reportConfirmationState(payment), /controle/);
    assert.equal(await f.journal.reportAttemptState(payment), 'attempted');
  }
});

test('an acknowledged report with a failed local confirmation is not retried', async t => {
  let calls = 0;
  let confirmation;
  const f = await reporterFixture(t, async value => {
    calls++;
    await fs.mkdir(confirmation);
    return acknowledgement(value.report);
  });
  await f.journal.claim(payment);
  await f.journal.recordOutcome(payment, 'review');
  const filename = (await fs.readdir(f.dir)).find(name => name.endsWith('.bin'));
  confirmation = path.join(f.dir, `${filename}.report-confirmation`);
  await assert.rejects(f.reporter.report(identity, 'review'), /niet veilig worden vastgelegd/);
  assert.equal(await f.journal.reportAttemptState(payment), 'attempted');
  await assert.rejects(f.restart().report(identity, 'review'));
  assert.equal(calls, 1);
});

test('persists the report reservation before sending and blocks another process', async t => {
  let calls = 0;
  let f;
  f = await reporterFixture(t, async () => {
    calls++;
    assert.equal(await f.journal.reportAttemptState(payment), 'attempted');
    await assert.rejects(f.restart().report(identity, 'review'), /al geprobeerd/);
    throw new Error('connection lost');
  });
  await f.journal.claim(payment);
  await f.journal.recordOutcome(payment, 'review');
  await assert.rejects(f.reporter.report(identity, 'review'), /niet bevestigd/);
  assert.equal(calls, 1);
  const inspector = createLiveRecoveryInspector({
    journalDirectory: f.dir, safeStorage,
    terminalSettings: { load: async () => ({ address: '192.168.1.50', port: '1234' }) },
    registration: { inspectPayment: async () => job },
  });
  assert.equal((await inspector.inspect(identity)).localReportAttempt, 'attempted');
});

test('treats a damaged report marker as an attempt instead of retrying', async t => {
  let calls = 0;
  const f = await reporterFixture(t, async () => { calls++; });
  await f.journal.claim(payment);
  await f.journal.recordOutcome(payment, 'review');
  const filename = (await fs.readdir(f.dir)).find(name => name.endsWith('.bin'));
  await fs.writeFile(path.join(f.dir, `${filename}.report-attempt`), '');
  await assert.rejects(f.restart().report(identity, 'review'), /al geprobeerd/);
  assert.equal(calls, 0);
});

test('lets only one of two reporter instances reserve the same attempt', async t => {
  let calls = 0;
  const f = await reporterFixture(t, async () => { calls++; return acknowledgement('review'); });
  await f.journal.claim(payment);
  await f.journal.recordOutcome(payment, 'review');
  const results = await Promise.allSettled([
    f.reporter.report(identity, 'review'), f.restart().report(identity, 'review'),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  assert.equal(calls, 1);
});

test('serializes explicit recovery reports and preserves pending as unverified', async t => {
  let finish;
  const waiting = new Promise(resolve => { finish = resolve; });
  let calls = 0;
  const f = await reporterFixture(t, async () => { calls++; return waiting; });
  await f.journal.claim(payment);
  await f.journal.recordOutcome(payment, 'unverified_terminal_pending');
  const first = f.reporter.report(identity, 'unverified_terminal_pending');
  await assert.rejects(f.reporter.report(identity, 'unverified_terminal_pending'), /bezig/);
  finish(acknowledgement('unverified_terminal_pending'));
  assert.deepEqual(await first, { transactionId: 'transaction-1', report: 'unverified_terminal_pending' });
  assert.equal(calls, 1);
});

async function followUpFixture(t, reportPayment) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'surirent-pos-follow-up-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const journal = createTerminalJournal({ directory: dir, safeStorage });
  let serverJob = { ...job, state: 'dispatched', terminal_report: 'unverified_terminal_pending' };
  let settings = { address: '192.168.1.50', port: '1234' };
  const options = {
    journalDirectory: dir, safeStorage,
    terminalSettings: { load: async () => settings },
    registration: { inspectPayment: async () => serverJob, reportPayment },
  };
  await journal.claim(payment);
  await journal.recordOutcome(payment, 'unverified_terminal_pending');
  await journal.claimReportAttempt(payment, 'unverified_terminal_pending');
  await journal.recordReportConfirmation(payment, 'unverified_terminal_pending');
  return {
    journal, reporter: createLiveFollowUpReporter(options), restart: () => createLiveFollowUpReporter(options),
    setJob: value => { serverJob = value; }, setSettings: value => { settings = value; },
  };
}

test('reports only an existing unverified follow-up and records its acknowledgement', async t => {
  const reports = [];
  const f = await followUpFixture(t, async value => {
    reports.push(value);
    return acknowledgement(value.report);
  });
  await f.journal.recordPendingFollowUp(payment, 'unverified_terminal_success');
  assert.deepEqual(await f.reporter.report(identity, 'unverified_terminal_success'), {
    transactionId: 'transaction-1', report: 'unverified_terminal_success',
  });
  assert.deepEqual(reports, [{ ...identity, report: 'unverified_terminal_success' }]);
  assert.deepEqual(await f.journal.pendingFollowUpState(payment), {
    outcome: 'unverified_terminal_success', attempt: 'attempted', confirmation: 'confirmed',
  });
  await assert.rejects(f.restart().report(identity, 'unverified_terminal_success'), /controle/);
  assert.equal(reports.length, 1);
});

test('rejects missing, mismatched and no longer pending follow-ups without reporting', async t => {
  let calls = 0;
  const f = await followUpFixture(t, async () => { calls++; });
  await assert.rejects(f.reporter.report(identity, 'review'), /controle/);
  await f.journal.recordPendingFollowUp(payment, 'review');
  await assert.rejects(f.reporter.report(identity, 'unverified_terminal_success'), /controle/);
  f.setJob({ ...job, state: 'review', terminal_report: 'review' });
  await assert.rejects(f.reporter.report(identity, 'review'), /controle/);
  f.setJob({ ...job, state: 'dispatched', terminal_report: 'unverified_terminal_pending', amount_cents: 5001 });
  await assert.rejects(f.reporter.report(identity, 'review'), /komt niet overeen/);
  f.setJob({ ...job, state: 'dispatched', terminal_report: 'unverified_terminal_pending' });
  f.setSettings({ address: '192.168.1.51', port: '1234' });
  await assert.rejects(f.reporter.report(identity, 'review'), /komt niet overeen/);
  assert.equal(calls, 0);
  assert.equal((await f.journal.pendingFollowUpState(payment)).attempt, 'not_attempted');
});

test('does not retry a follow-up after uncertain delivery or a mismatched acknowledgement', async t => {
  for (const response of [new Error('timeout'), { ...acknowledgement('review'), amount_cents: 1 }]) {
    let calls = 0;
    const f = await followUpFixture(t, async () => {
      calls++;
      if (response instanceof Error) throw response;
      return response;
    });
    await f.journal.recordPendingFollowUp(payment, 'review');
    await assert.rejects(f.reporter.report(identity, 'review'), /niet bevestigd/);
    assert.deepEqual(await f.journal.pendingFollowUpState(payment), {
      outcome: 'review', attempt: 'attempted', confirmation: 'unconfirmed',
    });
    await assert.rejects(f.restart().report(identity, 'review'), /controle/);
    assert.equal(calls, 1);
  }
});

test('only one reporter can reserve a follow-up attempt', async t => {
  let calls = 0;
  const f = await followUpFixture(t, async value => { calls++; return acknowledgement(value.report); });
  await f.journal.recordPendingFollowUp(payment, 'review');
  const results = await Promise.allSettled([
    f.reporter.report(identity, 'review'), f.restart().report(identity, 'review'),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  assert.equal(calls, 1);
});

test('does not send a follow-up if terminal settings change after reserving the attempt', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'surirent-pos-follow-up-settings-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const journal = createTerminalJournal({ directory: dir, safeStorage });
  await journal.claim(payment);
  await journal.recordOutcome(payment, 'unverified_terminal_pending');
  await journal.claimReportAttempt(payment, 'unverified_terminal_pending');
  await journal.recordReportConfirmation(payment, 'unverified_terminal_pending');
  await journal.recordPendingFollowUp(payment, 'review');
  let reads = 0;
  let calls = 0;
  const reporter = createLiveFollowUpReporter({
    journalDirectory: dir, safeStorage,
    terminalSettings: { load: async () => ({ address: ++reads <= 3 ? '192.168.1.50' : '192.168.1.51', port: '1234' }) },
    registration: {
      inspectPayment: async () => ({ ...job, state: 'dispatched', terminal_report: 'unverified_terminal_pending' }),
      reportPayment: async () => { calls++; },
    },
  });
  await assert.rejects(reporter.report(identity, 'review'), /gewijzigd/);
  assert.equal(calls, 0);
  assert.equal((await journal.pendingFollowUpState(payment)).attempt, 'attempted');
});

async function pendingCheckerFixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'surirent-pos-pending-status-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const journal = createTerminalJournal({ directory: dir, safeStorage });
  let settings = { address: '192.168.1.50', port: '1234' };
  let serverJob = { ...job, state: 'dispatched', terminal_report: 'unverified_terminal_pending' };
  let credentials = { clientId: 'client', secret: 'secret', authRequired: true };
  let response = { statusCode: 200, body: {
    transaction_id: payment.transactionId, status: 'SUCCESS',
    result: { transaction_id: payment.transactionId, status: 'SUCCESS', rsp_code: '0', amount: payment.amountCents },
  } };
  let closing = false;
  const requests = [];
  const pairingCalls = [];
  const checker = createLivePendingStatusChecker({
    journalDirectory: dir, safeStorage,
    terminalSettings: { load: async () => settings },
    terminalPairing: { readUnverifiedCredentials: async endpoint => { pairingCalls.push(endpoint); return credentials; } },
    registration: { inspectPayment: async () => serverJob },
    isClosing: () => closing,
    createTransport: ({ address, port }) => ({
      endpoint: `http://${address}:${port}`,
      request: async request => { requests.push(request); return response; },
    }),
  });
  await journal.claim(payment);
  await journal.recordOutcome(payment, 'unverified_terminal_pending');
  await journal.claimReportAttempt(payment, 'unverified_terminal_pending');
  await journal.recordReportConfirmation(payment, 'unverified_terminal_pending');
  return {
    journal, checker, requests, pairingCalls,
    setSettings: value => { settings = value; }, setJob: value => { serverJob = value; },
    setCredentials: value => { credentials = value; }, setResponse: value => { response = value; },
    setClosing: value => { closing = value; },
  };
}

const approvedSettings = { address: '192.168.1.50', port: '1234' };

test('checks only the existing pending transaction and stores its unverified result locally', async t => {
  const f = await pendingCheckerFixture(t);
  assert.deepEqual(await f.checker.check(identity, approvedSettings), {
    transactionId: 'transaction-1', report: 'unverified_terminal_success',
  });
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].method, 'GET');
  assert.equal(f.requests[0].path, '/transaction/transaction-1/status');
  assert.deepEqual(f.pairingCalls, [payment.terminalEndpoint]);
  assert.deepEqual(await f.journal.pendingFollowUpState(payment), {
    outcome: 'unverified_terminal_success', attempt: 'not_attempted', confirmation: 'unconfirmed',
  });
  await assert.rejects(f.checker.check(identity, approvedSettings), /vereist handmatige controle/);
  assert.equal(f.requests.length, 1);
});

test('allows an explicit later status check when the terminal still reports pending', async t => {
  const f = await pendingCheckerFixture(t);
  f.setResponse({ statusCode: 200, body: { transaction_id: payment.transactionId, status: 'PENDING' } });
  assert.equal((await f.checker.check(identity, approvedSettings)).report, 'unverified_terminal_pending');
  assert.equal(await f.journal.pendingFollowUpState(payment), undefined);
  assert.equal((await f.checker.check(identity, approvedSettings)).report, 'unverified_terminal_pending');
  assert.equal(f.requests.length, 2);
});

test('does not contact the terminal when identity, pending status, pairing or approved address do not match', async t => {
  const f = await pendingCheckerFixture(t);
  f.setJob({ ...job, state: 'review', terminal_report: 'review' });
  await assert.rejects(f.checker.check(identity, approvedSettings), /vereist handmatige controle/);
  f.setJob({ ...job, state: 'dispatched', terminal_report: 'unverified_terminal_pending', amount_cents: 5001 });
  await assert.rejects(f.checker.check(identity, approvedSettings), /komt niet overeen/);
  f.setJob({ ...job, state: 'dispatched', terminal_report: 'unverified_terminal_pending' });
  f.setCredentials(null);
  await assert.rejects(f.checker.check(identity, approvedSettings), /terminalregistratie ontbreekt/);
  f.setCredentials({ clientId: 'client', secret: 'secret' });
  f.setSettings({ address: '192.168.1.51', port: '1234' });
  await assert.rejects(f.checker.check(identity, approvedSettings), /instellingen zijn gewijzigd/);
  f.setSettings(approvedSettings);
  f.setClosing(true);
  await assert.rejects(f.checker.check(identity, approvedSettings), /afgesloten/);
  assert.equal(f.requests.length, 0);
});

test('rejects terminal settings changed during a status request without persisting an outcome', async t => {
  const f = await pendingCheckerFixture(t);
  const changed = { address: '192.168.1.51', port: '1234' };
  const originalPush = f.requests.push.bind(f.requests);
  f.requests.push = value => { f.setSettings(changed); return originalPush(value); };
  await assert.rejects(f.checker.check(identity, approvedSettings), /uitkomst is onzeker/);
  assert.equal(f.requests.length, 1);
  assert.equal(await f.journal.pendingFollowUpState(payment), undefined);
});
