'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createSimulatorClient, readStatus, saleBody, signedHeaders } = require('./pos-middleware');
const { createSimulator } = require('./pos-middleware-simulator');

const payment = { transactionId: 'txn-123', amountCents: 1025, currency: 'SRD' };

test('signs the exact JSON body and path as specified by the terminal', () => {
  const body = saleBody(payment);
  assert.equal(body, '{"transaction_id":"txn-123","category":"sale","amount":10.25,"currency":"SRD"}');
  const headers = signedHeaders({
    clientId: 'client', secret: 'example-secret', method: 'POST', path: '/transaction',
    body, timestamp: 1700000000, nonce: '0123456789abcdef0123456789abcdef',
  });
  assert.equal(headers['X-Pos-Sig'], 'Htt02BKWNJqUnFyyJVpr0eoME9zoeQakk8hVdH+iyEw=');
  assert.equal(headers['X-Pos-Ts'], '1700000000');
});

test('rejects invalid requests and real transports', () => {
  for (const invalid of [
    { ...payment, amountCents: 0 }, { ...payment, amountCents: 10.1 },
    { ...payment, currency: 'XXX' }, { ...payment, transactionId: '../other' },
  ]) assert.throws(() => saleBody(invalid));
  assert.throws(() => signedHeaders({
    clientId: 'client', secret: '', method: 'GET', path: '/health', timestamp: 1, nonce: '0'.repeat(32),
  }));
  assert.throws(() => createSimulatorClient({ transport: { request() {} }, clientId: 'x', secret: 'y' }));
});

test('submits one sale and queries the same transaction with a fresh nonce', async () => {
  const requests = [];
  let count = 0;
  const transport = {
    simulated: true,
    async request(request) {
      requests.push(request);
      return request.method === 'POST'
        ? { statusCode: 202, body: { status: 'PENDING', transaction_id: 'txn-123' } }
        : { statusCode: 200, body: { status: 'PENDING', transaction_id: 'txn-123' } };
    },
  };
  const client = createSimulatorClient({
    transport, clientId: 'client', secret: 'secret', now: () => 1700000000,
    nonce: () => (++count).toString(16).padStart(32, '0'),
  });
  assert.deepEqual(await client.startSale(payment), { state: 'pending' });
  assert.deepEqual(await client.status(payment), { state: 'pending' });
  assert.equal(requests[1].path, '/transaction/txn-123/status');
  assert.notEqual(requests[0].headers['X-Pos-Nonce'], requests[1].headers['X-Pos-Nonce']);
  assert.equal(requests[1].body, '');
});

test('requires a matching transaction, amount and any returned currency without exposing card data', () => {
  const success = {
    transaction_id: 'txn-123', status: 'SUCCESS',
    result: { transaction_id: 'txn-123', status: 'SUCCESS', rsp_code: '0', amount: 1025, masked_pan: 'private' },
  };
  assert.deepEqual(readStatus(success, payment), { state: 'reported_success' });
  for (const result of [
    { ...success.result, amount: 1026 }, { ...success.result, transaction_id: 'other' },
    { ...success.result, rsp_code: '1' }, { ...success.result, status: 'FAILED' },
    { ...success.result, currency: 'USD' }, { ...success.result, currency: null },
  ]) assert.deepEqual(readStatus({ ...success, result }, payment), { state: 'review' });
  assert.deepEqual(readStatus({ ...success, result: { ...success.result, currency: 'SRD' } }, payment),
    { state: 'reported_success' });
  assert.deepEqual(readStatus({ ...success, currency: 'EUR' }, payment), { state: 'review' });
  assert.deepEqual(readStatus({ ...success, status: 'PENDING', currency: 'EUR' }, payment), { state: 'review' });
  assert.throws(() => readStatus(success, { ...payment, currency: 'XXX' }), /verwacht bedrag/);
  for (const status of ['FAILED', 'TIMEOUT', 'UNKNOWN']) {
    assert.deepEqual(readStatus({ ...success, status }, payment), { state: 'review' });
  }
  assert.deepEqual(readStatus({ ...success, transaction_id: 'other' }, payment), { state: 'review' });
});

test('does not interpret an uncertain start response as an approval or retry it', async () => {
  let calls = 0;
  const client = createSimulatorClient({
    clientId: 'client', secret: 'secret', now: () => 1, nonce: () => '0'.repeat(32),
    transport: { simulated: true, request: async () => { calls++; return { statusCode: 504 }; } },
  });
  assert.deepEqual(await client.startSale(payment), { state: 'review' });
  assert.equal(calls, 1);
});

test('handles a matching synchronous result and treats transport failures as uncertain', async () => {
  const result = { transaction_id: 'txn-123', status: 'SUCCESS', rsp_code: '0', amount: 1025 };
  const transport = { simulated: true, request: async () => ({ statusCode: 200, body: result }) };
  const client = createSimulatorClient({
    transport, clientId: 'client', secret: 'secret', now: () => 1, nonce: () => '0'.repeat(32),
  });
  assert.deepEqual(await client.startSale(payment), { state: 'reported_success' });
  transport.request = async () => { throw new Error('network timeout'); };
  await assert.rejects(client.startSale(payment), /Controleer de bestaande transactie; betaal niet opnieuw/);
});

test('communicates with a simulated terminal and resumes an uncertain request by ID', async () => {
  const options = { clientId: 'client', secret: 'example-secret', now: () => 1700000000 };
  const simulator = createSimulator({ ...options, timeout: true });
  let count = 0;
  const client = createSimulatorClient({
    ...options, transport: simulator, nonce: () => (++count).toString(16).padStart(32, '0'),
  });
  assert.deepEqual(await client.startSale(payment), { state: 'review' });
  assert.deepEqual(await client.status(payment), { state: 'pending' });
  assert.deepEqual(await client.startSale(payment), { state: 'review' });
  assert.deepEqual(await client.status(payment), { state: 'pending' });

  const approved = createSimulatorClient({ ...options, transport: createSimulator(options) });
  assert.deepEqual(await approved.startSale(payment), { state: 'reported_success' });
  assert.deepEqual(await approved.status(payment), { state: 'reported_success' });
});
