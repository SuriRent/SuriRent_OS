'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { liveEnvironment } = require('./pos-live-environment');
const { createLiveConnectorRegistration } = require('./pos-connector-registration');
const { createTerminalSettings } = require('./pos-terminal-settings');
const { createTerminalPairingStore } = require('./pos-terminal-pairing-store');
const { createConfiguredPaymentExecutor } = require('./pos-live-terminal-payment');
const { createLivePaymentProcessor } = require('./pos-live-payment-processor');

test('never starts a terminal request when the saved pairing, settings or connector do not match', async () => {
  const saved = { address: '192.168.10.20', port: '8080' };
  const cases = [
    { settings: [null] },
    { settings: [saved, saved], credentials: null },
    { settings: [saved, saved], credentials: { authRequired: false } },
    { settings: [saved, { ...saved, port: '8081' }], credentials: { authRequired: true } },
    { settings: [saved, saved], credentials: { authRequired: true }, connected: false },
    { settings: [saved, saved], credentials: { authRequired: true }, identityMatches: false },
    { settings: [saved], closing: true },
  ];
  for (const scenario of cases) {
    let reads = 0;
    let requests = 0;
    const execute = createConfiguredPaymentExecutor({
      terminalSettings: { load: async () => scenario.settings[reads++] },
      terminalPairing: { readUnverifiedCredentials: async () => scenario.credentials },
      presence: {
        status: () => ({ phase: scenario.connected === false ? 'stopped' : 'connected' }),
        matchesIdentity: () => scenario.identityMatches !== false,
      },
      registration: {}, safeStorage: {}, journalDirectory: 'unused', isClosing: () => Boolean(scenario.closing),
      createTransport: () => { requests++; throw new Error('Geen terminalverzoek verwacht.'); },
    });

    await assert.rejects(execute({ connector_id: 'connector' }), /niet beschikbaar|vereist controle/);
    assert.equal(requests, 0);
  }
});

test('uses existing production-format registration and pairing without pairing again', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pos-existing-connector-'));
  const journal = path.join(directory, 'terminal-journal');
  const credentialFile = path.join(directory, 'connector.bin');
  const pairingFile = path.join(directory, 'terminal-pairing.bin');
  const settingsFile = path.join(directory, 'terminal-settings.json');
  const safeStorage = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'test',
    encryptString: value => Buffer.from(value),
    decryptString: value => value.toString(),
  };
  const id = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
  const endpoint = 'http://192.168.10.20:8080';
  const environment = liveEnvironment({});
  const operation = { company_id: 'company', connector_id: id, obligation_kind: 'invoice',
    obligation_id: 'invoice', transaction_id: 'transaction', amount_cents: 1025, currency: 'SRD' };
  try {
    await fs.writeFile(credentialFile, safeStorage.encryptString(JSON.stringify({
      origin: environment.origin, id, deviceToken: 'b'.repeat(43), mode: 'live',
    })));
    await fs.writeFile(pairingFile, safeStorage.encryptString(JSON.stringify({
      version: 1, endpoint, clientId: 'legacy-client', secret: 'legacy-secret', authRequired: true,
    })));
    await fs.writeFile(settingsFile, JSON.stringify({ address: '192.168.10.20', port: '8080' }));
    const before = await Promise.all([credentialFile, pairingFile, settingsFile].map(file => fs.readFile(file)));
    const registration = createLiveConnectorRegistration({
      appOrigin: environment.origin, credentialFile, safeStorage,
      fetchImpl: async () => { throw new Error('No network is expected.'); },
    });
    assert.deepEqual(await registration.localIdentity(), { id, incomplete: false });
    const previewRegistration = createLiveConnectorRegistration({
      appOrigin: liveEnvironment({ posEnvironment: 'preview' }).origin, credentialFile, safeStorage,
      fetchImpl: async () => { throw new Error('No network is expected.'); },
    });
    await assert.rejects(previewRegistration.localIdentity(), /registratie vereist controle/);
    let terminalRequests = 0;
    const executor = createConfiguredPaymentExecutor({
      terminalSettings: createTerminalSettings(settingsFile),
      terminalPairing: createTerminalPairingStore({ filePath: pairingFile, safeStorage }),
      safeStorage, journalDirectory: journal, isClosing: () => false,
      presence: { status: () => ({ phase: 'connected' }), matchesIdentity: value => value === id },
      registration: {
        dispatchPayment: async () => ({ ...operation, mode: 'live', state: 'dispatched' }),
        reportPayment: async request => ({ ...operation, mode: 'live', state: 'review', terminal_report: request.report }),
      },
      createTransport: () => Object.freeze({
        endpoint,
        request: async request => {
          terminalRequests++;
          assert.equal(request.method, 'POST');
          assert.equal(request.path, '/transaction');
          return { statusCode: 200, body: { transaction_id: operation.transaction_id, status: 'SUCCESS',
            rsp_code: '0', amount: operation.amount_cents } };
        },
      }),
    });
    assert.deepEqual(await executor(operation), {
      transactionId: operation.transaction_id, report: 'unverified_terminal_success',
    });
    assert.equal(terminalRequests, 1);
    assert.deepEqual(await Promise.all([credentialFile, pairingFile, settingsFile].map(file => fs.readFile(file))), before);
  } finally {
    try {
      for (const name of await fs.readdir(journal)) await fs.unlink(path.join(journal, name));
      await fs.rmdir(journal);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const file of [credentialFile, pairingFile, settingsFile]) {
      try { await fs.unlink(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    await fs.rmdir(directory);
  }
});

test('a simulated authorization reaches the worker once and remains an unverified result', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pos-preview-flow-'));
  try {
    const operation = { company_id: 'company', connector_id: 'connector', obligation_kind: 'invoice',
      obligation_id: 'invoice', transaction_id: 'transaction', amount_cents: 1025, currency: 'SRD',
      authorization_expires_at: new Date(Date.now() + 60000).toISOString() };
    const events = [];
    const registration = {
      localIdentity: async () => ({ id: operation.connector_id, incomplete: false }),
      nextAuthorization: async () => { events.push('queue'); return { blocked: false, operation }; },
      dispatchPayment: async request => {
        events.push('dispatch');
        assert.equal(request.expected_amount_cents, operation.amount_cents);
        assert.equal(request.expected_currency, operation.currency);
        return { ...operation, mode: 'live', state: 'dispatched' };
      },
      reportPayment: async request => {
        events.push('report');
        assert.equal(request.report, 'unverified_terminal_success');
        return { ...operation, mode: 'live', state: 'review', terminal_report: request.report };
      },
    };
    const presence = { status: () => ({ phase: 'connected' }), matchesIdentity: id => id === operation.connector_id };
    const execute = createConfiguredPaymentExecutor({
      terminalSettings: { load: async () => ({ address: '192.168.10.20', port: '8080' }) },
      terminalPairing: { readUnverifiedCredentials: async () => ({ authRequired: true, clientId: 'test', secret: 'test' }) },
      safeStorage: {
        isEncryptionAvailable: () => true,
        getSelectedStorageBackend: () => 'gnome_libsecret',
        encryptString: value => Buffer.from(value),
        decryptString: value => value.toString(),
      },
      journalDirectory: directory, presence, registration, isClosing: () => false,
      createTransport: () => Object.freeze({
        endpoint: 'http://192.168.10.20:8080',
        request: async request => {
          events.push('terminal');
          assert.equal(request.method, 'POST');
          return { statusCode: 200, body: { transaction_id: operation.transaction_id, status: 'SUCCESS',
            rsp_code: '0', amount: operation.amount_cents } };
        },
      }),
    });
    let tick;
    let finish;
    const done = new Promise(resolve => { finish = resolve; });
    const processor = createLivePaymentProcessor({
      registration, presence,
      executePayment: async value => { try { await execute(value); } finally { finish(); } },
      setTimer: callback => { tick = callback; return 1; }, clearTimer: () => {},
    });
    assert.deepEqual(events, []);
    await processor.start();
    assert.deepEqual(events, []);
    tick();
    await done;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, ['queue', 'dispatch', 'terminal', 'report']);
    assert.deepEqual(processor.status(), { phase: 'review' });
    await assert.rejects(processor.start(), /vereist controle/);
    await processor.stop();
  } finally {
    for (const name of await fs.readdir(directory)) await fs.unlink(path.join(directory, name));
    await fs.rmdir(directory);
  }
});
