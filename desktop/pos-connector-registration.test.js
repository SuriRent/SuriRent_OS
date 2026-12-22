'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createConnectorRegistration, createLiveConnectorRegistration } = require('./pos-connector-registration');
const { createLiveSetupController } = require('./pos-live-setup-controller');
const { createTerminalWorker } = require('./pos-terminal-worker');
const { createLivePresence } = require('./pos-live-presence');
const { createCloudDiagnostics } = require('./pos-cloud-diagnostics');

const id = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
const enrollmentToken = 'a'.repeat(43);
const deviceToken = 'b'.repeat(43);

function fakeSafeStorage() {
  const key = crypto.randomBytes(32);
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString(value) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
    },
    decryptString(value) {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
      decipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
}

async function temporaryCredentials(run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'surirent-pos-test-'));
  const file = path.join(dir, 'connector.bin');
  try { await run(file); }
  finally {
    try { await fs.unlink(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await fs.rmdir(dir);
  }
}

test('setup status reflects real interrupted and unreadable local registrations without additional requests', async () => {
  await temporaryCredentials(async credentialFile => {
    let requests = 0;
    const registration = createLiveConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage: fakeSafeStorage(),
      fetchImpl: async () => { requests++; throw new Error('simulated timeout'); },
    });
    const controller = createLiveSetupController({
      registration,
      credentialExists: async () => {
        try { await fs.access(credentialFile); return true; }
        catch (error) { if (error.code === 'ENOENT') return false; throw error; }
      },
    });
    assert.equal((await controller.status()).registrationState, 'absent');
    await assert.rejects(controller.enroll(id, enrollmentToken), /niet afgerond/);
    assert.equal((await controller.status()).registrationState, 'incomplete');
    await fs.writeFile(credentialFile, 'corrupted');
    assert.equal((await controller.status()).registrationState, 'unreadable');
    assert.equal(requests, 1);
  });
});

test('registers live credentials only over HTTPS and keeps them separate from simulation', async () => {
  await temporaryCredentials(async credentialFile => {
    const calls = [];
    const safeStorage = fakeSafeStorage();
    assert.throws(() => createLiveConnectorRegistration({
      appOrigin: 'http://127.0.0.1:18002', allowLocalHttp: true, credentialFile, safeStorage,
    }), /beveiligd/);
    const registration = createLiveConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage,
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        return { ok: true, json: async () => url.endsWith('/enroll')
          ? { id, device_token: deviceToken, mode: 'live' } : { id, status: 'connected', mode: 'live' } };
      },
    });
    assert.deepEqual(Object.keys(registration).sort(), ['dispatchPayment', 'enroll', 'heartbeat', 'inspectPayment', 'listPreparedInvoices', 'listRecoveryCandidates', 'localIdentity', 'nextAuthorization', 'releaseLocal', 'reportPayment']);
    assert.deepEqual(await registration.enroll(id, enrollmentToken), { id });
    assert.equal(calls[0].url, `https://example.test/api/pos-live-connectors/${id}/enroll`);
    assert.equal(calls[0].options.headers.Authorization, `Bearer ${enrollmentToken}`);
    assert.equal(calls[0].options.redirect, 'error');
    assert.ok(calls[0].options.signal instanceof AbortSignal);
    const saved = await fs.readFile(credentialFile);
    assert.equal(saved.includes(Buffer.from(deviceToken)), false);
    assert.equal(saved.includes(Buffer.from(enrollmentToken)), false);
    assert.deepEqual(await registration.localIdentity(), { id, incomplete: false });
    assert.deepEqual(await registration.heartbeat(), { id, status: 'connected' });
    assert.equal(calls[1].url, `https://example.test/api/pos-live-connectors/${id}/heartbeat`);
    assert.equal(calls[1].options.headers.Authorization, `Bearer ${deviceToken}`);
    assert.equal(calls[1].options.redirect, 'error');
    await assert.rejects(registration.heartbeat('different-connector'), /registratie is gewijzigd/);
    assert.equal(calls.length, 2);

    const simulation = createConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage,
      fetchImpl: async () => { throw new Error('must not send'); },
    });
    await assert.rejects(simulation.heartbeat(), /registratie vereist controle/);
    assert.equal(calls.length, 2);
  });
});

test('classifies temporary heartbeat failures without retrying an invalid registration', async () => {
  await temporaryCredentials(async credentialFile => {
    let response = { ok: true, json: async () => ({ id, device_token: deviceToken, mode: 'live' }) };
    const registration = createLiveConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage: fakeSafeStorage(),
      fetchImpl: async () => {
        if (response instanceof Error) throw response;
        return response;
      },
    });
    await registration.enroll(id, enrollmentToken);
    response = new Error('network timeout');
    await assert.rejects(registration.heartbeat(), { code: 'POS_CLOUD_TEMPORARY' });
    for (const status of [408, 429, 500, 502, 503, 504]) {
      response = { ok: false, status };
      await assert.rejects(registration.heartbeat(), { code: 'POS_CLOUD_TEMPORARY', cloudStatus: status });
    }
    response = { ok: false, status: 401 };
    await assert.rejects(registration.heartbeat(), error => error.code !== 'POS_CLOUD_TEMPORARY' && error.cloudStatus === 401);
  });
});

test('records a real registration network failure and recovery without recording credentials', { timeout: 5000 }, async () => {
  await temporaryCredentials(async credentialFile => {
    let offline = false;
    let tick;
    let scheduled;
    const logFile = path.join(path.dirname(credentialFile), 'cloud-diagnose.log');
    const registration = createLiveConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage: fakeSafeStorage(),
      fetchImpl: async url => {
        if (url.endsWith('/enroll')) return {
          ok: true, json: async () => ({ id, device_token: deviceToken, mode: 'live' }),
        };
        if (offline) throw new TypeError('secret', { cause: Object.assign(new Error('secret'), { code: 'ENOTFOUND' }) });
        return { ok: true, json: async () => ({ id, status: 'connected', mode: 'live' }) };
      },
    });
    const presence = createLivePresence({
      registration, onDiagnostic: createCloudDiagnostics(logFile),
      setTimer: callback => {
        tick = callback;
        if (scheduled) { scheduled(); scheduled = undefined; }
        return 1;
      },
      clearTimer: () => { tick = undefined; },
    });
    const advance = () => new Promise(resolve => { scheduled = resolve; tick(); });
    try {
      await registration.enroll(id, enrollmentToken);
      await presence.start();
      offline = true;
      await advance();
      assert.equal(presence.status().phase, 'reconnecting');
      offline = false;
      await advance();
      assert.equal(presence.status().phase, 'connected');
      await presence.stop();
      const content = await fs.readFile(logFile, 'utf8');
      const events = content.trim().split('\n').map(JSON.parse);
      assert.deepEqual(events.map(event => event.event), ['started', 'failed', 'recovered', 'stopped']);
      assert.equal(events[1].reason, 'ENOTFOUND');
      assert.equal(content.includes(deviceToken), false);
      assert.equal(content.includes(enrollmentToken), false);
      assert.doesNotMatch(content, /secret|example\.test/);
    } finally {
      await presence.stop();
      await fs.rm(logFile, { force: true });
    }
  });
});

test('retrieves only a valid authorized invoice for this connector without dispatching', async () => {
  await temporaryCredentials(async credentialFile => {
    const calls = [];
    const row = {
      company_id: 'company', connector_id: id, obligation_kind: 'invoice', obligation_id: 'invoice-1',
      transaction_id: 'transaction-1', amount_cents: 1025, currency: 'SRD',
      authorization_expires_at: '2026-01-01T00:02:00+00:00',
    };
    let payload = { blocked: false, operation: row };
    const registration = createLiveConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage: fakeSafeStorage(),
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        return { ok: true, json: async () => url.endsWith('/enroll')
          ? { id, device_token: deviceToken, mode: 'live' } : payload };
      },
    });
    await registration.enroll(id, enrollmentToken);
    assert.deepEqual(await registration.nextAuthorization(), payload);
    assert.equal(calls[1].url, `https://example.test/api/pos-live-connectors/${id}/operations/next-authorization`);
    assert.equal(calls[1].options.headers.Authorization, `Bearer ${deviceToken}`);
    for (const changes of [
      { connector_id: 'other' }, { obligation_kind: 'other' }, { transaction_id: '../other' },
      { amount_cents: 0 }, { currency: 'XXX' }, { authorization_expires_at: 'invalid' },
    ]) {
      payload = { blocked: false, operation: { ...row, ...changes } };
      await assert.rejects(registration.nextAuthorization(), /niet bevestigd/);
    }
    payload = { blocked: true, operation: row };
    await assert.rejects(registration.nextAuthorization(), /niet bevestigd/);
    payload = { blocked: true, operation: null };
    assert.deepEqual(await registration.nextAuthorization(), payload);
    payload = { blocked: false, operation: null };
    assert.deepEqual(await registration.nextAuthorization(), payload);
    assert.ok(calls.every(call => !call.url.endsWith('/dispatch')));
  });
});

test('reads only non-dispatchable prepared invoices for the registered connector', async () => {
  await temporaryCredentials(async credentialFile => {
    const calls = [];
    const row = {
      company_id: 'company', connector_id: id, invoice_id: 'invoice-1', tenant_id: 'tenant-1',
      transaction_id: 'transaction-1', amount_cents: 1025, currency: 'SRD',
      state: 'coordinated_not_dispatchable', dispatch_allowed: false,
    };
    let payload = { operations: [row], truncated: false };
    const registration = createLiveConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage: fakeSafeStorage(),
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        return { ok: true, json: async () => url.endsWith('/enroll')
          ? { id, device_token: deviceToken, mode: 'live' } : payload };
      },
    });
    await registration.enroll(id, enrollmentToken);
    assert.deepEqual(await registration.listPreparedInvoices(), { ...payload, next_cursor: null });
    assert.equal(calls[1].url, `https://example.test/api/pos-live-connectors/${id}/operations/prepared-invoices`);
    assert.equal(calls[1].options.headers.Authorization, `Bearer ${deviceToken}`);
    for (const changes of [
      { connector_id: 'other' }, { state: 'queued' }, { dispatch_allowed: true },
      { amount_cents: 0 }, { currency: 'XXX' }, { transaction_id: '../other' },
    ]) {
      payload = { operations: [{ ...row, ...changes }], truncated: false };
      await assert.rejects(registration.listPreparedInvoices(), /niet bevestigd/);
    }
    payload = { operations: [row, row], truncated: false };
    await assert.rejects(registration.listPreparedInvoices(), /niet bevestigd/);
    payload = { operations: [row], truncated: true };
    await assert.rejects(registration.listPreparedInvoices(), /niet bevestigd/);
    const rows = Array.from({ length: 50 }, (_, index) => ({
      ...row, invoice_id: `invoice-${index}`, transaction_id: `transaction-${index}`,
    }));
    payload = { operations: rows, truncated: true, next_cursor: 'b'.repeat(64) };
    const page = await registration.listPreparedInvoices('a'.repeat(64));
    assert.equal(page.next_cursor, 'b'.repeat(64));
    assert.match(calls.at(-1).url, new RegExp(`\\?after=${'a'.repeat(64)}$`));
    payload.next_cursor = 'a'.repeat(64);
    await assert.rejects(registration.listPreparedInvoices('a'.repeat(64)), /niet bevestigd/);
    delete payload.next_cursor;
    await assert.rejects(registration.listPreparedInvoices('a'.repeat(64)), /niet bevestigd/);
    assert.equal((await registration.listPreparedInvoices()).next_cursor, null);
    await assert.rejects(registration.listPreparedInvoices('../invalid'), /niet bevestigd/);
  });
});

test('prepares an authenticated one-time dispatch request and validates the exact response', async () => {
  await temporaryCredentials(async credentialFile => {
    const calls = [];
    const identity = {
      company_id: 'company', connector_id: id, obligation_kind: 'invoice',
      obligation_id: 'invoice-1', transaction_id: 'txn-1', expected_amount_cents: 1025, expected_currency: 'SRD',
    };
    const job = {
      company_id: 'company', connector_id: id, obligation_kind: 'invoice', obligation_id: 'invoice-1',
      transaction_id: 'txn-1', amount_cents: 1025, currency: 'SRD', mode: 'live', state: 'dispatched',
    };
    let payload = { ...job, ignored: 'not returned' };
    let failure = false;
    const registration = createLiveConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage: fakeSafeStorage(),
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        if (url.endsWith('/enroll')) return { ok: true, json: async () => ({ id, device_token: deviceToken, mode: 'live' }) };
        if (failure) throw new Error('simulated timeout');
        return { ok: true, json: async () => payload };
      },
    });
    await registration.enroll(id, enrollmentToken);
    assert.deepEqual(await registration.dispatchPayment(identity), job);
    assert.equal(calls[1].url, `https://example.test/api/pos-live-connectors/${id}/operations/dispatch`);
    assert.equal(calls[1].options.headers.Authorization, `Bearer ${deviceToken}`);
    assert.equal(calls[1].options.redirect, 'error');
    assert.deepEqual(JSON.parse(calls[1].options.body), {
      obligation_kind: 'invoice', obligation_id: 'invoice-1', transaction_id: 'txn-1',
      expected_amount_cents: 1025, expected_currency: 'SRD',
    });

    for (const changes of [
      { company_id: 'other' }, { connector_id: 'other' }, { transaction_id: 'other' },
      { state: 'queued' }, { mode: 'simulation' }, { amount_cents: 1026 }, { currency: 'USD' },
      { terminal_report: 'unverified_terminal_success' },
    ]) {
      payload = { ...job, ...changes };
      const before = calls.length;
      await assert.rejects(registration.dispatchPayment(identity), /uitgifte is niet bevestigd/);
      assert.equal(calls.length, before + 1);
    }
    for (const changes of [
      { expected_amount_cents: undefined }, { expected_amount_cents: true },
      { expected_currency: 'XXX' }, { transaction_id: '../other' }, { connector_id: id.replace('a', 'b') },
    ]) {
      const before = calls.length;
      await assert.rejects(registration.dispatchPayment({ ...identity, ...changes }));
      assert.equal(calls.length, before);
    }
    failure = true;
    const before = calls.length;
    await assert.rejects(registration.dispatchPayment(identity), /controleer de bestaande opdracht/i);
    assert.equal(calls.length, before + 1);
  });
});

test('uses the original dispatch details if the caller changes its request during the exchange', async () => {
  await temporaryCredentials(async credentialFile => {
    let release;
    let dispatched;
    const gate = new Promise(resolve => { release = resolve; });
    const identity = {
      company_id: 'company', connector_id: id, obligation_kind: 'invoice',
      obligation_id: 'invoice-1', transaction_id: 'txn-1', expected_amount_cents: 1025, expected_currency: 'SRD',
    };
    const registration = createLiveConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage: fakeSafeStorage(),
      fetchImpl: async (url, options) => {
        if (url.endsWith('/enroll')) return { ok: true, json: async () => ({ id, device_token: deviceToken, mode: 'live' }) };
        dispatched = JSON.parse(options.body);
        await gate;
        return { ok: true, json: async () => ({
          company_id: 'company', connector_id: id, obligation_kind: 'invoice', obligation_id: 'invoice-1',
          transaction_id: 'txn-1', amount_cents: 2000, currency: 'SRD', mode: 'live', state: 'dispatched',
        }) };
      },
    });
    await registration.enroll(id, enrollmentToken);
    const action = registration.dispatchPayment(identity);
    identity.expected_amount_cents = 2000;
    release();
    await assert.rejects(action, /uitgifte is niet bevestigd/);
    assert.equal(dispatched.expected_amount_cents, 1025);
  });
});

test('rejects a dispatch acknowledgement if the local registration changed while waiting', async () => {
  await temporaryCredentials(async credentialFile => {
    let release;
    let notify;
    const sent = new Promise(resolve => { notify = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const identity = {
      company_id: 'company', connector_id: id, obligation_kind: 'invoice',
      obligation_id: 'invoice-1', transaction_id: 'txn-1', expected_amount_cents: 1025, expected_currency: 'SRD',
    };
    const registration = createLiveConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage: fakeSafeStorage(),
      fetchImpl: async url => {
        if (url.endsWith('/enroll')) return { ok: true, json: async () => ({ id, device_token: deviceToken, mode: 'live' }) };
        notify();
        await gate;
        return { ok: true, json: async () => ({
          company_id: 'company', connector_id: id, obligation_kind: 'invoice', obligation_id: 'invoice-1',
          transaction_id: 'txn-1', amount_cents: 1025, currency: 'SRD', mode: 'live', state: 'dispatched',
        }) };
      },
    });
    await registration.enroll(id, enrollmentToken);
    const action = registration.dispatchPayment(identity);
    await sent;
    await fs.writeFile(credentialFile, 'changed');
    release();
    await assert.rejects(action, /uitgifte is niet bevestigd/);
  });
});

test('connects the prepared dispatch gateway to the worker without accepting a mismatched job', async () => {
  await temporaryCredentials(async credentialFile => {
    const calls = [];
    const job = {
      company_id: 'company', connector_id: id, obligation_kind: 'invoice', obligation_id: 'invoice-1',
      transaction_id: 'txn-1', amount_cents: 1025, currency: 'SRD', mode: 'live', state: 'dispatched',
    };
    const request = {
      obligation_kind: job.obligation_kind, obligation_id: job.obligation_id, transaction_id: job.transaction_id,
      amount_cents: job.amount_cents, currency: job.currency,
    };
    let responseJob = { ...job, amount_cents: 1026 };
    const registration = createLiveConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage: fakeSafeStorage(),
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        if (url.endsWith('/enroll')) return { ok: true, json: async () => ({ id, device_token: deviceToken, mode: 'live' }) };
        if (url.endsWith('/operations/dispatch')) return { ok: true, json: async () => responseJob };
        if (url.endsWith('/operations/report')) return { ok: true, json: async () => ({
          ...responseJob, state: 'review', terminal_report: 'unverified_terminal_success',
        }) };
        throw new Error('unexpected request');
      },
    });
    await registration.enroll(id, enrollmentToken);
    let terminalCalls = 0;
    const terminal = {
      claimDispatchAttempt: async () => {},
      startSale: async () => { terminalCalls++; return { state: 'unverified_terminal_success' }; },
      claimReportAttempt: async () => {},
      recordReportConfirmation: async () => {},
    };
    const worker = () => createTerminalWorker({
      companyId: 'company', connectorId: id, gateway: registration, terminal,
    });
    await assert.rejects(worker().executeOnce(request), /uitgifte is niet bevestigd/);
    assert.equal(terminalCalls, 0);
    assert.equal(calls.length, 2);

    responseJob = { ...job, transaction_id: 'txn-2' };
    assert.deepEqual(await worker().executeOnce({ ...request, transaction_id: 'txn-2' }), {
      transactionId: 'txn-2', report: 'unverified_terminal_success',
    });
    assert.equal(terminalCalls, 1);
    assert.deepEqual(calls.slice(2).map(call => new URL(call.url).pathname.split('/').pop()), ['dispatch', 'report']);
  });
});

test('acknowledges a connection-only request without contacting a terminal or starting a payment', async () => {
  await temporaryCredentials(async credentialFile => {
    const probeId = 'c0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
    const calls = [];
    let responseId = probeId;
    const registration = createLiveConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage: fakeSafeStorage(),
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        if (url.endsWith('/enroll')) return { ok: true, json: async () => ({ id, device_token: deviceToken, mode: 'live' }) };
        if (url.endsWith('/heartbeat')) return { ok: true, json: async () => ({
          id, mode: 'live', status: 'connected', probe_id: probeId,
        }) };
        return { ok: true, json: async () => ({ id: responseId, mode: 'live', status: 'received' }) };
      },
    });
    await registration.enroll(id, enrollmentToken);
    assert.deepEqual(await registration.heartbeat(id), { id, status: 'connected' });
    assert.equal(calls.length, 3);
    assert.equal(calls[2].url, `https://example.test/api/pos-live-connectors/${id}/connection-probe/ack`);
    assert.deepEqual(JSON.parse(calls[2].options.body), { probe_id: probeId });
    assert.equal(calls[2].options.headers.Authorization, `Bearer ${deviceToken}`);
    responseId = 'different';
    await assert.rejects(registration.heartbeat(id), /verbindingstest is niet bevestigd/);
    assert.equal(calls.length, 5);
  });
});

test('reports only an unverified outcome to the scoped connector without retrying', async () => {
  await temporaryCredentials(async credentialFile => {
    const calls = [];
    const identity = {
      company_id: 'company', connector_id: id, obligation_kind: 'invoice',
      obligation_id: 'invoice-1', transaction_id: 'txn-1', report: 'unverified_terminal_success',
    };
    const job = { ...identity, mode: 'live', state: 'review', amount_cents: 1025, currency: 'SRD',
      terminal_report: identity.report };
    delete job.report;
    let response = { ...job, secret: 'must-not-return' };
    let unavailable = false;
    const safeStorage = fakeSafeStorage();
    const live = createLiveConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage,
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        if (url.endsWith('/enroll')) return { ok: true, json: async () => ({ id, device_token: deviceToken, mode: 'live' }) };
        if (unavailable) throw new Error('simulated timeout');
        return { ok: true, json: async () => response };
      },
    });
    await live.enroll(id, enrollmentToken);
    const mutable = { ...identity };
    const reported = live.reportPayment(mutable);
    mutable.transaction_id = 'different';
    assert.deepEqual(await reported, job);
    assert.equal(calls[1].url, `https://example.test/api/pos-live-connectors/${id}/operations/report`);
    assert.equal(calls[1].options.headers.Authorization, `Bearer ${deviceToken}`);
    assert.equal(calls[1].options.redirect, 'error');
    assert.ok(calls[1].options.signal instanceof AbortSignal);
    assert.deepEqual(JSON.parse(calls[1].options.body), {
      obligation_kind: 'invoice', obligation_id: 'invoice-1', transaction_id: 'txn-1',
      report: 'unverified_terminal_success',
    });
    for (const change of [
      { company_id: 'other' }, { connector_id: 'other' }, { transaction_id: 'other' },
      { terminal_report: 'review' }, { state: 'approved' }, { mode: 'simulation' }, { amount_cents: 0 },
    ]) {
      response = { ...job, ...change };
      await assert.rejects(live.reportPayment(identity), /niet bevestigd/);
    }
    response = { ...job, state: 'dispatched', terminal_report: 'unverified_terminal_pending' };
    assert.deepEqual(await live.reportPayment({ ...identity, report: 'unverified_terminal_pending' }), response);
    const count = calls.length;
    for (const change of [{ report: 'success' }, { transaction_id: 'invalid/id' }, { connector_id: 'other' }]) {
      await assert.rejects(live.reportPayment({ ...identity, ...change }), /ongeldige|connector-ID/);
    }
    assert.equal(calls.length, count);
    unavailable = true;
    await assert.rejects(live.reportPayment(identity), /niet bevestigd/);
    assert.equal(calls.length, count + 1);
    const simulation = createConnectorRegistration({ appOrigin: 'https://example.test', credentialFile, safeStorage });
    assert.equal(simulation.reportPayment, undefined);
  });
});

test('lists only validated recovery candidates for the enrolled live connector', async () => {
  await temporaryCredentials(async credentialFile => {
    const calls = [];
    const row = {
      company_id: 'company', connector_id: id, obligation_kind: 'invoice',
      obligation_id: 'invoice-1', transaction_id: 'txn-1', state: 'review',
    };
    let response = { operations: [{ ...row, secret: 'must-not-return' }], truncated: false };
    let unavailable = false;
    const live = createLiveConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage: fakeSafeStorage(),
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        if (url.endsWith('/enroll')) return { ok: true, json: async () => ({ id, device_token: deviceToken, mode: 'live' }) };
        if (unavailable) return { ok: false };
        return { ok: true, json: async () => response };
      },
    });
    await live.enroll(id, enrollmentToken);
    assert.deepEqual(await live.listRecoveryCandidates(), { operations: [row], truncated: false });
    assert.equal(calls[1].url, `https://example.test/api/pos-live-connectors/${id}/operations/recovery-candidates`);
    assert.equal(calls[1].options.headers.Authorization, `Bearer ${deviceToken}`);
    assert.equal(calls[1].options.method, 'POST');
    assert.equal(calls[1].options.body, undefined);
    assert.equal(calls[1].options.redirect, 'error');
    assert.ok(calls[1].options.signal instanceof AbortSignal);
    for (const invalid of [
      null, { operations: null, truncated: false }, { operations: [], truncated: 'false' },
      { operations: [row], truncated: true }, { operations: Array(51).fill(row), truncated: true },
      { operations: [{ ...row, connector_id: 'other' }], truncated: false },
      { operations: [{ ...row, transaction_id: 'bad/id' }], truncated: false },
      { operations: [{ ...row, state: 'queued' }], truncated: false },
      { operations: [row, { ...row, company_id: 'other', obligation_id: 'other', transaction_id: 'txn-2' }], truncated: false },
      { operations: [row, { ...row, obligation_id: 'other' }], truncated: false },
      { operations: [row, { ...row, transaction_id: 'txn-2' }], truncated: false },
    ]) {
      response = invalid;
      await assert.rejects(live.listRecoveryCandidates(), /niet bevestigd/);
    }
    response = { operations: [], truncated: false };
    assert.deepEqual(await live.listRecoveryCandidates(), response);
    response = {
      operations: Array.from({ length: 50 }, (_, index) => ({
        ...row, obligation_id: `invoice-${index}`, transaction_id: `txn-${index}`,
      })),
      truncated: true,
    };
    assert.deepEqual(await live.listRecoveryCandidates(), response);
    unavailable = true;
    const previousCalls = calls.length;
    await assert.rejects(live.listRecoveryCandidates(), /niet bevestigd/);
    assert.equal(calls.length, previousCalls + 1);
    const simulation = createConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage: fakeSafeStorage(),
    });
    assert.equal(simulation.listRecoveryCandidates, undefined);
  });
});

test('inspects an existing live operation using only HTTPS and scoped credentials', async () => {
  await temporaryCredentials(async credentialFile => {
    const calls = [];
    const identity = {
      company_id: 'company', connector_id: id, obligation_kind: 'invoice',
      obligation_id: 'invoice-1', transaction_id: 'txn-1',
    };
    const job = { ...identity, mode: 'live', state: 'review', amount_cents: 1025, currency: 'SRD' };
    let response = { ...job, terminal_report: 'unverified_terminal_success', secret: 'must-not-return' };
    const live = createLiveConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage: fakeSafeStorage(),
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        if (url.endsWith('/enroll')) return { ok: true, json: async () => ({ id, device_token: deviceToken, mode: 'live' }) };
        return { ok: true, json: async () => response };
      },
    });
    await live.enroll(id, enrollmentToken);
    const expected = { ...job, terminal_report: 'unverified_terminal_success' };
    assert.deepEqual(await live.inspectPayment(identity), expected);
    assert.equal(calls[1].url, `https://example.test/api/pos-live-connectors/${id}/operations/inspect`);
    assert.equal(calls[1].options.headers.Authorization, `Bearer ${deviceToken}`);
    assert.equal(calls[1].options.redirect, 'error');
    assert.ok(calls[1].options.signal instanceof AbortSignal);
    assert.deepEqual(JSON.parse(calls[1].options.body), {
      obligation_kind: 'invoice', obligation_id: 'invoice-1', transaction_id: 'txn-1',
    });
    const mutable = { ...identity };
    const inspection = live.inspectPayment(mutable);
    mutable.transaction_id = 'different';
    assert.deepEqual(await inspection, expected);
    for (const changes of [
      { company_id: 'other' }, { connector_id: 'other' }, { transaction_id: 'other' },
      { mode: 'simulation' }, { state: 'queued' }, { amount_cents: 0 }, { terminal_report: 'unknown' },
    ]) {
      response = { ...job, ...changes };
      await assert.rejects(live.inspectPayment(identity), /status is niet bevestigd/);
    }
    const count = calls.length;
    await assert.rejects(live.inspectPayment({ ...identity, connector_id: 'c0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11' }), /komt niet overeen/);
    assert.equal(calls.length, count);
    assert.deepEqual(await live.localIdentity(), { id, incomplete: false });
  });
});

test('requires a matching live heartbeat acknowledgement and preserves credentials on failure', async () => {
  await temporaryCredentials(async credentialFile => {
    let acknowledgement = { status: 'connected', mode: 'simulation', id };
    let calls = 0;
    const live = createLiveConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage: fakeSafeStorage(),
      fetchImpl: async url => {
        calls++;
        if (url.endsWith('/enroll')) return { ok: true, json: async () => ({ id, device_token: deviceToken, mode: 'live' }) };
        return { ok: true, json: async () => acknowledgement };
      },
    });
    await live.enroll(id, enrollmentToken);
    await assert.rejects(live.heartbeat(), /status is niet bevestigd/);
    acknowledgement = { status: 'connected', mode: 'live', id: 'c0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11' };
    await assert.rejects(live.heartbeat(), /status is niet bevestigd/);
    assert.deepEqual(await live.localIdentity(), { id, incomplete: false });
    assert.equal(calls, 3);
  });
});

test('only releases the matching live registration after explicit server confirmation', async () => {
  await temporaryCredentials(async credentialFile => {
    let response = { status: 'release_approved', mode: 'simulation', id };
    let calls = 0;
    const live = createLiveConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage: fakeSafeStorage(),
      fetchImpl: async (url, options) => {
        calls++;
        if (url.endsWith('/enroll')) return { ok: true, json: async () => ({ id, device_token: deviceToken, mode: 'live' }) };
        assert.equal(url, `https://example.test/api/pos-live-connectors/${id}/release-local`);
        assert.equal(options.headers.Authorization, `Bearer ${enrollmentToken}`);
        return { ok: true, json: async () => response };
      },
    });
    await live.enroll(id, enrollmentToken);
    await assert.rejects(live.releaseLocal('c0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', enrollmentToken), /komt niet overeen/);
    assert.equal(calls, 1);
    await assert.rejects(live.releaseLocal(id, enrollmentToken), /niet bevestigd/);
    await fs.access(credentialFile);
    response = { status: 'release_approved', mode: 'live', id: 'c0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11' };
    await assert.rejects(live.releaseLocal(id, enrollmentToken), /niet bevestigd/);
    await fs.access(credentialFile);
    response = { status: 'release_approved', mode: 'live', id };
    assert.deepEqual(await live.releaseLocal(id, enrollmentToken), { status: 'released' });
    await assert.rejects(fs.access(credentialFile), { code: 'ENOENT' });
  });
  await temporaryCredentials(async credentialFile => {
    const live = createLiveConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage: fakeSafeStorage(),
      fetchImpl: async url => {
        if (url.endsWith('/enroll')) throw new Error('timeout');
        return { ok: true, json: async () => ({ status: 'release_approved', mode: 'live', id }) };
      },
    });
    await assert.rejects(live.enroll(id, enrollmentToken), /niet afgerond/);
    assert.deepEqual(await live.localIdentity(), { id, incomplete: true });
    assert.deepEqual(await live.releaseLocal(id, enrollmentToken), { status: 'released' });
  });
});

test('does not use simulation credentials or retry an uncertain live enrollment', async () => {
  await temporaryCredentials(async credentialFile => {
    const safeStorage = fakeSafeStorage();
    const simulation = createConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage,
      fetchImpl: async () => ({ ok: true, json: async () => ({ id, device_token: deviceToken }) }),
    });
    await simulation.enroll(id, enrollmentToken);
    const live = createLiveConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage,
      fetchImpl: async () => { throw new Error('must not send'); },
    });
    await assert.rejects(live.localIdentity(), /registratie vereist controle/);
    await assert.rejects(live.enroll(id, enrollmentToken), /bestaat al/);
  });
  await temporaryCredentials(async credentialFile => {
    let calls = 0;
    const safeStorage = fakeSafeStorage();
    const live = createLiveConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage,
      fetchImpl: async () => { calls++; return { ok: true, json: async () => ({ id, device_token: deviceToken }) }; },
    });
    await assert.rejects(live.enroll(id, enrollmentToken), /Trek deze in SuriRent in/);
    assert.deepEqual(await live.localIdentity(), { id, incomplete: true });
    await assert.rejects(live.enroll(id, enrollmentToken), /bestaat al/);
    const simulation = createConnectorRegistration({ appOrigin: 'https://example.test', credentialFile, safeStorage });
    await assert.rejects(simulation.localIdentity(), /kan niet/);
    assert.equal(calls, 1);
  });
});

test('enrolls once, stores only encrypted credentials and uses them for heartbeat', async () => {
  await temporaryCredentials(async credentialFile => {
    const calls = [];
    const registration = createConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage: fakeSafeStorage(),
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        return { ok: true, json: async () => url.endsWith('/enroll')
          ? { id, device_token: deviceToken } : { status: 'connected' } };
      },
    });
    assert.deepEqual(await registration.enroll(id, enrollmentToken), { id });
    const saved = await fs.readFile(credentialFile);
    assert.equal(saved.includes(Buffer.from(deviceToken)), false);
    assert.equal(saved.includes(Buffer.from(enrollmentToken)), false);
    assert.deepEqual(await registration.localIdentity(), { id, incomplete: false });
    assert.deepEqual(await registration.heartbeat(), { status: 'connected', id });
    assert.equal(calls[0].options.headers.Authorization, `Bearer ${enrollmentToken}`);
    assert.equal(calls[1].options.headers.Authorization, `Bearer ${deviceToken}`);
    assert.equal(calls[1].options.redirect, 'error');
    await assert.rejects(registration.enroll(id, enrollmentToken), /bestaat al/);
    assert.equal(calls.length, 2);
  });
});

test('does not silently retry uncertain enrollment or overwrite the recovery marker', async () => {
  await temporaryCredentials(async credentialFile => {
    let calls = 0;
    const registration = createConnectorRegistration({
      appOrigin: 'http://127.0.0.1:18002', allowLocalHttp: true,
      credentialFile, safeStorage: fakeSafeStorage(),
      fetchImpl: async () => { calls++; throw new Error('timeout'); },
    });
    await assert.rejects(registration.enroll(id, enrollmentToken), /Trek deze in SuriRent in/);
    await assert.rejects(registration.heartbeat(), /registratie vereist controle/);
    await assert.rejects(registration.enroll(id, enrollmentToken), /bestaat al/);
    assert.equal(calls, 1);
  });
});

test('rejects insecure origins, unavailable encryption and cross-origin credentials', async () => {
  await temporaryCredentials(async credentialFile => {
    const safeStorage = fakeSafeStorage();
    assert.throws(() => createConnectorRegistration({
      appOrigin: 'http://192.168.1.12', credentialFile, safeStorage,
    }), /beveiligd/);
    assert.throws(() => createConnectorRegistration({
      appOrigin: 'https://example.test@evil.test/path', credentialFile, safeStorage,
    }), /beveiligd/);
    const offline = createConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile,
      safeStorage: { isEncryptionAvailable: () => false },
    });
    await assert.rejects(offline.enroll(id, enrollmentToken), /sleutelopslag/);
    await assert.rejects(fs.access(credentialFile), { code: 'ENOENT' });

    const registration = createConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage,
      fetchImpl: async () => ({ ok: true, json: async () => ({ id, device_token: deviceToken }) }),
    });
    await registration.enroll(id, enrollmentToken);
    const otherOrigin = createConnectorRegistration({
      appOrigin: 'https://other.example.test', credentialFile, safeStorage,
      fetchImpl: async () => { throw new Error('must not send'); },
    });
    await assert.rejects(otherOrigin.heartbeat(), /registratie vereist controle/);
  });
});

test('only accepts a scoped simulation job and reports its result', async () => {
  await temporaryCredentials(async credentialFile => {
    const calls = [];
    const jobId = 'c0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
    let job = { id: jobId, mode: 'simulation', state: 'dispatched', amount_cents: 1000, currency: 'SRD' };
    const registration = createConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage: fakeSafeStorage(),
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        if (url.endsWith('/enroll')) return { ok: true, json: async () => ({ id, device_token: deviceToken }) };
        if (url.endsWith('/claim')) return { ok: true, json: async () => ({ job, blocked: false }) };
        return { ok: true, json: async () => ({ status: 'simulated_success' }) };
      },
    });
    await registration.enroll(id, enrollmentToken);
    assert.deepEqual(await registration.claimSimulationJob(), job);
    assert.deepEqual(await registration.reportSimulationJob(jobId, 'simulated_success'), { status: 'simulated_success' });
    assert.equal(calls[2].options.body, '{"status":"simulated_success"}');
    assert.equal(calls[2].options.headers.Authorization, `Bearer ${deviceToken}`);
    job = { ...job, mode: 'live' };
    await assert.rejects(registration.claimSimulationJob(), /ongeldig/);
    await assert.rejects(registration.reportSimulationJob(jobId, 'paid'), /ongeldig/);
    job = null;
    assert.equal(await registration.claimSimulationJob(), null);
  });
});

test('requires explicit review of earlier dispatched or uncertain jobs', async () => {
  await temporaryCredentials(async credentialFile => {
    let response = { job: null, blocked: true };
    const registration = createConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage: fakeSafeStorage(),
      fetchImpl: async url => ({ ok: true, json: async () => url.endsWith('/enroll')
        ? { id, device_token: deviceToken } : response }),
    });
    await registration.enroll(id, enrollmentToken);
    await assert.rejects(registration.claimSimulationJob(), /eerdere proefopdracht vereist controle/);
    response = { job: null };
    await assert.rejects(registration.claimSimulationJob(), /proefstatus is niet bevestigd/);
  });
});

test('does not automatically repeat an uncertain simulation claim', async () => {
  await temporaryCredentials(async credentialFile => {
    let calls = 0;
    const registration = createConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage: fakeSafeStorage(),
      fetchImpl: async url => {
        calls++;
        if (url.endsWith('/enroll')) return { ok: true, json: async () => ({ id, device_token: deviceToken }) };
        throw new Error('timeout');
      },
    });
    await registration.enroll(id, enrollmentToken);
    await assert.rejects(registration.claimSimulationJob(), /mogelijk ontvangen/);
    assert.equal(calls, 2);
  });
});

test('removes local credentials only after confirmed release of the matching revoked connector', async () => {
  await temporaryCredentials(async credentialFile => {
    let approved = false;
    let calls = 0;
    const registration = createConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage: fakeSafeStorage(),
      fetchImpl: async (url, options) => {
        calls++;
        if (url.endsWith('/enroll')) return { ok: true, json: async () => ({ id, device_token: deviceToken }) };
        assert.match(url, /\/release-local$/);
        assert.equal(options.headers.Authorization, `Bearer ${enrollmentToken}`);
        if (!approved) throw new Error('timeout');
        return { ok: true, json: async () => ({ status: 'release_approved' }) };
      },
    });
    await registration.enroll(id, enrollmentToken);
    await assert.rejects(registration.releaseLocal('c0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', enrollmentToken), /komt niet overeen/);
    assert.equal(calls, 1);
    await assert.rejects(registration.releaseLocal(id, enrollmentToken), /niet bevestigd/);
    assert.equal(calls, 2);
    await fs.access(credentialFile);
    approved = true;
    assert.deepEqual(await registration.releaseLocal(id, enrollmentToken), { status: 'released' });
    await assert.rejects(fs.access(credentialFile), { code: 'ENOENT' });
    assert.equal(calls, 3);
  });
});

test('an uncertain enrollment marker can be released only for its recorded connector', async () => {
  await temporaryCredentials(async credentialFile => {
    const registration = createConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage: fakeSafeStorage(),
      fetchImpl: async url => {
        if (url.endsWith('/enroll')) throw new Error('timeout');
        return { ok: true, json: async () => ({ status: 'release_approved' }) };
      },
    });
    await assert.rejects(registration.enroll(id, enrollmentToken), /niet afgerond/);
    assert.deepEqual(await registration.localIdentity(), { id, incomplete: true });
    await assert.rejects(registration.releaseLocal('c0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', enrollmentToken), /kan niet/);
    const otherOrigin = createConnectorRegistration({
      appOrigin: 'https://other.example.test', credentialFile, safeStorage: fakeSafeStorage(),
      fetchImpl: async () => { throw new Error('must not send'); },
    });
    await assert.rejects(otherOrigin.releaseLocal(id, enrollmentToken), /kan niet/);
    await fs.access(credentialFile);
    await registration.releaseLocal(id, enrollmentToken);
    await assert.rejects(fs.access(credentialFile), { code: 'ENOENT' });
  });
});

test('does not remove a registration changed while awaiting release confirmation', async () => {
  await temporaryCredentials(async credentialFile => {
    const registration = createConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage: fakeSafeStorage(),
      fetchImpl: async url => {
        if (url.endsWith('/enroll')) return { ok: true, json: async () => ({ id, device_token: deviceToken }) };
        await fs.writeFile(credentialFile, 'changed');
        return { ok: true, json: async () => ({ status: 'release_approved' }) };
      },
    });
    await registration.enroll(id, enrollmentToken);
    await assert.rejects(registration.releaseLocal(id, enrollmentToken), /gewijzigd/);
    assert.equal(await fs.readFile(credentialFile, 'utf8'), 'changed');
  });
});

test('does not remove an old ambiguous marker or corrupted credentials', async () => {
  await temporaryCredentials(async credentialFile => {
    let calls = 0;
    const registration = createConnectorRegistration({
      appOrigin: 'https://example.test', credentialFile, safeStorage: fakeSafeStorage(),
      fetchImpl: async () => { calls++; throw new Error('must not send'); },
    });
    await fs.writeFile(credentialFile, 'SuriRent POS enrollment in progress\n');
    await assert.rejects(registration.releaseLocal(id, enrollmentToken), /kan niet/);
    await assert.rejects(registration.localIdentity(), /kan niet/);
    await fs.writeFile(credentialFile, 'corrupted');
    await assert.rejects(registration.releaseLocal(id, enrollmentToken), /vereist controle/);
    assert.equal(calls, 0);
    await fs.access(credentialFile);
  });
});
