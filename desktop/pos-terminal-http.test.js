'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const {
  createTerminalHttpTransport, createTerminalAuthCheckHttpTransport, createTerminalPairingHttpTransport,
  createTerminalHealthHttpTransport, checkTerminalHealth, checkConfiguredTerminal,
} = require('./pos-terminal-http');
const { createPairBody } = require('./pos-terminal-pairing-store');

const headers = { 'X-Pos-Client': 'client', 'X-Pos-Ts': '1', 'X-Pos-Nonce': 'a', 'X-Pos-Sig': 'signature' };

function fakeRequest(response, inspect = () => {}) {
  return (options, callback) => {
    const req = new EventEmitter();
    req.destroy = error => req.emit('error', error);
    req.end = body => {
      inspect(options, body);
      queueMicrotask(() => {
        const res = new PassThrough();
        res.statusCode = response.status;
        callback(res);
        res.end(response.body);
      });
    };
    return req;
  };
}

test('constructs direct local requests without forwarding arbitrary headers', async () => {
  const transport = createTerminalHttpTransport({
    address: '192.168.10.20',
    requestImpl: fakeRequest({ status: 200, body: '{"status":"PENDING"}' }, (options, body) => {
      assert.equal(options.hostname, '192.168.10.20');
      assert.equal(options.port, 8080);
      assert.equal(options.agent, false);
      assert.equal(options.headers['Content-Length'], String(Buffer.byteLength(body)));
      assert.equal(options.headers.Authorization, undefined);
    }),
  });
  assert.equal(transport.endpoint, 'http://192.168.10.20:8080');
  assert.equal(Object.isFrozen(transport), true);
  assert.throws(() => { transport.endpoint = 'http://192.168.10.21:8080'; }, TypeError);
  assert.deepEqual(await transport.request({
    method: 'POST', path: '/transaction', body: '{"amount":10}', headers: { ...headers, Authorization: 'must-not-send' },
  }), { statusCode: 200, body: { status: 'PENDING' } });
});

test('rejects public hosts, alternate endpoints, redirects and oversized responses without retries', async () => {
  for (const address of ['127.0.0.1', '8.8.8.8', 'example.com', '::1']) {
    assert.throws(() => createTerminalHttpTransport({ address }), /configuratie/);
  }
  let calls = 0;
  const transport = createTerminalHttpTransport({
    address: '10.1.2.3', requestImpl: fakeRequest({ status: 302, body: '{}' }, () => { calls++; }),
  });
  assert.throws(() => transport.request({ method: 'GET', path: '/other', body: '', headers }), /Ongeldig verzoek/);
  assert.equal((await transport.request({ method: 'GET', path: '/transaction/txn-1/status', body: '', headers })).statusCode, 302);
  assert.equal(calls, 1);
  const large = createTerminalHttpTransport({
    address: '172.16.0.5', requestImpl: fakeRequest({ status: 200, body: 'x'.repeat(65537) }),
  });
  await assert.rejects(large.request({ method: 'GET', path: '/transaction/txn-1/status', body: '', headers }), /te groot/);
});

test('stops an unanswered request after its deadline', async () => {
  let calls = 0;
  const transport = createTerminalHttpTransport({
    address: '10.1.2.3', timeoutMs: 1000,
    requestImpl: () => {
      calls++;
      const req = new EventEmitter();
      req.end = () => {};
      req.destroy = error => req.emit('error', error);
      return req;
    },
  });
  await assert.rejects(transport.request({
    method: 'GET', path: '/transaction/txn-1/status', body: '', headers,
  }), /reageert niet op tijd/);
  assert.equal(calls, 1);
});

test('allows the documented terminal SDK transaction window', async () => {
  let calls = 0;
  const transport = createTerminalHttpTransport({
    address: '10.1.2.3', timeoutMs: 120000, transactionTimeoutMs: 1000,
    requestImpl: () => {
      calls++;
      const req = new EventEmitter();
      req.end = () => {};
      req.destroy = error => req.emit('error', error);
      return req;
    },
  });
  await assert.rejects(transport.request({
    method: 'POST', path: '/transaction', body: '{}', headers,
  }), /reageert niet op tijd/);
  assert.equal(calls, 1);
});

test('only sends an explicit local health GET and never returns unrelated response fields', async () => {
  let calls = 0;
  const transport = createTerminalHealthHttpTransport({
    address: '192.168.10.20', port: 8080,
    requestImpl: fakeRequest({ status: 200, body: '{"status":"UP","busy":true,"secret":"not-returned"}' },
      (options, body) => {
        calls++;
        assert.equal(options.hostname, '192.168.10.20');
        assert.equal(options.method, 'GET');
        assert.equal(options.path, '/health');
        assert.equal(options.agent, false);
        assert.deepEqual(options.headers, {});
        assert.equal(body, '');
      }),
  });
  assert.equal(calls, 0);
  assert.deepEqual(await checkTerminalHealth(transport), { state: 'busy' });
  assert.equal(calls, 1);
  assert.throws(() => createTerminalHealthHttpTransport({ address: '8.8.8.8' }), /configuratie/);
});

test('signed diagnostic transport allows only basket status and forwards no arbitrary headers', async () => {
  let calls = 0;
  const transport = createTerminalAuthCheckHttpTransport({
    address: '192.168.10.20', port: 9089,
    requestImpl: fakeRequest({ status: 200, body: '{"state":"CLEARED"}' }, (options, body) => {
      calls++;
      assert.equal(options.method, 'GET');
      assert.equal(options.path, '/basket/status');
      assert.deepEqual(options.headers, headers);
      assert.equal(body, '');
    }),
  });
  assert.equal(calls, 0);
  assert.throws(() => transport.request({ method: 'POST', path: '/basket/status', body: '', headers }), /Ongeldig/);
  assert.throws(() => transport.request({ method: 'GET', path: '/transaction', body: '', headers }), /Ongeldig/);
  assert.throws(() => transport.request({ method: 'GET', path: '/basket/status', body: '', headers: {} }), /Ondertekening/);
  assert.deepEqual(await transport.request({
    method: 'GET', path: '/basket/status', body: '', headers: { ...headers, Authorization: 'not-forwarded' },
  }), { statusCode: 200, body: { state: 'CLEARED' } });
  assert.equal(calls, 1);
});

test('does not present malformed responses or redirects as a successful health check', async () => {
  for (const [status, body] of [[302, '{"status":"UP","busy":false}'],
    [200, '{"status":"DOWN","busy":false}'], [200, '{"status":"UP","busy":"false"}']]) {
    let calls = 0;
    const transport = createTerminalHealthHttpTransport({
      address: '10.1.2.3', requestImpl: fakeRequest({ status, body }, () => { calls++; }),
    });
    await assert.rejects(checkTerminalHealth(transport), /niet bevestigd/);
    assert.equal(calls, 1);
  }
});

test('requires confirmation and unchanged saved settings before contacting the terminal', async () => {
  const saved = { address: '192.168.10.20', port: '8080' };
  let settings = saved;
  let calls = 0;
  const options = {
    loadSettings: async () => settings,
    confirm: async () => false,
    isClosing: () => false,
    createTransport: ({ address, port }) => {
      calls++;
      assert.equal(address, saved.address);
      assert.equal(port, 8080);
      return { checkHealth: async () => ({ statusCode: 200, body: { status: 'UP', busy: false } }) };
    },
  };
  assert.deepEqual(await checkConfiguredTerminal(options), { state: 'cancelled' });
  assert.equal(calls, 0);
  await assert.rejects(checkConfiguredTerminal({
    ...options, confirm: async () => { settings = { ...saved, address: '192.168.10.21' }; return true; },
  }), /gewijzigd/);
  assert.equal(calls, 0);
  settings = saved;
  await assert.rejects(checkConfiguredTerminal({ ...options, confirm: async () => true, isClosing: () => true }), /afgesloten/);
  assert.equal(calls, 0);
  assert.deepEqual(await checkConfiguredTerminal({ ...options, confirm: async () => true }), { state: 'reachable' });
  assert.equal(calls, 1);
});

test('does not present a response after saved terminal settings change during the request', async () => {
  let settings = { address: '10.1.2.3', port: '8080' };
  await assert.rejects(checkConfiguredTerminal({
    loadSettings: async () => settings,
    confirm: async () => true,
    isClosing: () => false,
    createTransport: () => ({ checkHealth: async () => {
      settings = { ...settings, port: '8081' };
      return { statusCode: 200, body: { status: 'UP', busy: false } };
    } }),
  }), /gewijzigd/);
});

test('prepares only the bank pairing POST without sending until explicitly called', async () => {
  let calls = 0;
  const body = createPairBody({
    clientName: 'Kassa', machineFingerprint: 'machine-1', pairingCode: 'test-code',
  });
  const transport = createTerminalPairingHttpTransport({
    address: '192.168.10.20', port: 8080,
    requestImpl: fakeRequest({ status: 200, body: '{"client_id":"test-client","secret":"test-secret","auth_required":true}' },
      (options, sent) => {
        calls++;
        assert.equal(options.hostname, '192.168.10.20');
        assert.equal(options.method, 'POST');
        assert.equal(options.path, '/pair');
        assert.equal(options.agent, false);
        assert.deepEqual(options.headers, { 'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(body, 'utf8')) });
        assert.equal(sent, body);
      }),
  });
  assert.equal(transport.endpoint, 'http://192.168.10.20:8080');
  assert.equal(Object.isFrozen(transport), true);
  assert.equal(calls, 0);
  assert.deepEqual(await transport.requestPair(body), {
    statusCode: 200, body: { client_id: 'test-client', secret: 'test-secret', auth_required: true },
  });
  assert.equal(calls, 1);
});

test('pairing transport rejects invalid data, public endpoints and redirects without retrying', async () => {
  assert.throws(() => createTerminalPairingHttpTransport({ address: '8.8.8.8' }), /configuratie/);
  let calls = 0;
  const transport = createTerminalPairingHttpTransport({
    address: '10.1.2.3', requestImpl: fakeRequest({ status: 302, body: '{}' }, () => { calls++; }),
  });
  for (const body of [
    '{', '[]', '{}', JSON.stringify({ client_name: 'Kassa', machine_fingerprint: 'id', pairing_code: 'code', extra: 1 }),
    JSON.stringify({ client_name: 'Kassa', machine_fingerprint: 'id', pairing_code: '' }),
    'x'.repeat(16385),
  ]) {
    assert.throws(() => transport.requestPair(body), /Ongeldig/);
  }
  assert.equal(calls, 0);
  assert.equal((await transport.requestPair(createPairBody({
    clientName: 'Kassa', machineFingerprint: 'id', pairingCode: 'code',
  }))).statusCode, 302);
  assert.equal(calls, 1);
});
