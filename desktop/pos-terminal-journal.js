'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { saleBody } = require('./pos-middleware');
const { validTerminalEndpoint } = require('./pos-terminal-http');

const MAX_JOURNAL_BYTES = 16384;
const OUTCOMES = new Set(['unverified_terminal_pending', 'unverified_terminal_success', 'review']);
const REPORT_MARKER = 'SuriRent POS recovery report attempt\n';

function snapshotFor(payment) {
  const snapshot = {
    transactionId: payment?.transactionId, amountCents: payment?.amountCents, currency: payment?.currency,
    companyId: payment?.companyId, connectorId: payment?.connectorId,
    obligationKind: payment?.obligationKind, obligationId: payment?.obligationId,
    terminalEndpoint: payment?.terminalEndpoint,
  };
  const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 128
    && value === value.trim() && !value.includes('\0');
  if (!validId(snapshot.companyId) || !validId(snapshot.connectorId) || !validId(snapshot.obligationId)
      || typeof snapshot.obligationKind !== 'string' || !/^[a-z][a-z0-9_]{0,31}$/.test(snapshot.obligationKind)
      || !validTerminalEndpoint(snapshot.terminalEndpoint)) {
    throw new Error('De lokale betaalopdracht heeft ongeldige verwijzingen.');
  }
  saleBody(snapshot);
  return snapshot;
}

function createTerminalJournal({ directory, safeStorage }) {
  if (!path.isAbsolute(directory)) throw new Error('Ongeldige map voor betaalopdrachten.');

  function fileFor(payment) {
    saleBody(payment);
    return path.join(directory, `${crypto.createHash('sha256').update(payment.transactionId).digest('hex')}.bin`);
  }

  function ensureStorage() {
    if (!safeStorage || !safeStorage.isEncryptionAvailable()
        || (process.platform === 'linux' && (typeof safeStorage.getSelectedStorageBackend !== 'function'
          || safeStorage.getSelectedStorageBackend() === 'basic_text'))) {
      throw new Error('Veilige lokale sleutelopslag is niet beschikbaar.');
    }
  }

  async function claim(payment) {
    ensureStorage();
    const snapshot = snapshotFor(payment);
    const filename = fileFor(snapshot);
    const encrypted = safeStorage.encryptString(JSON.stringify({
      version: 3, ...snapshot,
    }));
    if (!Buffer.isBuffer(encrypted) || !encrypted.length || encrypted.length > MAX_JOURNAL_BYTES) {
      throw new Error('Veilige opslag is mislukt.');
    }
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    let file;
    try {
      file = await fs.open(filename, 'wx', 0o600);
    } catch (error) {
      if (error.code === 'EEXIST') {
        throw new Error('Deze betaalopdracht bestaat al. Controleer de bestaande transactie; start geen nieuwe betaling.');
      }
      throw error;
    }
    try {
      await file.writeFile(encrypted);
      await file.sync();
    } finally {
      await file.close();
    }
  }

  async function readRecord(filename, allowMissing = false) {
    let file;
    try { file = await fs.open(filename, 'r'); }
    catch (error) {
      if (error.code === 'ENOENT') {
        if (allowMissing) return undefined;
        throw new Error('Geen lokale betaalopdracht gevonden; controleer de transactie.');
      }
      throw error;
    }
    let encrypted;
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size === 0 || info.size > MAX_JOURNAL_BYTES) {
        throw new Error('De lokale betaalopdracht vereist controle.');
      }
      const buffer = Buffer.alloc(MAX_JOURNAL_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (!length || length > MAX_JOURNAL_BYTES) throw new Error('De lokale betaalopdracht vereist controle.');
      encrypted = buffer.subarray(0, length);
    } finally {
      await file.close();
    }
    try { return JSON.parse(safeStorage.decryptString(encrypted)); }
    catch (error) { throw new Error('De lokale betaalopdracht vereist controle.', { cause: error }); }
  }

  async function verify(payment) {
    ensureStorage();
    const snapshot = snapshotFor(payment);
    const saved = await readRecord(fileFor(snapshot));
    if (saved?.version !== 3 || Object.keys(snapshot).some(key => saved[key] !== snapshot[key])) {
      throw new Error('De betaalopdracht komt niet overeen met de lokale registratie.');
    }
  }

  async function recordOutcome(payment, outcome) {
    ensureStorage();
    const snapshot = snapshotFor(payment);
    if (!OUTCOMES.has(outcome)) throw new Error('De terminalmelding is ongeldig.');
    await verify(snapshot);
    const encrypted = safeStorage.encryptString(JSON.stringify({ version: 1, ...snapshot, outcome }));
    if (!Buffer.isBuffer(encrypted) || !encrypted.length || encrypted.length > MAX_JOURNAL_BYTES) {
      throw new Error('Veilige opslag is mislukt.');
    }
    let file;
    try { file = await fs.open(`${fileFor(snapshot)}.outcome`, 'wx', 0o600); }
    catch (error) {
      if (error.code === 'EEXIST') throw new Error('De terminalmelding bestaat al en vereist controle.');
      throw error;
    }
    try {
      await file.writeFile(encrypted);
      await file.sync();
    } finally { await file.close(); }
  }

  async function readOutcome(payment) {
    ensureStorage();
    const snapshot = snapshotFor(payment);
    await verify(snapshot);
    const saved = await readRecord(`${fileFor(snapshot)}.outcome`, true);
    if (saved === undefined) return 'not_recorded';
    if (saved?.version !== 1 || Object.keys(snapshot).some(key => saved[key] !== snapshot[key])
        || !OUTCOMES.has(saved.outcome)) {
      throw new Error('De lokale terminalmelding vereist controle.');
    }
    return saved.outcome;
  }

  async function reportAttemptState(payment) {
    ensureStorage();
    const snapshot = snapshotFor(payment);
    await verify(snapshot);
    try {
      await fs.lstat(`${fileFor(snapshot)}.report-attempt`);
      return 'attempted';
    } catch (error) {
      if (error.code === 'ENOENT') return 'not_attempted';
      throw error;
    }
  }

  async function claimReportAttempt(payment, outcome) {
    ensureStorage();
    const snapshot = snapshotFor(payment);
    if (outcome !== 'not_recorded' && !OUTCOMES.has(outcome)) throw new Error('De terminalmelding is ongeldig.');
    if (await readOutcome(snapshot) !== outcome) {
      throw new Error('De lokale terminalmelding is gewijzigd. Controleer handmatig; start geen nieuwe betaling.');
    }
    let file;
    try { file = await fs.open(`${fileFor(snapshot)}.report-attempt`, 'wx', 0o600); }
    catch (error) {
      if (error.code === 'EEXIST') {
        throw new Error('Deze melding is al geprobeerd. Controleer de bestaande betaalstatus handmatig.');
      }
      throw error;
    }
    try {
      await file.writeFile(REPORT_MARKER);
      await file.sync();
    } finally { await file.close(); }
  }

  async function reportConfirmationState(payment) {
    ensureStorage();
    const snapshot = snapshotFor(payment);
    const outcome = await readOutcome(snapshot);
    const saved = await readRecord(`${fileFor(snapshot)}.report-confirmation`, true);
    if (saved === undefined) return 'unconfirmed';
    if (await reportAttemptState(snapshot) !== 'attempted'
        || saved?.version !== 1 || Object.keys(snapshot).some(key => saved[key] !== snapshot[key])
        || !OUTCOMES.has(saved.report)
        || (saved.report !== outcome && !(saved.report === 'review' && outcome === 'not_recorded'))) {
      throw new Error('De lokale bevestiging van de statusmelding vereist controle.');
    }
    return 'confirmed';
  }

  async function recordReportConfirmation(payment, report) {
    ensureStorage();
    const snapshot = snapshotFor(payment);
    const outcome = await readOutcome(snapshot);
    if (!OUTCOMES.has(report) || (report !== outcome && !(report === 'review' && outcome === 'not_recorded'))
        || await reportAttemptState(snapshot) !== 'attempted') {
      throw new Error('De lokale bevestiging van de statusmelding vereist controle.');
    }
    const encrypted = safeStorage.encryptString(JSON.stringify({ version: 1, ...snapshot, report }));
    if (!Buffer.isBuffer(encrypted) || !encrypted.length || encrypted.length > MAX_JOURNAL_BYTES) {
      throw new Error('Veilige opslag is mislukt.');
    }
    let file;
    try { file = await fs.open(`${fileFor(snapshot)}.report-confirmation`, 'wx', 0o600); }
    catch (error) {
      if (error.code === 'EEXIST') throw new Error('De lokale bevestiging bestaat al en vereist controle.');
      throw error;
    }
    try {
      await file.writeFile(encrypted);
      await file.sync();
    } finally { await file.close(); }
  }

  async function readPendingFollowUp(payment) {
    const snapshot = snapshotFor(payment);
    if (await readOutcome(snapshot) !== 'unverified_terminal_pending'
        || await reportConfirmationState(snapshot) !== 'confirmed') {
      throw new Error('De oorspronkelijke statusmelding is niet bevestigd. Controleer de betaling handmatig.');
    }
    const saved = await readRecord(`${fileFor(snapshot)}.pending-follow-up`, true);
    if (saved === undefined) return 'not_recorded';
    if (saved?.version !== 1 || Object.keys(snapshot).some(key => saved[key] !== snapshot[key])
        || !['unverified_terminal_success', 'review'].includes(saved.outcome)) {
      throw new Error('De lokale vervolgstatus vereist controle.');
    }
    return saved.outcome;
  }

  async function recordPendingFollowUp(payment, outcome) {
    const snapshot = snapshotFor(payment);
    if (!['unverified_terminal_success', 'review'].includes(outcome)
        || await readPendingFollowUp(snapshot) !== 'not_recorded') {
      throw new Error('De lokale vervolgstatus vereist controle.');
    }
    const encrypted = safeStorage.encryptString(JSON.stringify({ version: 1, ...snapshot, outcome }));
    if (!Buffer.isBuffer(encrypted) || !encrypted.length || encrypted.length > MAX_JOURNAL_BYTES) {
      throw new Error('Veilige opslag is mislukt.');
    }
    let file;
    try { file = await fs.open(`${fileFor(snapshot)}.pending-follow-up`, 'wx', 0o600); }
    catch (error) {
      if (error.code === 'EEXIST') throw new Error('De vervolgstatus bestaat al en vereist controle.');
      throw error;
    }
    try {
      await file.writeFile(encrypted);
      await file.sync();
    } finally { await file.close(); }
  }

  async function claimPendingFollowUpReport(payment, outcome) {
    const snapshot = snapshotFor(payment);
    if (!['unverified_terminal_success', 'review'].includes(outcome)
        || await readPendingFollowUp(snapshot) !== outcome) {
      throw new Error('De lokale vervolgstatus vereist controle.');
    }
    let file;
    try { file = await fs.open(`${fileFor(snapshot)}.pending-report-attempt`, 'wx', 0o600); }
    catch (error) {
      if (error.code === 'EEXIST') throw new Error('De vervolgmelding is al geprobeerd. Controleer de betaalstatus handmatig.');
      throw error;
    }
    try {
      await file.writeFile(REPORT_MARKER);
      await file.sync();
    } finally { await file.close(); }
  }

  async function recordPendingFollowUpConfirmation(payment, outcome) {
    const snapshot = snapshotFor(payment);
    if (!['unverified_terminal_success', 'review'].includes(outcome)
        || await readPendingFollowUp(snapshot) !== outcome) {
      throw new Error('De bevestiging van de vervolgstatus vereist controle.');
    }
    try { await fs.lstat(`${fileFor(snapshot)}.pending-report-attempt`); }
    catch (error) {
      if (error.code === 'ENOENT') throw new Error('De vervolgmelding is niet geprobeerd.');
      throw error;
    }
    const encrypted = safeStorage.encryptString(JSON.stringify({ version: 1, ...snapshot, outcome }));
    if (!Buffer.isBuffer(encrypted) || !encrypted.length || encrypted.length > MAX_JOURNAL_BYTES) {
      throw new Error('Veilige opslag is mislukt.');
    }
    let file;
    try { file = await fs.open(`${fileFor(snapshot)}.pending-report-confirmation`, 'wx', 0o600); }
    catch (error) {
      if (error.code === 'EEXIST') throw new Error('De bevestiging van de vervolgstatus bestaat al.');
      throw error;
    }
    try {
      await file.writeFile(encrypted);
      await file.sync();
    } finally { await file.close(); }
  }

  async function pendingFollowUpState(payment) {
    const snapshot = snapshotFor(payment);
    if (await readOutcome(snapshot) !== 'unverified_terminal_pending'
        || await reportConfirmationState(snapshot) !== 'confirmed') return undefined;
    const outcome = await readPendingFollowUp(snapshot);
    let attempted = false;
    try { await fs.lstat(`${fileFor(snapshot)}.pending-report-attempt`); attempted = true; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const confirmation = await readRecord(`${fileFor(snapshot)}.pending-report-confirmation`, true);
    if (outcome === 'not_recorded') {
      if (attempted || confirmation !== undefined) throw new Error('De lokale vervolgstatus vereist controle.');
      return undefined;
    }
    if (confirmation !== undefined && (!attempted || confirmation?.version !== 1
        || confirmation.outcome !== outcome || Object.keys(snapshot).some(key => confirmation[key] !== snapshot[key]))) {
      throw new Error('De bevestiging van de vervolgstatus vereist controle.');
    }
    return {
      outcome, attempt: attempted ? 'attempted' : 'not_attempted',
      confirmation: confirmation === undefined ? 'unconfirmed' : 'confirmed',
    };
  }

  return { claim, verify, recordOutcome, readOutcome, reportAttemptState, claimReportAttempt,
    reportConfirmationState, recordReportConfirmation, readPendingFollowUp, recordPendingFollowUp,
    claimPendingFollowUpReport, recordPendingFollowUpConfirmation, pendingFollowUpState };
}

function createLocalJournalChecker({ directory, safeStorage, terminalEndpoint }) {
  if (!validTerminalEndpoint(terminalEndpoint)) throw new Error('Ongeldige lokale pinautomaatconfiguratie.');
  const { readOutcome, reportAttemptState, reportConfirmationState, pendingFollowUpState } = createTerminalJournal({ directory, safeStorage });
  return Object.freeze({
    async checkLocal(payment) {
      const current = { ...payment, terminalEndpoint };
      const localOutcome = await readOutcome(current);
      const localReportAttempt = await reportAttemptState(current);
      const localReportConfirmation = await reportConfirmationState(current);
      const localFollowUp = await pendingFollowUpState(current);
      return { state: 'local_match', localOutcome, localReportAttempt, localReportConfirmation,
        ...(localFollowUp ? { localFollowUp } : {}) };
    },
  });
}

module.exports = { createTerminalJournal, createLocalJournalChecker };
