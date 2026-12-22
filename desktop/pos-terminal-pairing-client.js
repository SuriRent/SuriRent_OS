'use strict';

const { validTerminalEndpoint } = require('./pos-terminal-endpoint');
const { createPairBody } = require('./pos-terminal-pairing-store');

function createTerminalPairingClient({ transport, store }) {
  const endpoint = transport && Object.getOwnPropertyDescriptor(transport, 'endpoint')?.value;
  const requestPair = transport && Object.getOwnPropertyDescriptor(transport, 'requestPair')?.value;
  if (!transport || !Object.isFrozen(transport) || !validTerminalEndpoint(endpoint)
      || typeof requestPair !== 'function'
      || !store || typeof store.begin !== 'function' || typeof store.complete !== 'function') {
    throw new Error('De terminalkoppeling is niet beschikbaar.');
  }
  let phase = 'ready';

  async function pair(input, { replaceExisting = false } = {}) {
    if (phase !== 'ready') throw new Error('De terminalkoppeling vereist controle; probeer niet automatisch opnieuw.');
    if (!input || typeof input !== 'object') throw new Error('Ongeldige gegevens voor de terminalkoppeling.');
    if (typeof replaceExisting !== 'boolean') throw new Error('Ongeldige herstelactie.');
    const body = createPairBody(input);
    phase = 'preparing';
    try {
      const { attemptId } = await store.begin(endpoint, input.machineFingerprint, { replaceExisting });
      if (typeof attemptId !== 'string' || !/^[0-9a-f]{32}$/.test(attemptId)) {
        throw new Error('De lokale registratie is niet bevestigd.');
      }
      phase = 'pairing';
      const response = await requestPair.call(transport, body);
      phase = 'saving';
      await store.complete({ endpoint, attemptId, response });
      return { state: 'local_pairing_saved_unverified' };
    } catch {
      const step = { preparing: 'voorbereiding', pairing: 'verzoek', saving: 'opslag' }[phase];
      throw new Error(`De terminalkoppeling is niet bevestigd (${step}). Controleer de bestaande registratie; koppel niet opnieuw.`);
    } finally {
      phase = 'halted';
    }
  }

  return Object.freeze({ pair, status: () => ({ phase }) });
}

module.exports = { createTerminalPairingClient };
