'use strict';

const crypto = require('node:crypto');
const { readStatus, saleBody, signedHeaders } = require('./pos-middleware');
const { validTerminalEndpoint } = require('./pos-terminal-http');
const { terminalReferences } = require('./pos-terminal-reference');

const STATUS_POLL_DELAYS_MS = [2000, 10000, 30000];

function paymentSnapshot(payment, terminalEndpoint) {
  return {
    transactionId: payment.transactionId, amountCents: payment.amountCents, currency: payment.currency,
    companyId: payment.companyId, connectorId: payment.connectorId,
    obligationKind: payment.obligationKind, obligationId: payment.obligationId, terminalEndpoint,
  };
}

function createTerminalClient({ transport, journal, clientId, secret,
                                now = () => Math.floor(Date.now() / 1000),
                                nonce = () => crypto.randomBytes(16).toString('hex'),
                                wait = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const endpointDescriptor = transport && Object.getOwnPropertyDescriptor(transport, 'endpoint');
  const requestDescriptor = transport && Object.getOwnPropertyDescriptor(transport, 'request');
  if (!transport || !Object.isFrozen(transport) || typeof requestDescriptor?.value !== 'function'
      || !validTerminalEndpoint(endpointDescriptor?.value)
      || !journal || typeof journal.claimDispatchAttempt !== 'function'
      || typeof journal.claim !== 'function' || typeof journal.verify !== 'function'
      || typeof journal.recordOutcome !== 'function' || typeof journal.readOutcome !== 'function'
      || typeof journal.reportAttemptState !== 'function' || typeof journal.claimReportAttempt !== 'function'
      || typeof journal.reportConfirmationState !== 'function' || typeof journal.recordReportConfirmation !== 'function'
      || typeof clientId !== 'string' || !clientId || typeof secret !== 'string' || !secret
      || typeof now !== 'function' || typeof nonce !== 'function' || typeof wait !== 'function') {
    throw new Error('De pinautomaatconfiguratie is onvolledig.');
  }
  const endpoint = endpointDescriptor.value;
  const request = requestDescriptor.value.bind(transport);

  async function send(method, path, body = '') {
    const headers = signedHeaders({ clientId, secret, method, path, body, timestamp: now(), nonce: nonce() });
    try {
      return await request({ method, path, headers, body });
    } catch (error) {
      throw new Error('De uitkomst is onzeker. Controleer de bestaande transactie; start geen nieuwe betaling.', { cause: error });
    }
  }

  function unverified(result) {
    if (result.state === 'reported_success') return { state: 'unverified_terminal_success' };
    if (result.state === 'pending') return { state: 'unverified_terminal_pending' };
    return { state: 'review' };
  }

  async function verifyCurrent(current) {
    saleBody(current);
    await journal.verify(current);
  }

  async function queryStatus(current, includeReferences = false) {
    await verifyCurrent(current);
    const response = await send('GET', `/transaction/${current.transactionId}/status`);
    if (response?.statusCode !== 200) return { state: 'review' };
    const result = unverified(readStatus(response.body, current));
    const references = includeReferences && result.state === 'unverified_terminal_success'
      ? terminalReferences(response.body?.result) : undefined;
    return references ? { ...result, references } : result;
  }

  return {
    async claimDispatchAttempt(payment) {
      await journal.claimDispatchAttempt(paymentSnapshot(payment, endpoint));
    },
    async startSale(payment) {
      const current = paymentSnapshot(payment, endpoint);
      const body = saleBody(current);
      await journal.claim(current);
      const response = await send('POST', '/transaction', body);
      let result = { state: 'review' };
      if (response?.statusCode === 200) {
        result = unverified(readStatus({ transaction_id: response.body?.transaction_id,
          status: response.body?.status, result: response.body }, current));
        if (result.state === 'unverified_terminal_success') {
          const references = terminalReferences(response.body);
          if (references) result.references = references;
        }
      } else if (response?.statusCode === 202 && response.body?.transaction_id === current.transactionId
          && response.body?.status === 'PENDING') result = { state: 'unverified_terminal_pending' };
      if (result.state === 'unverified_terminal_pending') {
        try {
          for (const delay of STATUS_POLL_DELAYS_MS) {
            if (result.state !== 'unverified_terminal_pending') break;
            await wait(delay);
            result = await queryStatus(current, true);
          }
        } catch (error) {
          try { await journal.recordOutcome(current, 'review'); }
          catch (storageError) {
            throw new AggregateError([error, storageError], 'De status en lokale registratie vereisen controle.');
          }
          throw new Error('De terminalstatus is niet bevestigd. Controleer de bestaande betaling; betaal niet opnieuw.', { cause: error });
        }
      }
      await journal.recordOutcome(current, result.state, result.references);
      return { state: result.state };
    },
    async status(payment) {
      const current = paymentSnapshot(payment, endpoint);
      return queryStatus(current);
    },
    async checkLocal(payment) {
      const current = paymentSnapshot(payment, endpoint);
      saleBody(current);
      if (typeof journal.checkLocal !== 'function') throw new Error('De lokale controle is niet beschikbaar.');
      return journal.checkLocal(current);
    },
    async claimReportAttempt(payment, report) {
      const current = paymentSnapshot(payment, endpoint);
      if (!['unverified_terminal_pending', 'unverified_terminal_success', 'review'].includes(report)) {
        throw new Error('De terminalmelding is ongeldig.');
      }
      const outcome = await journal.readOutcome(current);
      if (outcome !== report && !(report === 'review' && outcome === 'not_recorded')) {
        throw new Error('De lokale terminalmelding is gewijzigd. Controleer handmatig; start geen nieuwe betaling.');
      }
      await journal.claimReportAttempt(current, outcome);
    },
    async recordReportConfirmation(payment, report) {
      await journal.recordReportConfirmation(paymentSnapshot(payment, endpoint), report);
    },
    async pollPendingFollowUp(payment) {
      const current = paymentSnapshot(payment, endpoint);
      if (typeof journal.readPendingFollowUp !== 'function' || typeof journal.recordPendingFollowUp !== 'function') {
        throw new Error('De opvolging van de betaalstatus is niet beschikbaar.');
      }
      const existing = await journal.readPendingFollowUp(current);
      if (existing !== 'not_recorded') return { state: existing };
      const result = await queryStatus(current, true);
      if (result.state !== 'unverified_terminal_pending') {
        await journal.recordPendingFollowUp(current, result.state, result.references);
      }
      return { state: result.state };
    },
    async claimPendingFollowUpReport(payment, report) {
      if (typeof journal.claimPendingFollowUpReport !== 'function') {
        throw new Error('De beveiliging van de vervolgmelding is niet beschikbaar.');
      }
      await journal.claimPendingFollowUpReport(paymentSnapshot(payment, endpoint), report);
    },
    async recordPendingFollowUpConfirmation(payment, report) {
      if (typeof journal.recordPendingFollowUpConfirmation !== 'function') {
        throw new Error('De bevestiging van de vervolgmelding is niet beschikbaar.');
      }
      await journal.recordPendingFollowUpConfirmation(paymentSnapshot(payment, endpoint), report);
    },
  };
}

module.exports = { createTerminalClient };
