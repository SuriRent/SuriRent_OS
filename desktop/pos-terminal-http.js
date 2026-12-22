'use strict';

const http = require('node:http');
const { isPrivateIPv4, validTerminalEndpoint } = require('./pos-terminal-endpoint');
const { createPairBody } = require('./pos-terminal-pairing-store');

const STATUS_PATH = /^\/transaction\/[A-Za-z0-9_-]{1,128}\/status$/;
const MAX_RESPONSE_BYTES = 65536;
const DEFAULT_STATUS_TIMEOUT_MS = 10000;
const DEFAULT_TRANSACTION_TIMEOUT_MS = 100000;

function copySignedHeaders(headers) {
  if (!headers || typeof headers !== 'object') throw new Error('Ondertekening ontbreekt.');
  const outgoing = {};
  for (const key of ['X-Pos-Client', 'X-Pos-Ts', 'X-Pos-Nonce', 'X-Pos-Sig']) {
    if (typeof headers[key] !== 'string' || !headers[key]) throw new Error('Ondertekening ontbreekt.');
    outgoing[key] = headers[key];
  }
  return outgoing;
}

function createDirectJsonTransport({ address, port = 8080, timeoutMs = 30000, requestImpl = http.request }) {
  if (!isPrivateIPv4(address) || !Number.isInteger(port) || port < 1 || port > 65535
      || !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120000
      || typeof requestImpl !== 'function') {
    throw new Error('Ongeldige lokale pinautomaatconfiguratie.');
  }

  function send({ method, path, headers, body, timeoutMs: requestTimeoutMs = timeoutMs }) {
    if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 1000 || requestTimeoutMs > 120000) {
      throw new Error('Ongeldige time-out voor pinautomaatverzoek.');
    }
    return new Promise((resolve, reject) => {
      let timer;
      let finished = false;
      function finish(error, result) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(result);
      }
      const req = requestImpl({ hostname: address, port, method, path, headers, agent: false }, res => {
        const chunks = [];
        let length = 0;
        res.on('data', chunk => {
          length += chunk.length;
          if (length > MAX_RESPONSE_BYTES) {
            res.destroy(new Error('Het antwoord van de pinautomaat is te groot.'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', error => finish(error));
        res.on('aborted', () => finish(new Error('Het antwoord van de pinautomaat is afgebroken.')));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            finish(null, { statusCode: res.statusCode, body: parsed });
          } catch (error) {
            finish(new Error('Het antwoord van de pinautomaat is ongeldig.', { cause: error }));
          }
        });
      });
      timer = setTimeout(() => req.destroy(new Error('De pinautomaat reageert niet op tijd.')), requestTimeoutMs);
      req.on('error', error => finish(error));
      req.end(body, 'utf8');
    });
  }

  return { endpoint: `http://${address}:${port}`, send };
}

function createTerminalHttpTransport(options) {
  const statusTimeoutMs = options.timeoutMs ?? DEFAULT_STATUS_TIMEOUT_MS;
  const transactionTimeoutMs = options.transactionTimeoutMs ?? DEFAULT_TRANSACTION_TIMEOUT_MS;
  const { endpoint, send } = createDirectJsonTransport({ ...options, timeoutMs: statusTimeoutMs });
  function request({ method, path, headers, body }) {
    if (!((method === 'POST' && path === '/transaction')
        || (method === 'GET' && STATUS_PATH.test(path)))
        || typeof body !== 'string' || (method === 'GET' && body !== '')
        || !headers || typeof headers !== 'object') {
      throw new Error('Ongeldig verzoek aan de pinautomaat.');
    }
    const outgoing = copySignedHeaders(headers);
    if (method === 'POST') {
      outgoing['Content-Type'] = 'application/json';
      outgoing['Content-Length'] = String(Buffer.byteLength(body, 'utf8'));
    }
    return send({
      method, path, headers: outgoing, body,
      timeoutMs: method === 'POST' ? transactionTimeoutMs : statusTimeoutMs,
    });
  }
  return Object.freeze({ endpoint, request });
}

function createTerminalAuthCheckHttpTransport(options) {
  const { endpoint, send } = createDirectJsonTransport(options);
  function request({ method, path, headers, body }) {
    if (method !== 'GET' || path !== '/basket/status' || body !== '') {
      throw new Error('Ongeldig verzoek aan de pinautomaat.');
    }
    return send({ method, path, headers: copySignedHeaders(headers), body });
  }
  return Object.freeze({ endpoint, request });
}

function createTerminalPairingHttpTransport(options) {
  const { endpoint, send } = createDirectJsonTransport(options);
  function requestPair(body) {
    if (typeof body !== 'string' || Buffer.byteLength(body, 'utf8') > 16384) {
      throw new Error('Ongeldig koppelverzoek.');
    }
    let data;
    try { data = JSON.parse(body); }
    catch { throw new Error('Ongeldig koppelverzoek.'); }
    if (!data || typeof data !== 'object' || Array.isArray(data)
        || Object.keys(data).sort().join(',') !== 'client_name,machine_fingerprint,pairing_code') {
      throw new Error('Ongeldig koppelverzoek.');
    }
    const canonicalBody = createPairBody({
      clientName: data.client_name, machineFingerprint: data.machine_fingerprint, pairingCode: data.pairing_code,
    });
    return send({
      method: 'POST', path: '/pair', body: canonicalBody,
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(canonicalBody, 'utf8')) },
    });
  }
  return Object.freeze({ endpoint, requestPair });
}

function createTerminalHealthHttpTransport(options) {
  const { endpoint, send } = createDirectJsonTransport(options);
  return Object.freeze({
    endpoint,
    checkHealth: () => send({ method: 'GET', path: '/health', headers: {}, body: '' }),
  });
}

async function checkTerminalHealth(transport) {
  const response = await transport.checkHealth();
  if (response?.statusCode !== 200 || response.body?.status !== 'UP'
      || typeof response.body?.busy !== 'boolean') {
    throw new Error('Het antwoord van de pinautomaat is niet bevestigd.');
  }
  return { state: response.body.busy ? 'busy' : 'reachable' };
}

async function checkConfiguredTerminal({ loadSettings, confirm, isClosing, createTransport = createTerminalHealthHttpTransport }) {
  const settings = await loadSettings();
  if (!settings) throw new Error('Sla eerst de pinautomaatinstellingen op.');
  if (!await confirm(settings)) return { state: 'cancelled' };
  const current = await loadSettings();
  if (isClosing() || !current || current.address !== settings.address || current.port !== settings.port) {
    throw new Error('De pinautomaatinstellingen zijn gewijzigd of de app wordt afgesloten.');
  }
  const result = await checkTerminalHealth(createTransport({
    address: settings.address, port: Number(settings.port), timeoutMs: 10000,
  }));
  const after = await loadSettings();
  if (!after || after.address !== settings.address || after.port !== settings.port) {
    throw new Error('De pinautomaatinstellingen zijn gewijzigd.');
  }
  return result;
}

module.exports = {
  createTerminalHttpTransport, createTerminalAuthCheckHttpTransport,
  createTerminalPairingHttpTransport, createTerminalHealthHttpTransport,
  checkTerminalHealth, checkConfiguredTerminal, validTerminalEndpoint,
};
