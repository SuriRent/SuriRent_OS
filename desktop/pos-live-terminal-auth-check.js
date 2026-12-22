'use strict';

const crypto = require('node:crypto');
const { signedHeaders } = require('./pos-middleware');
const { createTerminalAuthCheckHttpTransport } = require('./pos-terminal-http');
const { validTerminalEndpoint } = require('./pos-terminal-endpoint');

function createTerminalAuthProbe({ transport, clientId, secret,
                                   now = () => Math.floor(Date.now() / 1000),
                                   nonce = () => crypto.randomBytes(16).toString('hex') }) {
  const endpoint = transport && Object.getOwnPropertyDescriptor(transport, 'endpoint')?.value;
  const request = transport && Object.getOwnPropertyDescriptor(transport, 'request')?.value;
  if (!transport || !Object.isFrozen(transport) || !validTerminalEndpoint(endpoint)
      || typeof request !== 'function' || typeof now !== 'function'
      || typeof nonce !== 'function') {
    throw new Error('De ondertekende terminalcontrole is niet beschikbaar.');
  }

  return async function check() {
    const path = '/basket/status';
    const headers = signedHeaders({
      clientId, secret, method: 'GET', path, body: '', timestamp: now(), nonce: nonce(),
    });
    const response = await request.call(transport, { method: 'GET', path, headers, body: '' });
    const statusCode = response?.statusCode;
    if (statusCode === 200) return { state: 'accepted' };
    if (statusCode === 401 || statusCode === 403) {
      const serverTime = response.body?.server_time;
      return Number.isSafeInteger(serverTime) && serverTime > 0
        ? { state: 'rejected', statusCode, serverTime }
        : { state: 'rejected', statusCode };
    }
    if (Number.isSafeInteger(statusCode) && statusCode >= 100 && statusCode <= 599) {
      return { state: 'inconclusive', statusCode };
    }
    throw new Error('De terminal gaf geen geldige HTTP-status terug.');
  };
}

async function checkConfiguredTerminalAuthentication({
  loadSettings, store, confirm, isClosing,
  createTransport = createTerminalAuthCheckHttpTransport,
  now, nonce,
}) {
  const settings = await loadSettings();
  if (!settings || isClosing()) throw new Error('Sla eerst de terminalinstellingen op.');
  const endpoint = `http://${settings.address}:${settings.port}`;
  const credentials = await store.readUnverifiedCredentials(endpoint);
  if (!credentials || credentials.authRequired !== true) {
    throw new Error('Een lokale terminalregistratie met authenticatie ontbreekt.');
  }
  if (!await confirm(settings)) return { state: 'cancelled' };

  const current = await loadSettings();
  if (isClosing() || !current || current.address !== settings.address || current.port !== settings.port) {
    throw new Error('De terminalinstellingen zijn gewijzigd of de app wordt afgesloten.');
  }
  const currentCredentials = await store.readUnverifiedCredentials(endpoint);
  if (!currentCredentials || currentCredentials.clientId !== credentials.clientId
      || currentCredentials.secret !== credentials.secret || currentCredentials.authRequired !== true) {
    throw new Error('De lokale terminalregistratie is gewijzigd.');
  }

  const transport = createTransport({
    address: settings.address, port: Number(settings.port), timeoutMs: 10000,
  });
  return createTerminalAuthProbe({
    transport, clientId: credentials.clientId, secret: credentials.secret, now, nonce,
  })();
}

module.exports = { createTerminalAuthProbe, checkConfiguredTerminalAuthentication };
