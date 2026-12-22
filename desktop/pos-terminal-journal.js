'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { saleBody } = require('./pos-middleware');
const { validTerminalEndpoint } = require('./pos-terminal-http');
const { validTerminalReferences } = require('./pos-terminal-reference');

const MAX_JOURNAL_BYTES = 16384;
const OUTCOMES = new Set(['unverified_terminal_pending', 'unverified_terminal_success', 'review']);
const REPORT_MARKER = 'SuriRent POS recovery report attempt\n';

function validId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
    && value === value.trim() && !value.includes('\0');
}

function snapshotFor(payment) {
  const snapshot = {
    transactionId: payment?.transactionId, amountCents: payment?.amountCents, currency: payment?.currency,
    companyId: payment?.companyId, connectorId: payment?.connectorId,
    obligationKind: payment?.obligationKind, obligationId: payment?.obligationId,
    terminalEndpoint: payment?.terminalEndpoint,
  };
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

  function obligationFileFor(snapshot) {
    const identity = JSON.stringify([snapshot.companyId, snapshot.obligationKind, snapshot.obligationId]);
    return path.join(directory, `${crypto.createHash('sha256').update(identity).digest('hex')}.obligation-attempt`);
  }

  function ensureStorage() {
    if (!safeStorage || !safeStorage.isEncryptionAvailable()
        || (process.platform === 'linux' && (typeof safeStorage.getSelectedStorageBackend !== 'function'
          || safeStorage.getSelectedStorageBackend() === 'basic_text'))) {
      throw new Error('Veilige lokale sleutelopslag is niet beschikbaar.');
    }
  }

  async function hasMatchingHistory(identity, allowMissingDirectory = false) {
    let entries;
    try { entries = await fs.opendir(directory); }
    catch (error) {
      if (allowMissingDirectory && error.code === 'ENOENT') return false;
      throw error;
    }
    for await (const entry of entries) {
      const ancillary = /^([a-f0-9]{64}\.bin)\.(?:outcome|report-attempt|report-confirmation|pending-follow-up|pending-report-attempt|pending-report-confirmation)$/.exec(entry.name);
      if (ancillary) {
        if (!entry.isFile()) throw new Error('De lokale betaalhistorie vereist controle. Start geen nieuwe betaling.');
        let primary;
        try { primary = await fs.lstat(path.join(directory, ancillary[1])); }
        catch (error) {
          if (error.code !== 'ENOENT') throw error;
          throw new Error('De lokale betaalhistorie is onvolledig en vereist controle. Start geen nieuwe betaling.');
        }
        if (!primary.isFile()) throw new Error('De lokale betaalhistorie vereist controle. Start geen nieuwe betaling.');
        continue;
      }
      if (!/^[a-f0-9]{64}\.bin(?:\.dispatch-attempt)?$/.test(entry.name)) continue;
      if (!entry.isFile()) {
        throw new Error('De lokale betaalhistorie is onvolledig en vereist controle. Start geen nieuwe betaling.');
      }
      const saved = await readRecord(path.join(directory, entry.name));
      const savedSnapshot = snapshotFor(saved);
      const expectedName = path.basename(fileFor(savedSnapshot))
        + (entry.name.endsWith('.dispatch-attempt') ? '.dispatch-attempt' : '');
      if (entry.name !== expectedName
          || saved?.version !== (entry.name.endsWith('.dispatch-attempt') ? 1 : 3)) {
        throw new Error('De lokale betaalhistorie vereist controle. Start geen nieuwe betaling.');
      }
      if (savedSnapshot.companyId === identity.companyId && savedSnapshot.obligationKind === identity.obligationKind
          && savedSnapshot.obligationId === identity.obligationId) return true;
    }
    return false;
  }

  async function claimDispatchAttempt(payment) {
    ensureStorage();
    const snapshot = snapshotFor(payment);
    const filename = fileFor(snapshot);
    const encrypted = safeStorage.encryptString(JSON.stringify({ version: 1, ...snapshot }));
    if (!Buffer.isBuffer(encrypted) || !encrypted.length || encrypted.length > MAX_JOURNAL_BYTES) {
      throw new Error('Veilige opslag is mislukt.');
    }
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const obligationFile = obligationFileFor(snapshot);
    let obligation;
    try { obligation = await fs.open(obligationFile, 'wx', 0o600); }
    catch (error) {
      if (error.code === 'EEXIST') {
        throw new Error('Deze uitgifte is al geprobeerd voor dezelfde schuld. Controleer de bestaande opdracht; start geen nieuwe betaling.');
      }
      throw error;
    }
    try {
      await obligation.writeFile(encrypted);
      await obligation.sync();
    } finally { await obligation.close(); }

    if (await hasMatchingHistory(snapshot)) {
      throw new Error('Een betaalopdracht bestaat al voor deze schuld. Controleer de bestaande transactie; start geen nieuwe betaling.');
    }
    let file;
    try { file = await fs.open(`${filename}.dispatch-attempt`, 'wx', 0o600); }
    catch (error) {
      if (error.code === 'EEXIST') {
        throw new Error('Deze uitgifte is al geprobeerd. Controleer de bestaande opdracht; start geen nieuwe betaling.');
      }
      throw error;
    }
    try {
      await file.writeFile(encrypted);
      await file.sync();
    } finally { await file.close(); }
    try {
      await fs.lstat(filename);
      throw new Error('Deze betaalopdracht bestaat al. Controleer de bestaande transactie; start geen nieuwe betaling.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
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

  async function recordOutcome(payment, outcome, references) {
    ensureStorage();
    const snapshot = snapshotFor(payment);
    if (!OUTCOMES.has(outcome) || (references !== undefined
        && (outcome !== 'unverified_terminal_success' || !validTerminalReferences(references)))) {
      throw new Error('De terminalmelding is ongeldig.');
    }
    await verify(snapshot);
    const encrypted = safeStorage.encryptString(JSON.stringify({
      version: 1, ...snapshot, outcome, ...(references === undefined ? {} : { references }),
    }));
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

  async function readOutcomeRecord(payment) {
    ensureStorage();
    const snapshot = snapshotFor(payment);
    await verify(snapshot);
    const saved = await readRecord(`${fileFor(snapshot)}.outcome`, true);
    if (saved === undefined) return undefined;
    if (saved?.version !== 1 || Object.keys(snapshot).some(key => saved[key] !== snapshot[key])
        || !OUTCOMES.has(saved.outcome)
        || (Object.hasOwn(saved, 'references') && (saved.outcome !== 'unverified_terminal_success'
          || !validTerminalReferences(saved.references)))) {
      throw new Error('De lokale terminalmelding vereist controle.');
    }
    return saved;
  }

  async function readOutcome(payment) {
    return (await readOutcomeRecord(payment))?.outcome || 'not_recorded';
  }

  async function readOutcomeReferences(payment) {
    return (await readOutcomeRecord(payment))?.references;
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

  async function readPendingFollowUpRecord(payment) {
    const snapshot = snapshotFor(payment);
    if (await readOutcome(snapshot) !== 'unverified_terminal_pending'
        || await reportConfirmationState(snapshot) !== 'confirmed') {
      throw new Error('De oorspronkelijke statusmelding is niet bevestigd. Controleer de betaling handmatig.');
    }
    const saved = await readRecord(`${fileFor(snapshot)}.pending-follow-up`, true);
    if (saved === undefined) return undefined;
    if (saved?.version !== 1 || Object.keys(snapshot).some(key => saved[key] !== snapshot[key])
        || !['unverified_terminal_success', 'review'].includes(saved.outcome)
        || (Object.hasOwn(saved, 'references') && (saved.outcome !== 'unverified_terminal_success'
          || !validTerminalReferences(saved.references)))) {
      throw new Error('De lokale vervolgstatus vereist controle.');
    }
    return saved;
  }

  async function readPendingFollowUp(payment) {
    return (await readPendingFollowUpRecord(payment))?.outcome || 'not_recorded';
  }

  async function readPendingFollowUpReferences(payment) {
    return (await readPendingFollowUpRecord(payment))?.references;
  }

  async function recordPendingFollowUp(payment, outcome, references) {
    const snapshot = snapshotFor(payment);
    if (!['unverified_terminal_success', 'review'].includes(outcome)
        || (references !== undefined
          && (outcome !== 'unverified_terminal_success' || !validTerminalReferences(references)))
        || await readPendingFollowUp(snapshot) !== 'not_recorded') {
      throw new Error('De lokale vervolgstatus vereist controle.');
    }
    const encrypted = safeStorage.encryptString(JSON.stringify({
      version: 1, ...snapshot, outcome, ...(references === undefined ? {} : { references }),
    }));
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

  async function checkLocal(payment) {
    ensureStorage();
    const snapshot = snapshotFor(payment);
    const filename = fileFor(snapshot);
    const record = await readRecord(filename, true);
    if (record === undefined) {
      const attempt = await readRecord(`${filename}.dispatch-attempt`, true);
      if (attempt === undefined) throw new Error('Geen lokale betaalopdracht gevonden; controleer de transactie.');
      if (attempt?.version !== 1 || Object.keys(snapshot).some(key => attempt[key] !== snapshot[key])) {
        throw new Error('De lokale uitgiftepoging vereist controle.');
      }
      return { state: 'dispatch_attempt_only' };
    }
    const localOutcome = await readOutcome(snapshot);
    const localReportAttempt = await reportAttemptState(snapshot);
    const localReportConfirmation = await reportConfirmationState(snapshot);
    const localFollowUp = await pendingFollowUpState(snapshot);
    const localReferences = localFollowUp ? await readPendingFollowUpReferences(snapshot) : await readOutcomeReferences(snapshot);
    return { state: 'local_match', localOutcome, localReportAttempt, localReportConfirmation,
      ...(localFollowUp ? { localFollowUp } : {}), ...(localReferences ? { localReferences } : {}) };
  }

  async function checkObligation(identity) {
    ensureStorage();
    if (!validId(identity?.companyId) || !validId(identity?.obligationId)
        || typeof identity?.obligationKind !== 'string' || !/^[a-z][a-z0-9_]{0,31}$/.test(identity.obligationKind)) {
      throw new Error('De betalingsreferentie is ongeldig.');
    }
    const saved = await readRecord(obligationFileFor(identity), true);
    if (saved === undefined) {
      const found = await hasMatchingHistory(identity, true);
      return { state: found ? 'history_recorded' : 'not_recorded' };
    }
    const snapshot = snapshotFor(saved);
    if (saved.version !== 1 || snapshot.companyId !== identity.companyId
        || snapshot.obligationKind !== identity.obligationKind || snapshot.obligationId !== identity.obligationId) {
      throw new Error('De lokale verplichtingsblokkade vereist controle.');
    }
    return { state: 'recorded' };
  }

  return { claimDispatchAttempt, claim, verify, recordOutcome, readOutcome, readOutcomeReferences, reportAttemptState, claimReportAttempt,
    reportConfirmationState, recordReportConfirmation, readPendingFollowUp, recordPendingFollowUp,
    readPendingFollowUpReferences, claimPendingFollowUpReport, recordPendingFollowUpConfirmation, pendingFollowUpState,
    checkLocal, checkObligation };
}

function createLocalJournalChecker({ directory, safeStorage, terminalEndpoint }) {
  if (!validTerminalEndpoint(terminalEndpoint)) throw new Error('Ongeldige lokale pinautomaatconfiguratie.');
  const { checkLocal } = createTerminalJournal({ directory, safeStorage });
  return Object.freeze({
    async checkLocal(payment) {
      return checkLocal({ ...payment, terminalEndpoint });
    },
  });
}

module.exports = { createTerminalJournal, createLocalJournalChecker };
