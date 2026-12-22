'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { createPairBody, createTerminalPairingStore } = require('./pos-terminal-pairing-store');
const { createTerminalPairingClient } = require('./pos-terminal-pairing-client');
const { pairConfiguredTerminal } = require('./pos-live-terminal-pairing');
const { createTerminalPairingHttpTransport } = require('./pos-terminal-http');
const { createTerminalClient } = require('./pos-terminal-client');
const { createTerminalJournal } = require('./pos-terminal-journal');
const { signedHeaders } = require('./pos-middleware');

const endpoint = 'http://192.168.10.3:8080';
const credentials = { clientId: 'example-client', secret: 'example-secret', authRequired: true };
const pairResponse = { statusCode: 200, body: {
  client_id: credentials.clientId, secret: credentials.secret, auth_required: credentials.authRequired,
} };
const key = crypto.randomBytes(32);
const safeStorage = {
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => 'test',
  encryptString(value) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]);
  },
  decryptString(data) {
    const cipher = crypto.createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
    cipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString('utf8');
  },
};

async function fixture(t, storage = safeStorage) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'surirent-pos-pair-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'pairing.bin');
  return { filePath, store: createTerminalPairingStore({ filePath, safeStorage: storage }) };
}

test('builds the bank JSON pairing body without performing a request', () => {
  assert.deepEqual(JSON.parse(createPairBody({
    clientName: 'Kassa', machineFingerprint: 'machine-1', pairingCode: 'test-code',
  })), { client_name: 'Kassa', machine_fingerprint: 'machine-1', pairing_code: 'test-code' });
  assert.throws(() => createPairBody({
    clientName: 'Kassa', machineFingerprint: 'machine-1', pairingCode: 'bad\ncode',
  }), /Ongeldige gegevens/);
});

test('stores terminal credentials encrypted and binds them to the exact endpoint', async t => {
  const { filePath, store } = await fixture(t);
  assert.deepEqual(await store.inspect(null), { state: 'absent' });
  assert.equal(await store.readUnverifiedCredentials(endpoint), null);
  const { attemptId } = await store.begin(endpoint);
  assert.deepEqual(await store.inspect(endpoint), { state: 'incomplete' });
  await store.complete({ endpoint, attemptId, response: pairResponse });
  const bytes = await fs.readFile(filePath);
  assert.equal(bytes.includes(credentials.clientId), false);
  assert.equal(bytes.includes(credentials.secret), false);
  const reopened = createTerminalPairingStore({ filePath, safeStorage });
  assert.deepEqual(await reopened.inspect(endpoint), { state: 'unverified' });
  assert.deepEqual(await reopened.inspect(null), { state: 'settings_missing' });
  assert.deepEqual(await reopened.inspect('http://192.168.10.3:8081'), { state: 'endpoint_mismatch' });
  assert.deepEqual(await reopened.readUnverifiedCredentials(endpoint), credentials);
  await assert.rejects(reopened.readUnverifiedCredentials('http://192.168.10.3:8081'), /gewijzigd/);
  await assert.rejects(reopened.begin(endpoint), /bestaat al/);
});

test('preserves an unfinished attempt and refuses to replace or use it', async t => {
  const { filePath, store } = await fixture(t);
  const { attemptId } = await store.begin(endpoint);
  const before = await fs.readFile(filePath);
  const reopened = createTerminalPairingStore({ filePath, safeStorage });
  await assert.rejects(reopened.begin(endpoint), /vereist controle/);
  await assert.rejects(reopened.readUnverifiedCredentials(endpoint), /niet afgerond/);
  await assert.rejects(reopened.complete({ endpoint, attemptId: '0'.repeat(32), response: pairResponse }), /komt niet overeen/);
  await assert.rejects(reopened.complete({ endpoint: 'http://192.168.10.4:8080', attemptId, response: pairResponse }), /komt niet overeen/);
  assert.deepEqual(await fs.readFile(filePath), before);
  await store.complete({ endpoint, attemptId, response: { ...pairResponse,
    body: { ...pairResponse.body, auth_required: false } } });
  assert.equal((await store.readUnverifiedCredentials(endpoint)).authRequired, false);
});

test('replaces only terminal credentials after a confirmed response and preserves other local data', async t => {
  const { filePath, store } = await fixture(t);
  const journalPath = path.join(path.dirname(filePath), 'terminal-journal');
  await fs.mkdir(journalPath);
  await fs.writeFile(path.join(journalPath, 'history.marker'), 'preserve');
  const first = await store.begin(endpoint, 'first-machine');
  await store.complete({ endpoint, ...first, response: pairResponse });
  const previousBytes = await fs.readFile(filePath);
  const replacementResponse = { statusCode: 200, body: {
    client_id: 'replacement-client', secret: 'replacement-secret', auth_required: true,
  } };

  const replacement = await store.begin(endpoint, 'replacement-machine', { replaceExisting: true });
  assert.deepEqual(await store.inspect(endpoint), { state: 'replacement_incomplete' });
  await assert.rejects(store.readUnverifiedCredentials(endpoint), /vervanging.*controle/);
  assert.deepEqual(await fs.readFile(filePath), previousBytes);
  await store.complete({ endpoint, ...replacement, response: replacementResponse });

  assert.deepEqual(await store.inspect(endpoint), { state: 'unverified' });
  assert.deepEqual(await store.readUnverifiedCredentials(endpoint), {
    clientId: 'replacement-client', secret: 'replacement-secret', authRequired: true,
  });
  assert.equal((await fs.readFile(filePath)).includes('replacement-secret'), false);
  assert.equal(await fs.readFile(path.join(journalPath, 'history.marker'), 'utf8'), 'preserve');
});

test('an uncertain replacement preserves old credentials but blocks use and another attempt', async t => {
  const { store } = await fixture(t);
  const first = await store.begin(endpoint, 'first-machine');
  await store.complete({ endpoint, ...first, response: pairResponse });
  const replacement = await store.begin(endpoint, 'replacement-machine', { replaceExisting: true });

  assert.deepEqual(await store.inspect(endpoint), { state: 'replacement_incomplete' });
  await assert.rejects(store.readUnverifiedCredentials(endpoint), /vervanging.*controle/);
  await assert.rejects(store.begin(endpoint, 'retry-machine', { replaceExisting: true }), /vervanging vereist controle/);
  await assert.rejects(store.complete({
    endpoint, attemptId: '0'.repeat(32),
    response: { statusCode: 200, body: { client_id: 'other', secret: 'secret', auth_required: true } },
  }), /vervanging komt niet overeen/);
  assert.deepEqual(await store.inspect(endpoint), { state: 'replacement_incomplete' });
  assert.equal(replacement.attemptId.length, 32);
});

test('rejects invalid input and unavailable encryption without starting an attempt', async t => {
  const { filePath, store } = await fixture(t, { isEncryptionAvailable: () => false });
  await assert.rejects(store.begin(endpoint), /sleutelopslag/);
  await assert.rejects(fs.stat(filePath), { code: 'ENOENT' });
  const usable = createTerminalPairingStore({ filePath, safeStorage });
  await assert.rejects(usable.begin('http://127.0.0.1:8080'), /terminaladres/);
  const { attemptId } = await usable.begin(endpoint);
  const before = await fs.readFile(filePath);
  for (const invalid of [
    { statusCode: 403, body: pairResponse.body },
    { statusCode: 200, body: { ...pairResponse.body, secret: '' } },
    { statusCode: 200, body: { ...pairResponse.body, secret: 'a\nb' } },
    { statusCode: 200, body: { ...pairResponse.body, client_id: ' ' } },
    { statusCode: 200, body: { ...pairResponse.body, auth_required: 'true' } },
    { statusCode: 200, body: {} },
  ]) {
    await assert.rejects(usable.complete({ endpoint, attemptId, response: invalid }), /ongeldige gegevens/);
  }
  assert.deepEqual(await fs.readFile(filePath), before);
});

test('fails closed on damaged, oversized and undecryptable records', async t => {
  const { filePath, store } = await fixture(t);
  for (const data of [Buffer.alloc(0), Buffer.alloc(16385), Buffer.from('not encrypted')]) {
    await fs.writeFile(filePath, data);
    await assert.rejects(store.readUnverifiedCredentials(endpoint), /controle/);
    await assert.rejects(store.inspect(endpoint), /controle/);
    await assert.rejects(store.begin(endpoint), /vereist controle/);
    assert.deepEqual(await fs.readFile(filePath), data);
  }
});

test('rejects concurrent operations and use after close', async t => {
  const { store } = await fixture(t);
  const pending = store.begin(endpoint);
  assert.throws(() => store.begin(endpoint), /bezig/);
  await pending;
  await store.close();
  assert.throws(() => store.readUnverifiedCredentials(endpoint), /afgesloten/);
});

test('stored credentials can sign a simulated terminal request without accepting its result as proof', async t => {
  const { filePath, store } = await fixture(t);
  const { attemptId } = await store.begin(endpoint);
  await store.complete({ endpoint, attemptId, response: pairResponse });
  const keys = await store.readUnverifiedCredentials(endpoint);
  const payment = {
    transactionId: 'test-transaction', amountCents: 500, currency: 'SRD',
    companyId: 'test-company', connectorId: 'test-connector',
    obligationKind: 'invoice', obligationId: 'test-invoice',
  };
  let request;
  const client = createTerminalClient({
    clientId: keys.clientId, secret: keys.secret,
    journal: createTerminalJournal({ directory: path.join(path.dirname(filePath), 'journal'), safeStorage }),
    now: () => 1700000000, nonce: () => 'a'.repeat(32),
    transport: Object.freeze({ endpoint, request: async value => {
      request = value;
      return { statusCode: 200, body: {
        transaction_id: payment.transactionId, status: 'SUCCESS', rsp_code: '0', amount: payment.amountCents,
      } };
    } }),
  });
  assert.deepEqual(await client.startSale(payment), { state: 'unverified_terminal_success' });
  assert.deepEqual(request.headers, signedHeaders({
    clientId: credentials.clientId, secret: credentials.secret, method: 'POST', path: '/transaction',
    body: request.body, timestamp: 1700000000, nonce: 'a'.repeat(32),
  }));
});

test('pairing writes a local reservation before one simulated bank request and saves only an unverified result', async t => {
  const { store } = await fixture(t);
  const seen = [];
  const transport = Object.freeze({ endpoint, requestPair: async body => {
    seen.push(JSON.parse(body));
    assert.deepEqual(await store.inspect(endpoint), { state: 'incomplete' });
    return pairResponse;
  } });
  const client = createTerminalPairingClient({ transport, store });
  const input = { clientName: 'Kassa', machineFingerprint: 'machine-1', pairingCode: 'test-code' };
  assert.deepEqual(await client.pair(input), { state: 'local_pairing_saved_unverified' });
  assert.deepEqual(seen, [{ client_name: 'Kassa', machine_fingerprint: 'machine-1', pairing_code: 'test-code' }]);
  assert.deepEqual(await store.inspect(endpoint), { state: 'unverified' });
  assert.deepEqual(await store.readUnverifiedCredentials(endpoint), credentials);
  await assert.rejects(client.pair(input), /vereist controle/);
  assert.equal(seen.length, 1);
});

test('configured pairing sends exactly one JSON request after confirmation and saves the fingerprint first', async t => {
  const { filePath, store } = await fixture(t);
  let requests = 0;
  const settings = { address: '192.168.10.3', port: '8080', name: 'Kassa' };
  const result = await pairConfiguredTerminal({
    pairingCode: 'test-code', loadSettings: async () => settings, store,
    isClosing: () => false, confirm: async value => { assert.deepEqual(value, settings); return true; },
    fingerprint: () => 'surirent/test-machine',
    createTransport: () => Object.freeze({ endpoint, requestPair: async body => {
      requests++;
      assert.deepEqual(JSON.parse(body), { client_name: 'Kassa', machine_fingerprint: 'surirent/test-machine', pairing_code: 'test-code' });
      assert.match(await fs.readFile(filePath, 'utf8'), /surirent\/test-machine/);
      return pairResponse;
    } }),
  });
  assert.deepEqual(result, { state: 'local_pairing_saved_unverified', authRequired: true });
  assert.equal(requests, 1);
  assert.deepEqual(await store.inspect(endpoint), { state: 'unverified' });
  assert.equal((await fs.readFile(filePath)).includes('test-code'), false);
  await assert.rejects(pairConfiguredTerminal({
    pairingCode: 'test-code', loadSettings: async () => settings, store,
    isClosing: () => false, confirm: async () => { throw new Error('must not confirm'); },
  }), /bestaande terminalregistratie/);
  assert.equal(requests, 1);
});

test('configured recovery explicitly replaces an existing local registration after confirmation', async t => {
  const { store } = await fixture(t);
  const initial = await store.begin(endpoint, 'old-machine');
  await store.complete({ endpoint, ...initial, response: pairResponse });
  let requests = 0;
  const settings = { address: '192.168.10.3', port: '8080', name: 'Kassa 4' };
  const result = await pairConfiguredTerminal({
    pairingCode: 'fresh-code', replaceExisting: true, loadSettings: async () => settings, store,
    isClosing: () => false,
    confirm: async (value, options) => {
      assert.deepEqual(value, settings);
      assert.deepEqual(options, { replaceExisting: true });
      return true;
    },
    fingerprint: () => 'replacement-machine',
    createTransport: () => Object.freeze({ endpoint, requestPair: async body => {
      requests++;
      assert.equal(JSON.parse(body).pairing_code, 'fresh-code');
      assert.deepEqual(await store.inspect(endpoint), { state: 'replacement_incomplete' });
      return { statusCode: 200, body: {
        client_id: 'fresh-client', secret: 'fresh-secret', auth_required: true,
      } };
    } }),
  });
  assert.deepEqual(result, { state: 'local_pairing_saved_unverified', authRequired: true });
  assert.equal(requests, 1);
  assert.deepEqual(await store.readUnverifiedCredentials(endpoint), {
    clientId: 'fresh-client', secret: 'fresh-secret', authRequired: true,
  });
});

test('configured pairing cancels without a marker and rejects changed settings or closing before sending', async t => {
  const { store } = await fixture(t);
  let settings = { address: '192.168.10.3', port: '8080', name: '' };
  let requests = 0;
  let closing = false;
  const options = {
    pairingCode: 'test-code', loadSettings: async () => settings, store, isClosing: () => closing,
    fingerprint: () => 'test-machine',
    createTransport: () => { requests++; throw new Error('must not send'); },
  };
  assert.deepEqual(await pairConfiguredTerminal({ ...options, confirm: async () => false }), { state: 'cancelled' });
  await assert.rejects(pairConfiguredTerminal({ ...options, confirm: async () => {
    settings = { ...settings, port: '8081' };
    return true;
  } }), /gewijzigd/);
  await assert.rejects(pairConfiguredTerminal({ ...options, confirm: async () => { closing = true; return true; } }), /afgesloten/);
  assert.equal(requests, 0);
  assert.deepEqual(await store.inspect(endpoint), { state: 'absent' });
});

test('configured pairing preserves an uncertain attempt and prevents another request', async t => {
  const { store } = await fixture(t);
  let requests = 0;
  const options = {
    pairingCode: 'test-code', loadSettings: async () => ({ address: '192.168.10.3', port: '8080', name: '' }),
    store, isClosing: () => false, confirm: async () => true, fingerprint: () => 'test-machine',
    createTransport: () => Object.freeze({ endpoint, requestPair: async () => { requests++; throw new Error('timeout'); } }),
  };
  await assert.rejects(pairConfiguredTerminal(options), /niet bevestigd/);
  assert.deepEqual(await store.inspect(endpoint), { state: 'incomplete' });
  await assert.rejects(pairConfiguredTerminal(options), /bestaande terminalregistratie/);
  assert.equal(requests, 1);
});

test('pairing does not retry or expose secrets after a lost or malformed response', async t => {
  for (const response of ['timeout', 'malformed']) {
    const { store } = await fixture(t);
    let calls = 0;
    const client = createTerminalPairingClient({ store, transport: Object.freeze({
      endpoint, requestPair: async () => {
        calls++;
        if (response === 'timeout') throw new Error('private-example-code');
        return { statusCode: 200, body: { client_id: credentials.clientId } };
      },
    }) });
    await assert.rejects(client.pair({
      clientName: 'Kassa', machineFingerprint: 'machine-1', pairingCode: 'private-example-code',
    }), error => /niet bevestigd/.test(error.message) && !error.message.includes('private-example-code') && !error.cause);
    assert.deepEqual(await store.inspect(endpoint), { state: 'incomplete' });
    await assert.rejects(client.pair({}), /vereist controle/);
    assert.equal(calls, 1);
  }
});

test('pairing never sends if input or the local reservation is invalid', async t => {
  const { store } = await fixture(t);
  let calls = 0;
  const transport = Object.freeze({ endpoint, requestPair: async () => { calls++; return pairResponse; } });
  const client = createTerminalPairingClient({ transport, store });
  await assert.rejects(client.pair({}), /Ongeldige gegevens/);
  assert.deepEqual(await store.inspect(endpoint), { state: 'absent' });
  await store.begin(endpoint);
  await assert.rejects(client.pair({
    clientName: 'Kassa', machineFingerprint: 'machine-1', pairingCode: 'test-code',
  }), /voorbereiding/);
  assert.equal(calls, 0);
});

test('pairing refuses a concurrent request while the first response is pending', async t => {
  const { store } = await fixture(t);
  let finish;
  let sent;
  const entered = new Promise(resolve => { sent = resolve; });
  const reply = new Promise(resolve => { finish = resolve; });
  const client = createTerminalPairingClient({ store, transport: Object.freeze({
    endpoint, requestPair: () => { sent(); return reply; },
  }) });
  const input = { clientName: 'Kassa', machineFingerprint: 'machine-1', pairingCode: 'test-code' };
  const first = client.pair(input);
  await entered;
  await assert.rejects(client.pair(input), /vereist controle/);
  finish(pairResponse);
  assert.deepEqual(await first, { state: 'local_pairing_saved_unverified' });
});

test('a redirected pairing response remains blocked across a new client without another request', async t => {
  const { store } = await fixture(t);
  let calls = 0;
  const transport = createTerminalPairingHttpTransport({
    address: '192.168.10.3', port: 8080, requestImpl: (_options, callback) => {
      const req = new EventEmitter();
      req.destroy = error => req.emit('error', error);
      req.end = () => {
        calls++;
        queueMicrotask(() => {
          const res = new PassThrough();
          res.statusCode = 302;
          callback(res);
          res.end('{}');
        });
      };
      return req;
    },
  });
  const input = { clientName: 'Kassa', machineFingerprint: 'machine-1', pairingCode: 'test-code' };
  await assert.rejects(createTerminalPairingClient({ transport, store }).pair(input), /opslag/);
  assert.deepEqual(await store.inspect(endpoint), { state: 'incomplete' });
  await assert.rejects(createTerminalPairingClient({ transport, store }).pair(input), /voorbereiding/);
  assert.equal(calls, 1);
});
