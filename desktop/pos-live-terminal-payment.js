'use strict';

const { createTerminalJournal } = require('./pos-terminal-journal');
const { createTerminalClient } = require('./pos-terminal-client');
const { createTerminalWorker } = require('./pos-terminal-worker');
const { createTerminalHttpTransport } = require('./pos-terminal-http');

function createConfiguredPaymentExecutor({ terminalSettings, terminalPairing, safeStorage, journalDirectory,
                                           presence, registration, isClosing,
                                           createTransport = createTerminalHttpTransport }) {
  return async operation => {
    const settings = await terminalSettings.load();
    if (!settings || isClosing()) throw new Error('De pinautomaatinstellingen zijn niet beschikbaar.');
    const endpoint = `http://${settings.address}:${settings.port}`;
    const credentials = await terminalPairing.readUnverifiedCredentials(endpoint);
    const current = await terminalSettings.load();
    if (!credentials || credentials.authRequired !== true || !current
        || current.address !== settings.address || current.port !== settings.port || isClosing()
        || presence.status().phase !== 'connected' || !presence.matchesIdentity(operation.connector_id)) {
      throw new Error('De terminalkoppeling of cloudverbinding vereist controle.');
    }
    const terminal = createTerminalClient({
      transport: createTransport({ address: settings.address, port: Number(settings.port) }),
      journal: createTerminalJournal({ directory: journalDirectory, safeStorage }),
      clientId: credentials.clientId, secret: credentials.secret,
    });
    const worker = createTerminalWorker({
      companyId: operation.company_id, connectorId: operation.connector_id, gateway: registration, terminal,
    });
    return worker.executeOnce(operation);
  };
}

module.exports = { createConfiguredPaymentExecutor };
