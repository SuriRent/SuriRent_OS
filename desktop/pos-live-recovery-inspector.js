'use strict';

const { createLocalJournalChecker, createTerminalJournal } = require('./pos-terminal-journal');
const { createTerminalClient } = require('./pos-terminal-client');
const { createTerminalHttpTransport } = require('./pos-terminal-http');
const { createTerminalInspector } = require('./pos-terminal-worker');

function createLiveRecoveryInspector({ registration, terminalSettings, journalDirectory, safeStorage }) {
  async function inspectPreparedInvoice(identity) {
    const invoiceId = identity?.invoice_id;
    const transactionId = identity?.transaction_id;
    const after = identity?.after;
    if (typeof invoiceId !== 'string' || typeof transactionId !== 'string') {
      throw new Error('De POS-voorbereiding is ongeldig.');
    }
    const list = await registration.listPreparedInvoices(after);
    const matches = list.operations.filter(row => row.invoice_id === invoiceId
      && row.transaction_id === transactionId
      && row.state === 'coordinated_not_dispatchable' && row.dispatch_allowed === false);
    if (matches.length !== 1) {
      throw new Error('De POS-voorbereiding is gewijzigd of niet beschikbaar. Controleer handmatig; start geen betaling.');
    }
    const journal = createTerminalJournal({ directory: journalDirectory, safeStorage });
    const result = await journal.checkObligation({
      companyId: matches[0].company_id, obligationKind: 'invoice', obligationId: matches[0].invoice_id,
    });
    return { invoiceId, transactionId, state: result.state };
  }

  async function inspect(identity) {
    const settings = await terminalSettings.load();
    if (!settings) throw new Error('Lokale pinautomaatinstellingen ontbreken.');
    const endpoint = `http://${settings.address}:${settings.port}`;
    const checker = createLocalJournalChecker({ directory: journalDirectory, safeStorage, terminalEndpoint: endpoint });
    let inspectedPayment;
    const inspector = createTerminalInspector({
      companyId: identity?.company_id,
      connectorId: identity?.connector_id,
      gateway: { inspectPayment: async request => {
        const job = await registration.inspectPayment(request);
        inspectedPayment = { amountCents: job?.amount_cents, currency: job?.currency };
        return job;
      } },
      terminal: checker,
    });
    const result = await inspector.inspectLocal(identity);
    const current = await terminalSettings.load();
    if (!current || current.address !== settings.address || current.port !== settings.port) {
      throw new Error('De pinautomaatinstellingen zijn gewijzigd tijdens de controle.');
    }
    return { ...result, ...inspectedPayment };
  }
  return Object.freeze({ inspect, inspectPreparedInvoice });
}

function createLiveRecoveryReporter({ registration, terminalSettings, journalDirectory, safeStorage }) {
  if (!registration || typeof registration.inspectPayment !== 'function'
      || typeof registration.reportPayment !== 'function') {
    throw new Error('De herstelmelding is niet beschikbaar.');
  }
  const attempted = new Set();
  let busy = false;

  async function report(identity, expectedOutcome) {
    if (busy) throw new Error('De connector is bezig en vereist controle.');
    busy = true;
    try {
      if (!['unverified_terminal_pending', 'unverified_terminal_success', 'review'].includes(expectedOutcome)) {
        throw new Error('De geselecteerde terminalmelding is ongeldig.');
      }
      const expected = {
        company_id: identity?.company_id, connector_id: identity?.connector_id,
        obligation_kind: identity?.obligation_kind, obligation_id: identity?.obligation_id,
        transaction_id: identity?.transaction_id,
      };
      let job;
      const inspector = createLiveRecoveryInspector({
        terminalSettings, journalDirectory, safeStorage,
        registration: { inspectPayment: async request => {
          job = await registration.inspectPayment(request);
          return job;
        } },
      });
      const comparison = await inspector.inspect(expected);
      if (!['unverified_terminal_pending', 'unverified_terminal_success', 'review'].includes(comparison.localOutcome)) {
        throw new Error('Geen lokale terminalmelding beschikbaar. Controleer handmatig; start geen nieuwe betaling.');
      }
      if (comparison.localOutcome !== expectedOutcome) {
        throw new Error('De lokale terminalmelding is gewijzigd. Controleer handmatig; start geen nieuwe betaling.');
      }
      if (comparison.localReportAttempt !== 'not_attempted') {
        throw new Error('Deze melding is al geprobeerd. Controleer de bestaande betaalstatus handmatig.');
      }
      const key = JSON.stringify([expected.company_id, expected.connector_id, expected.obligation_kind,
        expected.obligation_id, expected.transaction_id]);
      if (attempted.has(key)) {
        throw new Error('Deze melding is al geprobeerd. Controleer de bestaande betaalstatus handmatig.');
      }
      const settings = await terminalSettings.load();
      if (!settings) throw new Error('Lokale pinautomaatinstellingen ontbreken.');
      const journal = createTerminalJournal({ directory: journalDirectory, safeStorage });
      const payment = {
        transactionId: expected.transaction_id, amountCents: job.amount_cents, currency: job.currency,
        companyId: expected.company_id, connectorId: expected.connector_id,
        obligationKind: expected.obligation_kind, obligationId: expected.obligation_id,
        terminalEndpoint: `http://${settings.address}:${settings.port}`,
      };
      await journal.claimReportAttempt(payment, expectedOutcome);
      attempted.add(key);
      let acknowledgement;
      try {
        acknowledgement = await registration.reportPayment({ ...expected, report: comparison.localOutcome });
      } catch (error) {
        throw new Error('De herstelmelding is niet bevestigd. Controleer de bestaande betaalstatus handmatig.', { cause: error });
      }
      const expectedState = comparison.localOutcome === 'unverified_terminal_pending' ? 'dispatched' : 'review';
      if (!acknowledgement || acknowledgement.mode !== 'live' || acknowledgement.state !== expectedState
          || acknowledgement.terminal_report !== comparison.localOutcome
          || ['company_id', 'connector_id', 'obligation_kind', 'obligation_id', 'transaction_id']
            .some(field => acknowledgement[field] !== expected[field])
          || acknowledgement.amount_cents !== job.amount_cents || acknowledgement.currency !== job.currency) {
        throw new Error('De herstelmelding is niet bevestigd. Controleer de bestaande betaalstatus handmatig.');
      }
      try {
        await journal.recordReportConfirmation(payment, expectedOutcome);
      } catch (error) {
        throw new Error('De bevestiging kon niet veilig worden vastgelegd. Controleer handmatig; probeer niet opnieuw.', { cause: error });
      }
      return { transactionId: expected.transaction_id, report: comparison.localOutcome };
    } finally {
      busy = false;
    }
  }
  return Object.freeze({ report });
}

function createLiveFollowUpReporter({ registration, terminalSettings, journalDirectory, safeStorage }) {
  if (!registration || typeof registration.inspectPayment !== 'function'
      || typeof registration.reportPayment !== 'function') {
    throw new Error('De vervolgmelding is niet beschikbaar.');
  }
  let busy = false;

  async function report(identity, expectedOutcome) {
    if (busy) throw new Error('De connector is bezig en vereist controle.');
    busy = true;
    try {
      if (!['unverified_terminal_success', 'review'].includes(expectedOutcome)) {
        throw new Error('De geselecteerde vervolgmelding is ongeldig.');
      }
      const expected = {
        company_id: identity?.company_id, connector_id: identity?.connector_id,
        obligation_kind: identity?.obligation_kind, obligation_id: identity?.obligation_id,
        transaction_id: identity?.transaction_id,
      };
      let job;
      const inspector = createLiveRecoveryInspector({
        terminalSettings, journalDirectory, safeStorage,
        registration: { inspectPayment: async request => {
          job = await registration.inspectPayment(request);
          return job;
        } },
      });
      const comparison = await inspector.inspect(expected);
      if (job.state !== 'dispatched' || job.terminal_report !== 'unverified_terminal_pending'
          || comparison.localOutcome !== 'unverified_terminal_pending'
          || comparison.localReportConfirmation !== 'confirmed'
          || comparison.localFollowUp?.outcome !== expectedOutcome
          || comparison.localFollowUp?.attempt !== 'not_attempted'
          || comparison.localFollowUp?.confirmation !== 'unconfirmed') {
        throw new Error('De vervolgmelding vereist handmatige controle. Start geen nieuwe betaling.');
      }
      const settings = await terminalSettings.load();
      if (!settings) throw new Error('Lokale pinautomaatinstellingen ontbreken.');
      const journal = createTerminalJournal({ directory: journalDirectory, safeStorage });
      const payment = {
        transactionId: expected.transaction_id, amountCents: job.amount_cents, currency: job.currency,
        companyId: expected.company_id, connectorId: expected.connector_id,
        obligationKind: expected.obligation_kind, obligationId: expected.obligation_id,
        terminalEndpoint: `http://${settings.address}:${settings.port}`,
      };
      await journal.claimPendingFollowUpReport(payment, expectedOutcome);
      const current = await terminalSettings.load();
      if (!current || current.address !== settings.address || current.port !== settings.port) {
        throw new Error('De pinautomaatinstellingen zijn gewijzigd. Controleer handmatig; probeer niet opnieuw.');
      }
      let acknowledgement;
      try {
        acknowledgement = await registration.reportPayment({ ...expected, report: expectedOutcome });
      } catch (error) {
        throw new Error('De vervolgmelding is niet bevestigd. Controleer handmatig; probeer niet opnieuw.', { cause: error });
      }
      if (!acknowledgement || acknowledgement.mode !== 'live' || acknowledgement.state !== 'review'
          || acknowledgement.terminal_report !== expectedOutcome
          || ['company_id', 'connector_id', 'obligation_kind', 'obligation_id', 'transaction_id']
            .some(field => acknowledgement[field] !== expected[field])
          || acknowledgement.amount_cents !== job.amount_cents || acknowledgement.currency !== job.currency) {
        throw new Error('De vervolgmelding is niet bevestigd. Controleer handmatig; probeer niet opnieuw.');
      }
      await journal.recordPendingFollowUpConfirmation(payment, expectedOutcome);
      return { transactionId: expected.transaction_id, report: expectedOutcome };
    } finally {
      busy = false;
    }
  }
  return Object.freeze({ report });
}

function createLivePendingStatusChecker({ registration, terminalSettings, terminalPairing, journalDirectory, safeStorage,
                                          isClosing = () => false, createTransport = createTerminalHttpTransport }) {
  if (!registration || typeof registration.inspectPayment !== 'function'
      || !terminalPairing || typeof terminalPairing.readUnverifiedCredentials !== 'function'
      || typeof isClosing !== 'function' || typeof createTransport !== 'function') {
    throw new Error('De controle van de lopende transactie is niet beschikbaar.');
  }
  let busy = false;

  async function check(identity, approvedSettings) {
    if (busy) throw new Error('De connector is bezig en vereist controle.');
    busy = true;
    try {
      const expected = {
        company_id: identity?.company_id, connector_id: identity?.connector_id,
        obligation_kind: identity?.obligation_kind, obligation_id: identity?.obligation_id,
        transaction_id: identity?.transaction_id,
      };
      async function currentSettings() {
        const settings = await terminalSettings.load();
        if (isClosing() || !settings || !approvedSettings
            || settings.address !== approvedSettings.address || settings.port !== approvedSettings.port) {
          throw new Error('De pinautomaatinstellingen zijn gewijzigd of de app wordt afgesloten.');
        }
        return settings;
      }
      const settings = await currentSettings();
      let job;
      const inspector = createLiveRecoveryInspector({
        terminalSettings, journalDirectory, safeStorage,
        registration: { inspectPayment: async request => {
          job = await registration.inspectPayment(request);
          return job;
        } },
      });
      const comparison = await inspector.inspect(expected);
      if (job.state !== 'dispatched' || job.terminal_report !== 'unverified_terminal_pending'
          || comparison.localOutcome !== 'unverified_terminal_pending'
          || comparison.localReportConfirmation !== 'confirmed' || comparison.localFollowUp !== undefined) {
        throw new Error('De lopende transactie vereist handmatige controle. Start geen nieuwe betaling.');
      }
      const endpoint = `http://${settings.address}:${settings.port}`;
      const credentials = await terminalPairing.readUnverifiedCredentials(endpoint);
      if (!credentials) throw new Error('Een lokale terminalregistratie ontbreekt.');
      await currentSettings();
      const transport = createTransport({ address: settings.address, port: Number(settings.port) });
      if (!transport || transport.endpoint !== endpoint || typeof transport.request !== 'function') {
        throw new Error('Het pinautomaatadres komt niet overeen.');
      }
      const statusTransport = Object.freeze({
        endpoint,
        request: async request => {
          if (request.method !== 'GET' || request.path !== `/transaction/${expected.transaction_id}/status`) {
            throw new Error('Ongeldig verzoek aan de pinautomaat.');
          }
          await currentSettings();
          const response = await transport.request(request);
          await currentSettings();
          return response;
        },
      });
      const journal = createTerminalJournal({ directory: journalDirectory, safeStorage });
      const terminal = createTerminalClient({
        transport: statusTransport, journal, clientId: credentials.clientId, secret: credentials.secret,
      });
      const result = await terminal.pollPendingFollowUp({
        transactionId: expected.transaction_id, amountCents: job.amount_cents, currency: job.currency,
        companyId: expected.company_id, connectorId: expected.connector_id,
        obligationKind: expected.obligation_kind, obligationId: expected.obligation_id,
      });
      await currentSettings();
      return { transactionId: expected.transaction_id, report: result.state };
    } finally {
      busy = false;
    }
  }
  return Object.freeze({ check });
}

module.exports = {
  createLiveRecoveryInspector, createLiveRecoveryReporter, createLiveFollowUpReporter, createLivePendingStatusChecker,
};
