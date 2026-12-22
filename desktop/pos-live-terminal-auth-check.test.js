'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { signedHeaders } = require('./pos-middleware');
const {
  createTerminalAuthProbe, checkConfiguredTerminalAuthentication,
} = require('./pos-live-terminal-auth-check');

const endpoint = 'http://192.168.100.28:9089';
const clientId = 'client-1';
const secret = 'secret-1';

test('sends one signed, read-only basket status request and returns no terminal body', async () => {
  const seen = [];
  const transport = Object.freeze({
    endpoint,
    request: async request => {
      seen.push(request);
      return { statusCode: 200, body: { transaction_id: 'private-data', secret: 'private-secret' } };
    },
  });
  const check = createTerminalAuthProbe({
    transport, clientId, secret, now: () => 1700000000,
    nonce: () => 'a'.repeat(32),
  });

  assert.deepEqual(await check(), { state: 'accepted' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, 'GET');
  assert.equal(seen[0].path, '/basket/status');
  assert.equal(seen[0].body, '');
  assert.deepEqual(seen[0].headers, signedHeaders({
    clientId, secret, method: 'GET', path: seen[0].path, body: '',
    timestamp: 1700000000, nonce: 'a'.repeat(32),
  }));
});

test('reports rejected requests and safe server time without exposing the response body', async () => {
  const transport = Object.freeze({
    endpoint,
    request: async () => ({ statusCode: 401, body: { server_time: 1700000005, secret: 'do-not-return' } }),
  });
  const check = createTerminalAuthProbe({
    transport, clientId, secret, now: () => 1700000000,
    nonce: () => 'b'.repeat(32),
  });
  assert.deepEqual(await check(), { state: 'rejected', statusCode: 401, serverTime: 1700000005 });
});

test('does not interpret other status codes as proof of authentication', async () => {
  const transport = Object.freeze({
    endpoint, request: async () => ({ statusCode: 404, body: { secret: 'do-not-return' } }),
  });
  const check = createTerminalAuthProbe({
    transport, clientId, secret, nonce: () => 'c'.repeat(32),
  });
  assert.deepEqual(await check(), { state: 'inconclusive', statusCode: 404 });
});

test('uses only current saved settings and existing authenticated local credentials after confirmation', async () => {
  const settings = { address: '192.168.100.28', port: '9089' };
  let requests = 0;
  const result = await checkConfiguredTerminalAuthentication({
    loadSettings: async () => settings,
    store: { readUnverifiedCredentials: async value => {
      assert.equal(value, endpoint);
      return { clientId, secret, authRequired: true };
    } },
    confirm: async value => { assert.deepEqual(value, settings); return true; },
    isClosing: () => false,
    now: () => 1700000000, nonce: () => 'd'.repeat(32),
    createTransport: ({ address, port, timeoutMs }) => {
      assert.equal(address, settings.address);
      assert.equal(port, 9089);
      assert.equal(timeoutMs, 10000);
      return Object.freeze({
        endpoint,
        request: async request => {
          requests++;
          assert.equal(request.method, 'GET');
          assert.equal(request.path, '/basket/status');
          return { statusCode: 401, body: { server_time: 1700000000 } };
        },
      });
    },
  });
  assert.deepEqual(result, { state: 'rejected', statusCode: 401, serverTime: 1700000000 });
  assert.equal(requests, 1);
});

test('does not send a probe when canceled or when credentials are not authenticated', async () => {
  let transports = 0;
  const settings = { address: '192.168.100.28', port: '9089' };
  const options = {
    loadSettings: async () => settings,
    store: { readUnverifiedCredentials: async () => ({ clientId, secret, authRequired: true }) },
    confirm: async () => false,
    isClosing: () => false,
    createTransport: () => { transports++; throw new Error('must not create'); },
  };
  assert.deepEqual(await checkConfiguredTerminalAuthentication(options), { state: 'cancelled' });
  await assert.rejects(checkConfiguredTerminalAuthentication({
    ...options,
    confirm: async () => true,
    store: { readUnverifiedCredentials: async () => ({ clientId, secret, authRequired: false }) },
  }), /authenticatie ontbreekt/);
  assert.equal(transports, 0);
});
