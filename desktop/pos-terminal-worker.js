'use strict';

const { saleBody } = require('./pos-middleware');
const { validTerminalReferences } = require('./pos-terminal-reference');

const KIND = /^[a-z][a-z0-9_]{0,31}$/;
const REPORTS = new Set(['unverified_terminal_pending', 'unverified_terminal_success', 'review']);

function validId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
    && value === value.trim() && !value.includes('\0');
}

function identityFor(companyId, connectorId, request) {
  if (!request || typeof request.obligation_kind !== 'string' || !KIND.test(request.obligation_kind)
      || !validId(request.obligation_id) || !validId(request.transaction_id)) {
    throw new Error('De betalingsreferentie is ongeldig.');
  }
  return {
    company_id: companyId, connector_id: connectorId, obligation_kind: request.obligation_kind,
    obligation_id: request.obligation_id, transaction_id: request.transaction_id,
  };
}

function paymentFor(identity, job) {
  return {
    transactionId: job.transaction_id, amountCents: job.amount_cents, currency: job.currency,
    companyId: identity.company_id, connectorId: identity.connector_id,
    obligationKind: identity.obligation_kind, obligationId: identity.obligation_id,
  };
}

async function inspectExistingTransaction(identity, gateway, terminal, localOnly) {
  const check = localOnly ? terminal.checkLocal : terminal.status;
  if (typeof gateway.inspectPayment !== 'function' || typeof check !== 'function') {
    throw new Error('De statuscontrole is niet beschikbaar.');
  }
  const job = await gateway.inspectPayment({ ...identity });
  if (!job || job.mode !== 'live' || !['dispatched', 'review'].includes(job.state)
      || Object.keys(identity).some(key => job[key] !== identity[key])) {
    throw new Error('De bestaande betaalopdracht vereist controle.');
  }
  const payment = paymentFor(identity, job);
  saleBody(payment);
  const result = await check.call(terminal, payment);
  if (localOnly) {
    if (result?.state === 'dispatch_attempt_only' && Object.keys(result).length === 1) {
      return { transactionId: payment.transactionId, localRegistration: 'dispatch_attempt_only' };
    }
    if (!result || result.state !== 'local_match') throw new Error('De lokale registratie vereist controle.');
    if (result.localOutcome !== undefined
        && result.localOutcome !== 'not_recorded' && !REPORTS.has(result.localOutcome)) {
      throw new Error('De lokale terminalmelding vereist controle.');
    }
    if (result.localReportAttempt !== undefined
        && !['attempted', 'not_attempted'].includes(result.localReportAttempt)) {
      throw new Error('De lokale herstelmelding vereist controle.');
    }
    if (result.localReportConfirmation !== undefined
        && (!['confirmed', 'unconfirmed'].includes(result.localReportConfirmation)
          || (result.localReportConfirmation === 'confirmed' && result.localReportAttempt !== 'attempted'))) {
      throw new Error('De lokale bevestiging van de statusmelding vereist controle.');
    }
    if (result.localFollowUp !== undefined
        && (result.localOutcome !== 'unverified_terminal_pending' || result.localReportConfirmation !== 'confirmed'
          || !result.localFollowUp || !['unverified_terminal_success', 'review'].includes(result.localFollowUp.outcome)
          || !['attempted', 'not_attempted'].includes(result.localFollowUp.attempt)
          || !['confirmed', 'unconfirmed'].includes(result.localFollowUp.confirmation)
          || (result.localFollowUp.confirmation === 'confirmed' && result.localFollowUp.attempt !== 'attempted'))) {
      throw new Error('De lokale vervolgstatus vereist controle.');
    }
    if (result.localReferences !== undefined
        && (!validTerminalReferences(result.localReferences)
          || (result.localOutcome !== 'unverified_terminal_success'
            && result.localFollowUp?.outcome !== 'unverified_terminal_success'))) {
      throw new Error('De lokale terminalreferenties vereisen controle.');
    }
    return { transactionId: payment.transactionId, localRegistration: 'matches',
      ...(result.localOutcome !== undefined ? { localOutcome: result.localOutcome } : {}),
      ...(result.localReportAttempt !== undefined ? { localReportAttempt: result.localReportAttempt } : {}),
      ...(result.localReportConfirmation !== undefined ? { localReportConfirmation: result.localReportConfirmation } : {}),
      ...(result.localFollowUp !== undefined ? { localFollowUp: result.localFollowUp } : {}),
      ...(result.localReferences !== undefined ? { localReferences: result.localReferences } : {}) };
  }
  if (!result || !REPORTS.has(result.state)) throw new Error('Het terminalresultaat is ongeldig.');
  return { transactionId: payment.transactionId, report: result.state };
}

function createTerminalInspector({ companyId, connectorId, gateway, terminal }) {
  if (!validId(companyId) || !validId(connectorId)
      || !gateway || typeof gateway.inspectPayment !== 'function'
      || !terminal || (typeof terminal.status !== 'function' && typeof terminal.checkLocal !== 'function')) {
    throw new Error('De statuscontrole is niet beschikbaar.');
  }
  let phase = 'ready';
  async function inspect(request, localOnly) {
    if (phase === 'inspecting') throw new Error('De connector is bezig en vereist controle.');
    phase = 'inspecting';
    try {
      return await inspectExistingTransaction(identityFor(companyId, connectorId, request), gateway, terminal, localOnly);
    } finally {
      phase = 'halted';
    }
  }
  return {
    inspectExisting: request => inspect(request, false),
    inspectLocal: request => inspect(request, true),
    status: () => ({ phase }),
  };
}

function createTerminalWorker({ companyId, connectorId, gateway, terminal }) {
  if (!validId(companyId) || !validId(connectorId)
      || !gateway || typeof gateway.dispatchPayment !== 'function' || typeof gateway.reportPayment !== 'function'
      || !terminal || typeof terminal.claimDispatchAttempt !== 'function'
      || typeof terminal.startSale !== 'function' || typeof terminal.claimReportAttempt !== 'function'
      || typeof terminal.recordReportConfirmation !== 'function') {
    throw new Error('De connectorconfiguratie is onvolledig.');
  }
  let phase = 'ready';

  async function executeOnce(request) {
    if (phase !== 'ready') throw new Error('De connector vereist controle en start geen nieuwe opdracht.');
    phase = 'dispatching';
    try {
      const identity = identityFor(companyId, connectorId, request);
      const expectedAmount = request.amount_cents;
      const expectedCurrency = request.currency;
      saleBody({ transactionId: identity.transaction_id, amountCents: expectedAmount, currency: expectedCurrency });
      await terminal.claimDispatchAttempt({
        transactionId: identity.transaction_id, amountCents: expectedAmount, currency: expectedCurrency,
        companyId: identity.company_id, connectorId: identity.connector_id,
        obligationKind: identity.obligation_kind, obligationId: identity.obligation_id,
      });
      const job = await gateway.dispatchPayment({
        ...identity, expected_amount_cents: expectedAmount, expected_currency: expectedCurrency,
      });
      if (!job || job.mode !== 'live' || job.state !== 'dispatched'
          || Object.keys(identity).some(key => job[key] !== identity[key]) || 'terminal_report' in job
          || job.amount_cents !== expectedAmount || job.currency !== expectedCurrency) {
        throw new Error('De opgehaalde betaalopdracht vereist controle.');
      }
      const payment = paymentFor(identity, job);
      saleBody(payment);

      phase = 'terminal';
      let report;
      let terminalError;
      let terminalFailed = false;
      try {
        const result = await terminal.startSale(payment);
        if (!result || !REPORTS.has(result.state)) throw new Error('Het terminalresultaat is ongeldig.');
        report = result.state;
      } catch (error) {
        terminalFailed = true;
        terminalError = error;
        report = 'review';
      }

      phase = 'reporting';
      let acknowledgement;
      try {
        await terminal.claimReportAttempt(payment, report);
        acknowledgement = await gateway.reportPayment({ ...identity, report });
        const expectedState = report === 'unverified_terminal_pending' ? 'dispatched' : 'review';
        if (!acknowledgement || acknowledgement.mode !== 'live'
            || Object.keys(identity).some(key => acknowledgement[key] !== identity[key])
            || acknowledgement.amount_cents !== payment.amountCents || acknowledgement.currency !== payment.currency
            || acknowledgement.state !== expectedState || acknowledgement.terminal_report !== report) {
          throw new Error('De status is niet bevestigd.');
        }
        await terminal.recordReportConfirmation(payment, report);
      } catch (error) {
        if (terminalFailed) throw new AggregateError([terminalError, error], 'De betaalopdracht en statusmelding vereisen controle.');
        throw new Error('De statusmelding is niet bevestigd. Controleer de bestaande betaling.', { cause: error });
      }
      if (terminalFailed) {
        throw new Error('De uitkomst is onzeker en vereist controle. Start geen nieuwe betaling.', { cause: terminalError });
      }
      return { transactionId: identity.transaction_id, report };
    } finally {
      phase = 'halted';
    }
  }

  async function inspect(request, localOnly) {
    if (phase !== 'ready' && phase !== 'halted') throw new Error('De connector is bezig en vereist controle.');
    phase = 'inspecting';
    try {
      return await inspectExistingTransaction(identityFor(companyId, connectorId, request), gateway, terminal, localOnly);
    } finally {
      phase = 'halted';
    }
  }

  async function continuePending(request) {
    if (phase !== 'ready' && phase !== 'halted') throw new Error('De connector is bezig en vereist controle.');
    if (typeof gateway.inspectPayment !== 'function' || typeof terminal.pollPendingFollowUp !== 'function'
        || typeof terminal.claimPendingFollowUpReport !== 'function'
        || typeof terminal.recordPendingFollowUpConfirmation !== 'function') {
      throw new Error('De opvolging van de betaalstatus is niet beschikbaar.');
    }
    phase = 'inspecting';
    try {
      const identity = identityFor(companyId, connectorId, request);
      const job = await gateway.inspectPayment({ ...identity });
      if (!job || job.mode !== 'live' || job.state !== 'dispatched'
          || job.terminal_report !== 'unverified_terminal_pending'
          || Object.keys(identity).some(key => job[key] !== identity[key])) {
        throw new Error('De bestaande betaalopdracht vereist controle.');
      }
      const payment = paymentFor(identity, job);
      saleBody(payment);
      phase = 'terminal';
      const result = await terminal.pollPendingFollowUp(payment);
      if (!result || !REPORTS.has(result.state)) throw new Error('Het terminalresultaat is ongeldig.');
      if (result.state === 'unverified_terminal_pending') {
        return { transactionId: identity.transaction_id, report: result.state };
      }
      phase = 'reporting';
      await terminal.claimPendingFollowUpReport(payment, result.state);
      const acknowledgement = await gateway.reportPayment({ ...identity, report: result.state });
      if (!acknowledgement || acknowledgement.mode !== 'live' || acknowledgement.state !== 'review'
          || Object.keys(identity).some(key => acknowledgement[key] !== identity[key])
          || acknowledgement.amount_cents !== payment.amountCents || acknowledgement.currency !== payment.currency
          || acknowledgement.terminal_report !== result.state) {
        throw new Error('De vervolgmelding is niet bevestigd. Controleer de bestaande betaling.');
      }
      await terminal.recordPendingFollowUpConfirmation(payment, result.state);
      return { transactionId: identity.transaction_id, report: result.state };
    } finally {
      phase = 'halted';
    }
  }

  return {
    executeOnce, continuePending, inspectExisting: request => inspect(request, false),
    inspectLocal: request => inspect(request, true),
    status: () => ({ phase }),
  };
}

module.exports = { createTerminalWorker, createTerminalInspector };
