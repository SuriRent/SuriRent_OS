'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { createTerminalJournal, createLocalJournalChecker } = require('./pos-terminal-journal');
const { createTerminalClient } = require('./pos-terminal-client');
const { createTerminalHttpTransport } = require('./pos-terminal-http');
const { createTerminalWorker, createTerminalInspector } = require('./pos-terminal-worker');
const { createLiveRecoveryReporter } = require('./pos-live-recovery-inspector');
const { saleBody } = require('./pos-middleware');

const endpoint = 'http://192.168.10.20:8080';
const payment = {
  transactionId: 'txn-local-123', amountCents: 1025, currency: 'SRD',
  companyId: 'company', connectorId: 'connector', obligationKind: 'invoice', obligationId: 'invoice-1',
  terminalEndpoint: endpoint,
};

function fakeSafeStorage() {
  const key = crypto.randomBytes(32);
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString(value) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), data]);
    },
    decryptString(value) {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
      decipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
}

async function temporaryJournal(run) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'surirent-pos-journal-'));
  try { await run(directory, fakeSafeStorage()); }
  finally {
    for (const name of await fs.readdir(directory)) await fs.unlink(path.join(directory, name));
    await fs.rmdir(directory);
  }
}

test('records one dispatch attempt before contacting the cloud and blocks repeats after restart', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    let dispatches = 0;
    let sends = 0;
    const makeWorker = () => createTerminalWorker({
      companyId: payment.companyId, connectorId: payment.connectorId,
      gateway: {
        dispatchPayment: async () => { dispatches++; throw new Error('simulated timeout'); },
        reportPayment: async () => { throw new Error('must not report'); },
      },
      terminal: createTerminalClient({
        clientId: 'client', secret: 'secret', journal: createTerminalJournal({ directory, safeStorage }),
        transport: Object.freeze({ endpoint, request: async () => { sends++; throw new Error('must not send'); } }),
      }),
    });
    const request = {
      obligation_kind: payment.obligationKind, obligation_id: payment.obligationId,
      transaction_id: payment.transactionId, amount_cents: payment.amountCents, currency: payment.currency,
    };
    const results = await Promise.allSettled([makeWorker().executeOnce(request), makeWorker().executeOnce(request)]);
    assert.equal(results.filter(result => result.status === 'rejected').length, 2);
    assert.equal(dispatches, 1);
    assert.equal(sends, 0);
    const names = await fs.readdir(directory);
    assert.equal(names.length, 2);
    assert.ok(names.some(name => name.endsWith('.dispatch-attempt')));
    assert.ok(names.some(name => name.endsWith('.obligation-attempt')));
    for (const name of names) {
      const record = await fs.readFile(path.join(directory, name));
      assert.equal(record.includes(Buffer.from(payment.transactionId)), false);
      assert.equal(record.includes(Buffer.from(payment.obligationId)), false);
      assert.equal(record.includes(Buffer.from(endpoint)), false);
    }
    await assert.rejects(makeWorker().executeOnce(request), /uitgifte is al geprobeerd/);
    await fs.writeFile(path.join(directory, names.find(name => name.endsWith('.obligation-attempt'))), 'damaged');
    await assert.rejects(makeWorker().executeOnce(request), /uitgifte is al geprobeerd/);
    assert.equal(dispatches, 1);
  });
});

test('blocks a different transaction for the same obligation before cloud contact', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    let dispatches = 0;
    const makeWorker = (companyId = payment.companyId, connectorId = payment.connectorId) => createTerminalWorker({
      companyId, connectorId,
      gateway: {
        dispatchPayment: async () => { dispatches++; throw new Error('simulated timeout'); },
        reportPayment: async () => { throw new Error('must not report'); },
      },
      terminal: createTerminalClient({
        clientId: 'client', secret: 'secret', journal: createTerminalJournal({ directory, safeStorage }),
        transport: Object.freeze({ endpoint, request: async () => { throw new Error('must not send'); } }),
      }),
    });
    const request = {
      obligation_kind: 'invoice', obligation_id: 'invoice-1',
      transaction_id: 'transaction-a', amount_cents: 1025, currency: 'SRD',
    };
    const results = await Promise.allSettled([
      makeWorker().executeOnce(request),
      makeWorker().executeOnce({ ...request, transaction_id: 'transaction-b' }),
    ]);
    assert.equal(results.filter(result => result.status === 'rejected').length, 2);
    assert.equal(dispatches, 1);
    await assert.rejects(
      makeWorker('company', 'other-connector').executeOnce({ ...request, transaction_id: 'transaction-c', amount_cents: 100 }),
      /dezelfde schuld/,
    );
    assert.equal(dispatches, 1);
    await assert.rejects(
      makeWorker().executeOnce({ ...request, obligation_id: 'another-invoice', transaction_id: 'transaction-d' }),
      /simulated timeout/,
    );
    await assert.rejects(
      makeWorker('other-company').executeOnce({ ...request, transaction_id: 'transaction-e' }),
      /simulated timeout/,
    );
    await assert.rejects(
      makeWorker().executeOnce({ ...request, obligation_kind: 'deposit', transaction_id: 'transaction-f' }),
      /simulated timeout/,
    );
    assert.equal(dispatches, 4);
  });
});

test('checks older encrypted transactions and fails closed on damaged history', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    const journal = createTerminalJournal({ directory, safeStorage });
    await journal.claim(payment);
    await assert.rejects(
      journal.claimDispatchAttempt({ ...payment, transactionId: 'new-transaction' }),
      /betaalopdracht bestaat al/,
    );
    const oldRecord = (await fs.readdir(directory)).find(name => name.endsWith('.bin'));
    await fs.writeFile(path.join(directory, oldRecord), 'damaged');
    await assert.rejects(
      journal.claimDispatchAttempt({ ...payment, transactionId: 'another-transaction', obligationId: 'another-invoice' }),
      /vereist controle/,
    );
    const identity = JSON.stringify([payment.companyId, payment.obligationKind, 'another-invoice']);
    const obligationMarker = `${crypto.createHash('sha256').update(identity).digest('hex')}.obligation-attempt`;
    const saved = JSON.parse(safeStorage.decryptString(await fs.readFile(path.join(directory, obligationMarker))));
    assert.equal(saved.transactionId, 'another-transaction');
    const transactionFile = `${crypto.createHash('sha256').update('another-transaction').digest('hex')}.bin.dispatch-attempt`;
    await assert.rejects(fs.stat(path.join(directory, transactionFile)), { code: 'ENOENT' });
    await assert.rejects(
      createTerminalJournal({ directory, safeStorage }).claimDispatchAttempt({
        ...payment, transactionId: 'retry-transaction', obligationId: 'another-invoice',
      }),
      /dezelfde schuld/,
    );
  });
});

test('finds older dispatch attempts without an obligation marker', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    const name = `${crypto.createHash('sha256').update(payment.transactionId).digest('hex')}.bin.dispatch-attempt`;
    await fs.writeFile(path.join(directory, name), safeStorage.encryptString(JSON.stringify({ version: 1, ...payment })));
    const journal = createTerminalJournal({ directory, safeStorage });
    await assert.rejects(
      journal.claimDispatchAttempt({ ...payment, transactionId: 'legacy-new-id' }),
      /betaalopdracht bestaat al/,
    );
    await journal.claimDispatchAttempt({ ...payment, transactionId: 'different-invoice', obligationId: 'invoice-2' });
    assert.deepEqual(await createLocalJournalChecker({ directory, safeStorage, terminalEndpoint: endpoint }).checkLocal(payment),
      { state: 'dispatch_attempt_only' });
  });
});

test('does not contact the cloud when an older journal has orphaned records', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    const journal = createTerminalJournal({ directory, safeStorage });
    await journal.claim(payment);
    await journal.recordOutcome(payment, 'review');
    const primary = (await fs.readdir(directory)).find(name => name.endsWith('.bin'));
    await fs.unlink(path.join(directory, primary));
    let dispatches = 0;
    let sends = 0;
    const worker = createTerminalWorker({
      companyId: payment.companyId, connectorId: payment.connectorId,
      gateway: {
        dispatchPayment: async () => { dispatches++; },
        reportPayment: async () => { throw new Error('must not report'); },
      },
      terminal: createTerminalClient({
        clientId: 'client', secret: 'secret', journal,
        transport: Object.freeze({ endpoint, request: async () => { sends++; } }),
      }),
    });
    await assert.rejects(worker.executeOnce({
      obligation_kind: 'invoice', obligation_id: 'another-invoice',
      transaction_id: 'new-transaction', amount_cents: 1025, currency: 'SRD',
    }), /betaalhistorie is onvolledig/);
    assert.equal(dispatches, 0);
    assert.equal(sends, 0);
  });
});

test('does not contact the cloud when durable dispatch protection is unavailable or a prior sale exists', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    let dispatches = 0;
    const gateway = {
      dispatchPayment: async () => { dispatches++; throw new Error('must not dispatch'); },
      reportPayment: async () => { throw new Error('must not report'); },
    };
    const client = storage => createTerminalClient({
      clientId: 'client', secret: 'secret', journal: createTerminalJournal({ directory, safeStorage: storage }),
      transport: Object.freeze({ endpoint, request: async () => { throw new Error('must not send'); } }),
    });
    const request = {
      obligation_kind: payment.obligationKind, obligation_id: payment.obligationId,
      transaction_id: payment.transactionId, amount_cents: payment.amountCents, currency: payment.currency,
    };
    const worker = storage => createTerminalWorker({
      companyId: payment.companyId, connectorId: payment.connectorId, gateway, terminal: client(storage),
    });
    await assert.rejects(worker({ isEncryptionAvailable: () => false }).executeOnce(request), /sleutelopslag/);
    assert.deepEqual(await fs.readdir(directory), []);
    await createTerminalJournal({ directory, safeStorage }).claim(payment);
    await assert.rejects(worker(safeStorage).executeOnce(request), /betaalopdracht bestaat al/);
    assert.equal(dispatches, 0);
  });
});

test('reserves an encrypted transaction once before sending, including across restart', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    const journal = createTerminalJournal({ directory, safeStorage });
    const calls = [];
    const client = createTerminalClient({
      clientId: 'client', secret: 'example-secret', journal,
      transport: Object.freeze({ endpoint, request: async request => {
        calls.push(request);
        return { statusCode: 200, body: {
          transaction_id: payment.transactionId, status: 'SUCCESS', rsp_code: '0',
          amount: payment.amountCents, reference_no: 'SALE-1', trace_no: '123456',
          masked_pan: 'not-to-be-returned',
        } };
      } }),
    });
    const results = await Promise.allSettled([client.startSale(payment), client.startSale(payment)]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.deepEqual(results.find(result => result.status === 'fulfilled').value, { state: 'unverified_terminal_success' });
    assert.match(results.find(result => result.status === 'rejected').reason.message, /bestaat al/);
    assert.equal(calls.length, 1);
    const files = await fs.readdir(directory);
    const file = files.find(name => name.endsWith('.bin'));
    const stored = await fs.readFile(path.join(directory, file));
    assert.equal(stored.includes(Buffer.from(payment.transactionId)), false);
    assert.equal(stored.includes(Buffer.from(payment.obligationId)), false);
    assert.equal(stored.includes(Buffer.from(payment.connectorId)), false);
    assert.equal(stored.includes(Buffer.from(endpoint)), false);
    assert.equal(stored.includes(Buffer.from('example-secret')), false);
    const outcomeFile = files.find(name => name.endsWith('.outcome'));
    const outcome = await fs.readFile(path.join(directory, outcomeFile));
    assert.equal(outcome.includes(Buffer.from('unverified_terminal_success')), false);
    assert.equal(outcome.includes(Buffer.from('not-to-be-returned')), false);
    assert.equal(outcome.includes(Buffer.from('SALE-1')), false);
    const savedOutcome = JSON.parse(safeStorage.decryptString(outcome));
    assert.deepEqual(savedOutcome.references, { reference_no: 'SALE-1', trace_no: '123456' });
    assert.equal(JSON.stringify(savedOutcome).includes('not-to-be-returned'), false);
    const reopened = createTerminalJournal({ directory, safeStorage });
    await reopened.verify(payment);
    assert.equal(await reopened.readOutcome(payment), 'unverified_terminal_success');
    assert.deepEqual(await reopened.readOutcomeReferences(payment), { reference_no: 'SALE-1', trace_no: '123456' });
    await assert.rejects(reopened.recordOutcome(payment, 'review'), /bestaat al/);
    await assert.rejects(reopened.claim(payment), /bestaat al/);
    await assert.rejects(reopened.verify({ ...payment, amountCents: 1026 }), /komt niet overeen/);
  });
});

test('keeps a terminal result with a different currency in review without repeating the sale', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    let calls = 0;
    const journal = createTerminalJournal({ directory, safeStorage });
    const client = createTerminalClient({
      clientId: 'client', secret: 'example-secret', journal,
      transport: Object.freeze({ endpoint, request: async () => {
        calls++;
        return { statusCode: 200, body: {
          transaction_id: payment.transactionId, status: 'SUCCESS', rsp_code: '0',
          amount: payment.amountCents, currency: 'USD',
        } };
      } }),
    });
    assert.deepEqual(await client.startSale(payment), { state: 'review' });
    assert.equal(await journal.readOutcome(payment), 'review');
    await assert.rejects(client.startSale(payment), /bestaat al/);
    assert.equal(calls, 1);
  });
});

test('keeps an uncertain transaction blocked and only checks its existing ID explicitly', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    const journal = createTerminalJournal({ directory, safeStorage });
    const calls = [];
    const client = createTerminalClient({
      clientId: 'client', secret: 'secret', journal,
      transport: Object.freeze({ endpoint, request: async request => {
        calls.push(request);
        if (request.method === 'POST') throw new Error('timeout');
        return { statusCode: 200, body: { transaction_id: payment.transactionId, status: 'PENDING' } };
      } }),
    });
    await assert.rejects(client.startSale(payment), /uitkomst is onzeker/);
    assert.equal(await journal.readOutcome(payment), 'not_recorded');
    await assert.rejects(client.startSale(payment), /bestaat al/);
    assert.equal(calls.length, 1);
    assert.deepEqual(await client.status(payment), { state: 'unverified_terminal_pending' });
    assert.equal(calls[1].path, `/transaction/${payment.transactionId}/status`);
    await assert.rejects(client.status({ ...payment, transactionId: 'other' }), /Geen lokale betaalopdracht/);
    assert.equal(calls.length, 2);
  });
});

test('rejects damaged or mismatched local outcomes without treating them as absent', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    const journal = createTerminalJournal({ directory, safeStorage });
    await assert.rejects(journal.recordOutcome(payment, 'review'), /Geen lokale betaalopdracht/);
    await journal.claim(payment);
    const filename = path.join(directory, `${crypto.createHash('sha256').update(payment.transactionId).digest('hex')}.bin.outcome`);
    for (const value of [
      'null', '{',
      JSON.stringify({ ...payment, version: 1, outcome: 'unverified_terminal_success', companyId: 'other' }),
      JSON.stringify({ ...payment, version: 1, outcome: 'unverified_terminal_success', references: { reference_no: '1234-5678-9012-3456' } }),
      JSON.stringify({ ...payment, version: 1, outcome: 'review', references: { reference_no: 'REF-1' } }),
      JSON.stringify({ ...payment, version: 1, outcome: 'unverified_terminal_success', references: { masked_pan: 'secret' } }),
    ]) {
      const encrypted = safeStorage.encryptString(value);
      await fs.writeFile(filename, encrypted);
      await assert.rejects(journal.readOutcome(payment), /controle/);
      assert.deepEqual(await fs.readFile(filename), encrypted);
    }
  });
});

test('reads existing journal outcomes without terminal references', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    const journal = createTerminalJournal({ directory, safeStorage });
    await journal.claim(payment);
    await journal.recordOutcome(payment, 'unverified_terminal_success');
    const reopened = createTerminalJournal({ directory, safeStorage });
    assert.equal(await reopened.readOutcome(payment), 'unverified_terminal_success');
    assert.equal(await reopened.readOutcomeReferences(payment), undefined);
  });
});

test('a failed local outcome write reports review and never repeats the terminal request', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    const journal = createTerminalJournal({ directory, safeStorage });
    const job = {
      mode: 'live', state: 'dispatched', company_id: 'company', connector_id: 'connector',
      obligation_kind: 'invoice', obligation_id: 'invoice-1', transaction_id: payment.transactionId,
      amount_cents: payment.amountCents, currency: payment.currency,
    };
    let sends = 0;
    const reports = [];
    const terminal = createTerminalClient({
      clientId: 'client', secret: 'secret',
      journal: { ...journal, recordOutcome: async () => { throw new Error('disk error'); } },
      transport: Object.freeze({ endpoint, request: async () => {
        sends++;
        return { statusCode: 200, body: {
          transaction_id: payment.transactionId, status: 'SUCCESS', rsp_code: '0', amount: payment.amountCents,
        } };
      } }),
    });
    const worker = createTerminalWorker({ companyId: 'company', connectorId: 'connector', terminal, gateway: {
      dispatchPayment: async () => job,
      reportPayment: async value => { reports.push(value.report); return { ...job, state: 'review', terminal_report: value.report }; },
    } });
    const identity = { obligation_kind: 'invoice', obligation_id: 'invoice-1', transaction_id: payment.transactionId };
    await assert.rejects(worker.executeOnce({ ...identity, amount_cents: payment.amountCents, currency: payment.currency }), /uitkomst is onzeker/);
    assert.deepEqual(reports, ['review']);
    assert.equal(await journal.readOutcome(payment), 'not_recorded');
    assert.equal(await createTerminalJournal({ directory, safeStorage }).reportAttemptState(payment), 'attempted');
    await assert.rejects(worker.executeOnce({ ...identity, amount_cents: payment.amountCents, currency: payment.currency }), /vereist controle/);
    assert.equal(sends, 1);
  });
});

test('checks a local registration without terminal credentials, transport or write capability', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    const checker = createLocalJournalChecker({ directory, safeStorage, terminalEndpoint: endpoint });
    assert.deepEqual(Object.keys(checker), ['checkLocal']);
    assert.equal(Object.isFrozen(checker), true);
    await assert.rejects(checker.checkLocal(payment), /Geen lokale betaalopdracht/);
    assert.deepEqual(await fs.readdir(directory), []);
    await createTerminalJournal({ directory, safeStorage }).claim(payment);
    const [file] = await fs.readdir(directory);
    const before = await fs.readFile(path.join(directory, file));
    assert.deepEqual(await checker.checkLocal(payment),
      { state: 'local_match', localOutcome: 'not_recorded', localReportAttempt: 'not_attempted', localReportConfirmation: 'unconfirmed' });
    assert.deepEqual(await checker.checkLocal({ ...payment, terminalEndpoint: 'http://10.1.1.1:8080' }),
      { state: 'local_match', localOutcome: 'not_recorded', localReportAttempt: 'not_attempted', localReportConfirmation: 'unconfirmed' });
    await assert.rejects(checker.checkLocal({ ...payment, companyId: 'other' }), /komt niet overeen/);
    const changed = createLocalJournalChecker({ directory, safeStorage, terminalEndpoint: 'http://10.1.1.1:8080' });
    await assert.rejects(changed.checkLocal(payment), /komt niet overeen/);
    assert.deepEqual(await fs.readFile(path.join(directory, file)), before);
    assert.throws(() => createLocalJournalChecker({ directory, safeStorage, terminalEndpoint: 'http://8.8.8.8:8080' }), /configuratie/);
  });
});

test('rejects oversized or empty journal files without decrypting, sending or deleting them', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    let decryptions = 0;
    let calls = 0;
    const checker = createLocalJournalChecker({
      directory, terminalEndpoint: endpoint,
      safeStorage: { ...safeStorage, decryptString: value => { decryptions++; return safeStorage.decryptString(value); } },
    });
    const filename = path.join(directory, `${crypto.createHash('sha256').update(payment.transactionId).digest('hex')}.bin`);
    const client = createTerminalClient({
      journal: createTerminalJournal({ directory, safeStorage }), clientId: 'client', secret: 'secret',
      transport: Object.freeze({ endpoint, request: async () => { calls++; } }),
    });
    for (const data of [Buffer.alloc(16385, 1), Buffer.alloc(0)]) {
      await fs.writeFile(filename, data);
      await assert.rejects(checker.checkLocal(payment), /vereist controle/);
      await assert.rejects(client.status(payment), /vereist controle/);
      await assert.rejects(client.startSale(payment), /bestaat al/);
      assert.deepEqual(await fs.readFile(filename), data);
    }
    assert.equal(decryptions, 0);
    assert.equal(calls, 0);
  });
});

test('rejects an oversized encrypted record before creating a journal file', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    const journal = createTerminalJournal({
      directory, safeStorage: { ...safeStorage, encryptString: () => Buffer.alloc(16385, 1) },
    });
    await assert.rejects(journal.claim(payment), /Veilige opslag is mislukt/);
    assert.deepEqual(await fs.readdir(directory), []);
  });
});

test('requires the original company, connector and obligation before checking a transaction', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    const journal = createTerminalJournal({ directory, safeStorage });
    const calls = [];
    const client = createTerminalClient({
      clientId: 'client', secret: 'secret', journal, wait: async () => {},
      transport: Object.freeze({ endpoint, request: async request => {
        calls.push(request);
        return { statusCode: request.method === 'POST' ? 202 : 200,
          body: { transaction_id: payment.transactionId, status: 'PENDING' } };
      } }),
    });
    await client.startSale(payment);
    for (const change of [
      { companyId: 'other' }, { connectorId: 'other' },
      { obligationKind: 'other' }, { obligationId: 'other' },
    ]) {
      await assert.rejects(client.status({ ...payment, ...change }), /komt niet overeen/);
      await assert.rejects(client.startSale({ ...payment, ...change }), /bestaat al/);
    }
    await assert.rejects(client.status({ ...payment, companyId: '' }), /ongeldige verwijzingen/);
    assert.deepEqual(calls.map(call => call.method), ['POST', 'GET', 'GET', 'GET']);
  });
});

test('requires the original terminal address and port before checking a transaction', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    const journal = createTerminalJournal({ directory, safeStorage });
    let calls = 0;
    const clientFor = target => createTerminalClient({
      clientId: 'client', secret: 'secret', journal, wait: async () => {},
      transport: Object.freeze({ endpoint: target, request: async request => {
        calls++;
        return { statusCode: request.method === 'POST' ? 202 : 200,
          body: { transaction_id: payment.transactionId, status: 'PENDING' } };
      } }),
    });
    await clientFor(endpoint).startSale(payment);
    for (const target of ['http://192.168.10.21:8080', 'http://192.168.10.20:8081']) {
      await assert.rejects(clientFor(target).status(payment), /komt niet overeen/);
      await assert.rejects(clientFor(target).startSale(payment), /bestaat al/);
    }
    assert.equal(calls, 4);
  });
});

test('binds the persisted endpoint to the direct HTTP transport destination', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    const journal = createTerminalJournal({ directory, safeStorage });
    const destinations = [];
    const requestImpl = (options, callback) => {
      const request = new EventEmitter();
      request.destroy = error => request.emit('error', error);
      request.end = () => {
        destinations.push([options.hostname, options.port, options.method]);
        queueMicrotask(() => {
          const response = new PassThrough();
          response.statusCode = options.method === 'POST' ? 202 : 200;
          callback(response);
          response.end(JSON.stringify({ transaction_id: payment.transactionId, status: 'PENDING' }));
        });
      };
      return request;
    };
    const clientFor = (address, port) => createTerminalClient({
      clientId: 'client', secret: 'secret', journal, wait: async () => {},
      transport: createTerminalHttpTransport({ address, port, requestImpl }),
    });
    await clientFor('192.168.10.20', 8080).startSale(payment);
    await assert.rejects(clientFor('192.168.10.21', 8080).status(payment), /komt niet overeen/);
    assert.deepEqual(await clientFor('192.168.10.20', 8080).status(payment), { state: 'unverified_terminal_pending' });
    assert.deepEqual(destinations, [
      ['192.168.10.20', 8080, 'POST'], ['192.168.10.20', 8080, 'GET'],
      ['192.168.10.20', 8080, 'GET'], ['192.168.10.20', 8080, 'GET'], ['192.168.10.20', 8080, 'GET'],
    ]);
  });
});

test('keeps older journal entries blocked rather than trusting their missing context', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    const filename = path.join(directory, `${crypto.createHash('sha256').update(payment.transactionId).digest('hex')}.bin`);
    let calls = 0;
    const client = createTerminalClient({
      clientId: 'client', secret: 'secret', journal: createTerminalJournal({ directory, safeStorage }),
      transport: Object.freeze({ endpoint, request: async () => { calls++; } }),
    });
    const checker = createLocalJournalChecker({ directory, safeStorage, terminalEndpoint: endpoint });
    for (const record of [
      { version: 1, transactionId: payment.transactionId, amountCents: payment.amountCents, currency: payment.currency },
      { ...payment, version: 2, terminalEndpoint: undefined },
    ]) {
      const encrypted = safeStorage.encryptString(JSON.stringify(record));
      await fs.writeFile(filename, encrypted);
      await assert.rejects(client.status(payment), /komt niet overeen/);
      await assert.rejects(checker.checkLocal(payment), /komt niet overeen/);
      await assert.rejects(client.startSale(payment), /bestaat al/);
      assert.deepEqual(await fs.readFile(filename), encrypted);
    }
    assert.equal(calls, 0);
    assert.equal((await fs.readdir(directory)).length, 1);
  });
});

test('does not reserve invalid amounts or start without secure storage', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    assert.throws(() => saleBody({ ...payment, amountCents: 9007199254740990 }), /te groot/);
    const journal = createTerminalJournal({ directory, safeStorage });
    assert.throws(() => createTerminalClient({ journal, transport: Object.freeze({ endpoint, request() {} }), clientId: 'x', secret: '' }), /onvolledig/);
    assert.throws(() => createTerminalClient({ journal, transport: { endpoint, request() {} }, clientId: 'x', secret: 'x' }), /onvolledig/);
    assert.throws(() => createTerminalClient({ journal, transport: Object.freeze({ endpoint: 'http://8.8.8.8:8080', request() {} }), clientId: 'x', secret: 'x' }), /onvolledig/);
    assert.throws(() => createTerminalClient({ journal, transport: Object.freeze({ get endpoint() { return endpoint; }, request() {} }), clientId: 'x', secret: 'x' }), /onvolledig/);
    const unavailable = createTerminalJournal({ directory, safeStorage: { isEncryptionAvailable: () => false } });
    await assert.rejects(unavailable.claim(payment), /sleutelopslag/);
    assert.deepEqual(await fs.readdir(directory), []);
  });
});

test('keeps the original transaction details if the caller changes its object during reservation', async () => {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  let sent;
  let reserved;
  const client = createTerminalClient({
    clientId: 'client', secret: 'secret', wait: async () => {},
    journal: { claimDispatchAttempt: async () => {}, claim: async value => { reserved = value; await waiting; }, verify: async () => {},
      recordOutcome: async () => {}, readOutcome: async () => 'not_recorded',
      reportAttemptState: async () => 'not_attempted', claimReportAttempt: async () => {},
      reportConfirmationState: async () => 'unconfirmed', recordReportConfirmation: async () => {} },
    transport: Object.freeze({ endpoint, request: async request => {
      if (request.method === 'POST') sent = request.body;
      return { statusCode: request.method === 'POST' ? 202 : 200,
        body: { transaction_id: payment.transactionId, status: 'PENDING' } };
    } }),
  });
  const input = { ...payment };
  const action = client.startSale(input);
  input.transactionId = 'different';
  input.amountCents = 1;
  input.companyId = 'different';
  release();
  assert.deepEqual(await action, { state: 'unverified_terminal_pending' });
  assert.equal(sent, saleBody(payment));
  assert.deepEqual(reserved, payment);
});

test('follows an asynchronous sale by its original ID and records the unverified final status once', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    const journal = createTerminalJournal({ directory, safeStorage });
    const calls = [];
    const delays = [];
    const client = createTerminalClient({
      clientId: 'client', secret: 'secret', journal, wait: async delay => { delays.push(delay); },
      transport: Object.freeze({ endpoint, request: async request => {
        calls.push(request);
        if (request.method === 'POST') {
          return { statusCode: 202, body: { transaction_id: payment.transactionId, status: 'PENDING' } };
        }
        if (calls.length === 2) {
          return { statusCode: 200, body: { transaction_id: payment.transactionId, status: 'PENDING' } };
        }
        return { statusCode: 200, body: { transaction_id: payment.transactionId, status: 'SUCCESS',
          result: { transaction_id: payment.transactionId, status: 'SUCCESS', rsp_code: '0',
            amount: payment.amountCents, reference_no: 'REF-123', trace_no: '123456', masked_pan: 'not-stored' } } };
      } }),
    });
    assert.deepEqual(await client.startSale(payment), { state: 'unverified_terminal_success' });
    assert.deepEqual(calls.map(call => call.method), ['POST', 'GET', 'GET']);
    assert.ok(calls.slice(1).every(call => call.path === `/transaction/${payment.transactionId}/status`));
    assert.deepEqual(delays, [2000, 10000]);
    const reopened = createTerminalJournal({ directory, safeStorage });
    assert.equal(await reopened.readOutcome(payment), 'unverified_terminal_success');
    assert.deepEqual(await reopened.readOutcomeReferences(payment), { reference_no: 'REF-123', trace_no: '123456' });
    const checker = createLocalJournalChecker({ directory, safeStorage, terminalEndpoint: endpoint });
    const inspector = createTerminalInspector({
      companyId: payment.companyId, connectorId: payment.connectorId, terminal: checker,
      gateway: { inspectPayment: async () => ({
        company_id: payment.companyId, connector_id: payment.connectorId, obligation_kind: payment.obligationKind,
        obligation_id: payment.obligationId, transaction_id: payment.transactionId,
        amount_cents: payment.amountCents, currency: payment.currency, mode: 'live', state: 'review',
      }) },
    });
    assert.deepEqual((await inspector.inspectLocal({
      obligation_kind: payment.obligationKind, obligation_id: payment.obligationId, transaction_id: payment.transactionId,
    })).localReferences, { reference_no: 'REF-123', trace_no: '123456' });
    await assert.rejects(client.startSale(payment), /bestaat al/);
    assert.equal(calls.length, 3);
    for (const name of await fs.readdir(directory)) {
      const contents = await fs.readFile(path.join(directory, name));
      assert.equal(contents.includes('not-stored'), false);
      assert.equal(contents.includes('REF-123'), false);
    }
  });
});

test('does not accept an asynchronous result for a different transaction or amount', async () => {
  for (const result of [
    { transaction_id: 'different', status: 'SUCCESS', rsp_code: '0', amount: payment.amountCents, reference_no: 'OTHER' },
    { transaction_id: payment.transactionId, status: 'SUCCESS', rsp_code: '0', amount: payment.amountCents + 1, reference_no: 'OTHER' },
  ]) {
    await temporaryJournal(async (directory, safeStorage) => {
      const journal = createTerminalJournal({ directory, safeStorage });
      let requests = 0;
      const client = createTerminalClient({
        clientId: 'client', secret: 'secret', journal, wait: async () => {},
        transport: Object.freeze({ endpoint, request: async request => {
          requests++;
          return request.method === 'POST'
            ? { statusCode: 202, body: { transaction_id: payment.transactionId, status: 'PENDING' } }
            : { statusCode: 200, body: { transaction_id: payment.transactionId, status: 'SUCCESS', result } };
        } }),
      });
      assert.deepEqual(await client.startSale(payment), { state: 'review' });
      assert.equal(await journal.readOutcome(payment), 'review');
      assert.equal(await journal.readOutcomeReferences(payment), undefined);
      assert.equal(requests, 2);
    });
  }
});

test('records review and never repeats a sale when asynchronous status cannot be retrieved', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    const journal = createTerminalJournal({ directory, safeStorage });
    const calls = [];
    const client = createTerminalClient({
      clientId: 'client', secret: 'secret', journal, wait: async () => {},
      transport: Object.freeze({ endpoint, request: async request => {
        calls.push(request.method);
        if (request.method === 'POST') {
          return { statusCode: 202, body: { transaction_id: payment.transactionId, status: 'PENDING' } };
        }
        throw new Error('simulated timeout');
      } }),
    });
    await assert.rejects(client.startSale(payment), /status is niet bevestigd/);
    assert.equal(await journal.readOutcome(payment), 'review');
    await assert.rejects(client.startSale(payment), /bestaat al/);
    assert.deepEqual(calls, ['POST', 'GET']);
  });
});

test('reports an asynchronous success as unverified, never as a booked payment', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    const journal = createTerminalJournal({ directory, safeStorage });
    const job = {
      mode: 'live', state: 'dispatched', company_id: payment.companyId, connector_id: payment.connectorId,
      obligation_kind: payment.obligationKind, obligation_id: payment.obligationId,
      transaction_id: payment.transactionId, amount_cents: payment.amountCents, currency: payment.currency,
    };
    const calls = [];
    const terminal = createTerminalClient({
      clientId: 'client', secret: 'secret', journal, wait: async () => {},
      transport: Object.freeze({ endpoint, request: async request => {
        calls.push(request.method);
        if (request.method === 'POST') {
          return { statusCode: 202, body: { transaction_id: payment.transactionId, status: 'PENDING' } };
        }
        return { statusCode: 200, body: { transaction_id: payment.transactionId, status: 'SUCCESS',
          result: { transaction_id: payment.transactionId, status: 'SUCCESS', rsp_code: '0',
            amount: payment.amountCents } } };
      } }),
    });
    const reports = [];
    const worker = createTerminalWorker({
      companyId: payment.companyId, connectorId: payment.connectorId, terminal,
      gateway: {
        dispatchPayment: async () => job,
        reportPayment: async value => {
          reports.push(value.report);
          return { ...job, state: 'review', terminal_report: value.report };
        },
      },
    });
    assert.deepEqual(await worker.executeOnce({
      obligation_kind: job.obligation_kind, obligation_id: job.obligation_id, transaction_id: job.transaction_id,
      amount_cents: payment.amountCents, currency: payment.currency,
    }), { transactionId: payment.transactionId, report: 'unverified_terminal_success' });
    assert.deepEqual(calls, ['POST', 'GET']);
    assert.deepEqual(reports, ['unverified_terminal_success']);
    assert.equal(await journal.reportConfirmationState(payment), 'confirmed');
    assert.equal(worker.status().phase, 'halted');
  });
});

test('reports uncertain asynchronous status for review without a second sale', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    const journal = createTerminalJournal({ directory, safeStorage });
    const job = {
      mode: 'live', state: 'dispatched', company_id: payment.companyId, connector_id: payment.connectorId,
      obligation_kind: payment.obligationKind, obligation_id: payment.obligationId,
      transaction_id: payment.transactionId, amount_cents: payment.amountCents, currency: payment.currency,
    };
    const calls = [];
    const terminal = createTerminalClient({
      clientId: 'client', secret: 'secret', journal, wait: async () => {},
      transport: Object.freeze({ endpoint, request: async request => {
        calls.push(request.method);
        if (request.method === 'POST') {
          return { statusCode: 202, body: { transaction_id: payment.transactionId, status: 'PENDING' } };
        }
        throw new Error('simulated timeout');
      } }),
    });
    const reports = [];
    const worker = createTerminalWorker({
      companyId: payment.companyId, connectorId: payment.connectorId, terminal,
      gateway: {
        dispatchPayment: async () => job,
        reportPayment: async value => {
          reports.push(value.report);
          return { ...job, state: 'review', terminal_report: value.report };
        },
      },
    });
    await assert.rejects(worker.executeOnce({
      obligation_kind: job.obligation_kind, obligation_id: job.obligation_id, transaction_id: job.transaction_id,
      amount_cents: payment.amountCents, currency: payment.currency,
    }), /uitkomst is onzeker/);
    assert.deepEqual(calls, ['POST', 'GET']);
    assert.deepEqual(reports, ['review']);
    assert.equal(await journal.readOutcome(payment), 'review');
    assert.equal(await journal.reportConfirmationState(payment), 'confirmed');
    assert.equal(worker.status().phase, 'halted');
  });
});

test('processes a server-issued job through the journal and terminal client without approving it', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    const job = {
      mode: 'live', state: 'dispatched', company_id: 'company', connector_id: 'connector',
      obligation_kind: 'invoice', obligation_id: 'invoice-1', transaction_id: payment.transactionId,
      amount_cents: payment.amountCents, currency: payment.currency,
    };
    let issued = false;
    let sends = 0;
    const methods = [];
    const gateway = {
      dispatchPayment: async () => {
        if (issued) throw new Error('Already dispatched');
        issued = true;
        return { ...job };
      },
      reportPayment: async value => ({ ...job, terminal_report: value.report }),
      inspectPayment: async () => ({ ...job }),
    };
    const terminal = createTerminalClient({
      clientId: 'client', secret: 'secret', journal: createTerminalJournal({ directory, safeStorage }),
      wait: async () => {},
      transport: Object.freeze({ endpoint, request: async request => {
        sends++;
        methods.push(request.method);
        return { statusCode: request.method === 'POST' ? 202 : 200,
          body: { transaction_id: payment.transactionId, status: 'PENDING' } };
      } }),
    });
    const worker = createTerminalWorker({ companyId: 'company', connectorId: 'connector', gateway, terminal });
    const identity = { obligation_kind: job.obligation_kind, obligation_id: job.obligation_id, transaction_id: job.transaction_id };
    assert.deepEqual(await worker.executeOnce({ ...identity, amount_cents: payment.amountCents, currency: payment.currency }), {
      transactionId: payment.transactionId, report: 'unverified_terminal_pending',
    });
    const reopened = createTerminalJournal({ directory, safeStorage });
    assert.equal(await reopened.reportAttemptState(payment), 'attempted');
    assert.equal(await reopened.reportConfirmationState(payment), 'confirmed');
    await assert.rejects(reopened.claimReportAttempt(payment, 'unverified_terminal_pending'), /al geprobeerd/);
    const second = createTerminalWorker({ companyId: 'company', connectorId: 'connector', gateway, terminal });
    await assert.rejects(second.executeOnce({ ...identity, amount_cents: payment.amountCents, currency: payment.currency }), /uitgifte is al geprobeerd/);
    assert.deepEqual(await second.inspectLocal(identity), {
      transactionId: payment.transactionId, localRegistration: 'matches', localOutcome: 'unverified_terminal_pending',
      localReportAttempt: 'attempted', localReportConfirmation: 'confirmed',
    });
    assert.equal(sends, 4);
    assert.deepEqual(await second.inspectExisting(identity), {
      transactionId: payment.transactionId, report: 'unverified_terminal_pending',
    });
    assert.equal(sends, 5);
    assert.deepEqual(methods, ['POST', 'GET', 'GET', 'GET', 'GET']);
    assert.equal(worker.status().phase, 'halted');
    const otherCompany = createTerminalWorker({
      companyId: 'other', connectorId: 'connector', terminal,
      gateway: {
        dispatchPayment: async () => { throw new Error('must not dispatch'); },
        reportPayment: async () => { throw new Error('must not report'); },
        inspectPayment: async () => ({ ...job, company_id: 'other' }),
      },
    });
    await assert.rejects(otherCompany.inspectLocal(identity), /komt niet overeen/);
    await assert.rejects(otherCompany.inspectExisting(identity), /komt niet overeen/);
    assert.equal(sends, 5);
  });
});

test('an uncertain initial report blocks recovery reporting after restart', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    const job = {
      mode: 'live', state: 'dispatched', company_id: 'company', connector_id: 'connector',
      obligation_kind: 'invoice', obligation_id: 'invoice-1', transaction_id: payment.transactionId,
      amount_cents: payment.amountCents, currency: payment.currency,
    };
    const identity = {
      company_id: 'company', connector_id: 'connector', obligation_kind: 'invoice',
      obligation_id: 'invoice-1', transaction_id: payment.transactionId,
    };
    let reports = 0;
    const registration = {
      dispatchPayment: async () => job,
      inspectPayment: async () => job,
      reportPayment: async () => { reports++; throw new Error('timeout'); },
    };
    const terminal = createTerminalClient({
      clientId: 'client', secret: 'secret', journal: createTerminalJournal({ directory, safeStorage }),
      wait: async () => {},
      transport: Object.freeze({ endpoint, request: async request => ({
        statusCode: request.method === 'POST' ? 202 : 200,
        body: { transaction_id: payment.transactionId, status: 'PENDING' },
      }) }),
    });
    const worker = createTerminalWorker({ companyId: 'company', connectorId: 'connector', gateway: registration, terminal });
    await assert.rejects(worker.executeOnce({ ...identity, amount_cents: payment.amountCents, currency: payment.currency }), /statusmelding is niet bevestigd/);
    assert.equal(await createTerminalJournal({ directory, safeStorage }).reportConfirmationState(payment), 'unconfirmed');
    const recovery = createLiveRecoveryReporter({
      registration, journalDirectory: directory, safeStorage,
      terminalSettings: { load: async () => ({ address: '192.168.10.20', port: 8080 }) },
    });
    await assert.rejects(recovery.report(identity, 'unverified_terminal_pending'), /al geprobeerd/);
    assert.equal(reports, 1);
  });
});

test('follows a confirmed pending transaction without another sale and records the unverified result', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    const journal = createTerminalJournal({ directory, safeStorage });
    const job = {
      mode: 'live', state: 'dispatched', company_id: payment.companyId, connector_id: payment.connectorId,
      obligation_kind: payment.obligationKind, obligation_id: payment.obligationId,
      transaction_id: payment.transactionId, amount_cents: payment.amountCents, currency: payment.currency,
    };
    const identity = { obligation_kind: job.obligation_kind, obligation_id: job.obligation_id, transaction_id: job.transaction_id };
    let remote = { ...job };
    const calls = [];
    const reports = [];
    let final = false;
    const gateway = {
      dispatchPayment: async () => ({ ...job }),
      inspectPayment: async () => ({ ...remote }),
      reportPayment: async value => {
        reports.push(value.report);
        remote = { ...job, state: value.report === 'unverified_terminal_pending' ? 'dispatched' : 'review',
          terminal_report: value.report };
        return { ...remote };
      },
    };
    const makeClient = () => createTerminalClient({
      clientId: 'client', secret: 'secret', journal: createTerminalJournal({ directory, safeStorage }),
      wait: async () => {},
      transport: Object.freeze({ endpoint, request: async request => {
        calls.push([request.method, request.path]);
        if (request.method === 'POST') return { statusCode: 202, body: { transaction_id: payment.transactionId, status: 'PENDING' } };
        return { statusCode: 200, body: final
          ? { transaction_id: payment.transactionId, status: 'SUCCESS',
            result: { transaction_id: payment.transactionId, status: 'SUCCESS', rsp_code: '0',
              amount: payment.amountCents, reference_no: 'REF-456', trace_no: '654321', masked_pan: 'not-stored' } }
          : { transaction_id: payment.transactionId, status: 'PENDING' } };
      } }),
    });
    const initial = createTerminalWorker({ companyId: payment.companyId, connectorId: payment.connectorId, gateway, terminal: makeClient() });
    assert.equal((await initial.executeOnce({ ...identity, amount_cents: payment.amountCents, currency: payment.currency })).report, 'unverified_terminal_pending');
    const worker = createTerminalWorker({ companyId: payment.companyId, connectorId: payment.connectorId, gateway, terminal: makeClient() });
    const pendingRemote = remote;
    remote = { ...job };
    const beforeInvalid = calls.length;
    await assert.rejects(worker.continuePending(identity), /vereist controle/);
    assert.equal(calls.length, beforeInvalid);
    remote = pendingRemote;
    assert.equal((await worker.continuePending(identity)).report, 'unverified_terminal_pending');
    final = true;
    assert.equal((await worker.continuePending(identity)).report, 'unverified_terminal_success');
    assert.deepEqual(reports, ['unverified_terminal_pending', 'unverified_terminal_success']);
    assert.equal(calls.filter(([method]) => method === 'POST').length, 1);
    assert.ok(calls.filter(([method]) => method === 'GET')
      .every(([, requestPath]) => requestPath === `/transaction/${payment.transactionId}/status`));
    assert.deepEqual(await journal.pendingFollowUpState(payment), {
      outcome: 'unverified_terminal_success', attempt: 'attempted', confirmation: 'confirmed',
    });
    const inspector = createLocalJournalChecker({ directory, safeStorage, terminalEndpoint: endpoint });
    assert.deepEqual((await inspector.checkLocal(payment)).localFollowUp, {
      outcome: 'unverified_terminal_success', attempt: 'attempted', confirmation: 'confirmed',
    });
    assert.deepEqual((await inspector.checkLocal(payment)).localReferences,
      { reference_no: 'REF-456', trace_no: '654321' });
    await assert.rejects(worker.continuePending(identity), /vereist controle/);
    assert.equal(reports.length, 2);
  });
});

test('never retries an uncertain follow-up report and requires a confirmed initial report', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    const journal = createTerminalJournal({ directory, safeStorage });
    await journal.claim(payment);
    await journal.recordOutcome(payment, 'unverified_terminal_pending');
    await journal.claimReportAttempt(payment, 'unverified_terminal_pending');
    await assert.rejects(journal.readPendingFollowUp(payment), /niet bevestigd/);
    await journal.recordReportConfirmation(payment, 'unverified_terminal_pending');
    const job = {
      mode: 'live', state: 'dispatched', company_id: payment.companyId, connector_id: payment.connectorId,
      obligation_kind: payment.obligationKind, obligation_id: payment.obligationId,
      transaction_id: payment.transactionId, amount_cents: payment.amountCents, currency: payment.currency,
    };
    const identity = { obligation_kind: job.obligation_kind, obligation_id: job.obligation_id, transaction_id: job.transaction_id };
    let gets = 0;
    let reports = 0;
    const makeWorker = () => createTerminalWorker({
      companyId: payment.companyId, connectorId: payment.connectorId,
      gateway: {
        dispatchPayment: async () => { throw new Error('must not dispatch'); },
        inspectPayment: async () => ({ ...job, terminal_report: 'unverified_terminal_pending' }),
        reportPayment: async () => { reports++; throw new Error('timeout'); },
      },
      terminal: createTerminalClient({
        clientId: 'client', secret: 'secret', journal: createTerminalJournal({ directory, safeStorage }),
        transport: Object.freeze({ endpoint, request: async request => {
          assert.equal(request.method, 'GET');
          gets++;
          return { statusCode: 200, body: { transaction_id: payment.transactionId, status: 'SUCCESS',
            result: { transaction_id: payment.transactionId, status: 'SUCCESS', rsp_code: '0', amount: payment.amountCents } } };
        } }),
      }),
    });
    await assert.rejects(makeWorker().continuePending(identity), /timeout/);
    await assert.rejects(makeWorker().continuePending(identity), /al geprobeerd/);
    assert.equal(gets, 1);
    assert.equal(reports, 1);
    assert.deepEqual(await journal.pendingFollowUpState(payment), {
      outcome: 'unverified_terminal_success', attempt: 'attempted', confirmation: 'unconfirmed',
    });
    await assert.rejects(journal.recordPendingFollowUpConfirmation({ ...payment, companyId: 'other' },
      'unverified_terminal_success'), /komt niet overeen/);
  });
});

test('allows only one durable follow-up report reservation across connector instances', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    const journal = createTerminalJournal({ directory, safeStorage });
    await journal.claim(payment);
    await journal.recordOutcome(payment, 'unverified_terminal_pending');
    await journal.claimReportAttempt(payment, 'unverified_terminal_pending');
    await journal.recordReportConfirmation(payment, 'unverified_terminal_pending');
    await journal.recordPendingFollowUp(payment, 'review');
    const other = createTerminalJournal({ directory, safeStorage });
    const results = await Promise.allSettled([
      journal.claimPendingFollowUpReport(payment, 'review'),
      other.claimPendingFollowUpReport(payment, 'review'),
    ]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.match(results.find(result => result.status === 'rejected').reason.message, /al geprobeerd/);
    await journal.recordPendingFollowUpConfirmation(payment, 'review');
    const files = await fs.readdir(directory);
    const filename = path.join(directory, files.find(name => name.endsWith('.pending-report-confirmation')));
    await fs.writeFile(filename, Buffer.from('damaged'));
    await assert.rejects(journal.pendingFollowUpState(payment), /vereist controle/);
    await assert.rejects(other.claimPendingFollowUpReport(payment, 'review'), /al geprobeerd/);
  });
});

test('inspection without a matching local journal does not contact the terminal', async () => {
  await temporaryJournal(async (directory, safeStorage) => {
    let calls = 0;
    const job = {
      mode: 'live', state: 'review', company_id: 'company', connector_id: 'connector',
      obligation_kind: 'invoice', obligation_id: 'invoice-1', transaction_id: payment.transactionId,
      amount_cents: payment.amountCents, currency: payment.currency,
    };
    const terminal = createTerminalClient({
      clientId: 'client', secret: 'secret', journal: createTerminalJournal({ directory, safeStorage }),
      transport: Object.freeze({ endpoint, request: async () => { calls++; } }),
    });
    const worker = createTerminalWorker({
      companyId: 'company', connectorId: 'connector', terminal,
      gateway: {
        dispatchPayment: async () => { throw new Error('must not dispatch'); },
        reportPayment: async () => { throw new Error('must not report'); },
        inspectPayment: async () => job,
      },
    });
    await assert.rejects(worker.inspectExisting({
      obligation_kind: job.obligation_kind, obligation_id: job.obligation_id, transaction_id: job.transaction_id,
    }), /Geen lokale betaalopdracht/);
    await assert.rejects(worker.inspectLocal({
      obligation_kind: job.obligation_kind, obligation_id: job.obligation_id, transaction_id: job.transaction_id,
    }), /Geen lokale betaalopdracht/);
    assert.equal(calls, 0);
  });
});
