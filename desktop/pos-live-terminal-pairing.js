'use strict';

const { randomUUID } = require('node:crypto');
const { createPairBody } = require('./pos-terminal-pairing-store');
const { createTerminalPairingClient } = require('./pos-terminal-pairing-client');
const { createTerminalPairingHttpTransport } = require('./pos-terminal-http');

async function pairConfiguredTerminal({ pairingCode, replaceExisting = false, loadSettings, store, confirm, isClosing,
                                        createTransport = createTerminalPairingHttpTransport,
                                        fingerprint = () => `surirent/${randomUUID()}` }) {
  const settings = await loadSettings();
  if (!settings || isClosing()) throw new Error('Sla eerst de terminalinstellingen op.');
  if (typeof replaceExisting !== 'boolean') throw new Error('Ongeldige herstelactie.');
  const endpoint = `http://${settings.address}:${settings.port}`;
  const input = {
    clientName: settings.name || 'SuriRent POS',
    machineFingerprint: fingerprint(),
    pairingCode,
  };
  createPairBody(input);
  const expectedState = replaceExisting ? 'unverified' : 'absent';
  if ((await store.inspect(endpoint)).state !== expectedState) {
    if (replaceExisting) throw new Error('Alleen een bestaande lokale terminalregistratie kan worden hersteld.');
    throw new Error('Een bestaande terminalregistratie vereist controle. Koppel niet opnieuw.');
  }
  if (!await confirm(settings, { replaceExisting })) return { state: 'cancelled' };
  const current = await loadSettings();
  if (isClosing() || !current || current.address !== settings.address || current.port !== settings.port
      || current.name !== settings.name) {
    throw new Error('De terminalinstellingen zijn gewijzigd of de app wordt afgesloten.');
  }
  if ((await store.inspect(endpoint)).state !== expectedState) {
    throw new Error('De lokale terminalregistratie is gewijzigd; controleer deze handmatig.');
  }
  const transport = createTransport({ address: settings.address, port: Number(settings.port), timeoutMs: 10000 });
  const result = await createTerminalPairingClient({ transport, store }).pair(input, { replaceExisting });
  const credentials = await store.readUnverifiedCredentials(endpoint);
  if (!credentials) throw new Error('De terminalregistratie vereist controle.');
  return { ...result, authRequired: credentials.authRequired };
}

module.exports = { pairConfiguredTerminal };
