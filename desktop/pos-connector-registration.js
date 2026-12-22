'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { saleBody } = require('./pos-middleware');

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const CONNECTOR_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const KIND = /^[a-z][a-z0-9_]{0,31}$/;
const TRANSACTION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MARKER = Buffer.from('SuriRent POS enrollment in progress\n');

function temporaryCloudError(message, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = 'POS_CLOUD_TEMPORARY';
  return error;
}

function validId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
    && value === value.trim() && !value.includes('\0');
}

function createRegistration({ appOrigin, credentialFile, safeStorage, fetchImpl = globalThis.fetch,
                              allowLocalHttp = false }, mode) {
  const url = new URL(appOrigin);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash
      || (url.protocol !== 'https:' && !(mode === 'simulation' && allowLocalHttp
        && url.protocol === 'http:' && url.hostname === '127.0.0.1'))) {
    throw new Error('Gebruik een beveiligd SuriRent-adres.');
  }
  if (!path.isAbsolute(credentialFile) || typeof fetchImpl !== 'function') {
    throw new Error('De connectorconfiguratie is ongeldig.');
  }
  const origin = url.origin;
  const route = mode === 'live' ? 'pos-live-connectors' : 'pos-connectors';

  function matchesMode(value) {
    return mode === 'live' ? value === 'live' : value === undefined || value === 'simulation';
  }

  function ensureStorage() {
    if (!safeStorage || !safeStorage.isEncryptionAvailable()
        || (process.platform === 'linux' && (typeof safeStorage.getSelectedStorageBackend !== 'function'
          || safeStorage.getSelectedStorageBackend() === 'basic_text'))) {
      throw new Error('Veilige lokale sleutelopslag is niet beschikbaar.');
    }
  }

  async function post(id, action, token, body) {
    return fetchImpl(`${origin}/api/${route}/${id}/${action}`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: 'error', signal: AbortSignal.timeout(10000),
    });
  }

  async function enroll(connectorId, enrollmentToken) {
    ensureStorage();
    if (!CONNECTOR_ID.test(connectorId) || !TOKEN.test(enrollmentToken)) {
      throw new Error('De koppelgegevens zijn ongeldig.');
    }
    let file;
    try {
      file = await fs.open(credentialFile, 'wx', 0o600);
    } catch (error) {
      if (error.code === 'EEXIST') {
        throw new Error('Er bestaat al een connectorregistratie of een onzekere koppeling. Controleer deze eerst.');
      }
      throw error;
    }
    try {
      await file.writeFile(Buffer.concat([MARKER, Buffer.from(JSON.stringify({
        origin, id: connectorId, ...(mode === 'live' ? { mode } : {}),
      }))]));
      await file.sync();
      let payload;
      try {
        const response = await post(connectorId, 'enroll', enrollmentToken);
        if (!response.ok) throw new Error('Aanmelding niet bevestigd.');
        payload = await response.json();
        if (payload?.id !== connectorId || !TOKEN.test(payload?.device_token || '')
            || (mode === 'live' && payload?.mode !== 'live')) {
          throw new Error('Ongeldig antwoord.');
        }
      } catch (error) {
        throw new Error('De koppeling is niet bevestigd. Trek deze in SuriRent in voordat je opnieuw koppelt.', { cause: error });
      }
      const ciphertext = safeStorage.encryptString(JSON.stringify({
        origin, id: connectorId, deviceToken: payload.device_token, ...(mode === 'live' ? { mode } : {}),
      }));
      if (!Buffer.isBuffer(ciphertext) || !ciphertext.length) throw new Error('Veilige opslag is mislukt.');
      const written = await file.write(ciphertext, 0, ciphertext.length, 0);
      if (written.bytesWritten !== ciphertext.length) throw new Error('Veilige opslag is onvolledig.');
      await file.truncate(ciphertext.length);
      await file.sync();
      return { id: connectorId };
    } catch (error) {
      throw new Error('Connectorregistratie niet afgerond. Trek deze in SuriRent in voordat je opnieuw koppelt.', { cause: error });
    } finally {
      await file.close();
    }
  }

  async function credentials() {
    ensureStorage();
    const encrypted = await fs.readFile(credentialFile);
    try {
      if (encrypted.subarray(0, MARKER.length).equals(MARKER)) throw new Error('Koppeling niet afgerond.');
      const saved = JSON.parse(safeStorage.decryptString(encrypted));
      if (saved.origin !== origin || !matchesMode(saved.mode) || !CONNECTOR_ID.test(saved.id)
          || !TOKEN.test(saved.deviceToken)) throw new Error('Ongeldige sleutel.');
      return saved;
    } catch (error) {
      throw new Error('De lokale connectorregistratie vereist controle. Koppel niet opnieuw zonder deze in te trekken.', { cause: error });
    }
  }

  function markerIdentity(stored) {
    let marker;
    try { marker = JSON.parse(stored.subarray(MARKER.length).toString('utf8')); }
    catch { throw new Error('De lokale koppeling kan niet aan deze connector worden gekoppeld.'); }
    if (marker?.origin !== origin || !matchesMode(marker?.mode) || !CONNECTOR_ID.test(marker?.id || '')) {
      throw new Error('De lokale koppeling kan niet aan deze connector worden gekoppeld.');
    }
    return marker.id;
  }

  async function localIdentity() {
    ensureStorage();
    const stored = await fs.readFile(credentialFile);
    if (stored.subarray(0, MARKER.length).equals(MARKER)) {
      return { id: markerIdentity(stored), incomplete: true };
    }
    const saved = await credentials();
    return { id: saved.id, incomplete: false };
  }

  async function heartbeat(expectedId) {
    const saved = await credentials();
    if (expectedId !== undefined && saved.id !== expectedId) {
      throw new Error('De lokale connectorregistratie is gewijzigd.');
    }
    let response;
    try {
      response = await post(saved.id, 'heartbeat', saved.deviceToken);
    } catch (error) {
      throw temporaryCloudError('SuriRent is niet bereikbaar; de connectorstatus is onbekend.', error);
    }
    if ([408, 429, 500, 502, 503, 504].includes(response.status)) {
      const error = temporaryCloudError(`SuriRent is tijdelijk niet beschikbaar (HTTP ${response.status}).`);
      error.cloudStatus = response.status;
      throw error;
    }
    if (!response.ok) {
      const error = new Error('De connector is niet beschikbaar of is ingetrokken.');
      error.cloudStatus = response.status;
      throw error;
    }
    const payload = await response.json();
    if (payload?.status !== 'connected' || (mode === 'live' && (payload.mode !== 'live' || payload.id !== saved.id))) {
      throw new Error('De connectorstatus is niet bevestigd.');
    }
    if (mode === 'live' && Object.hasOwn(payload, 'probe_id')) {
      if (typeof payload.probe_id !== 'string' || !CONNECTOR_ID.test(payload.probe_id)) {
        throw new Error('De verbindingstest is ongeldig.');
      }
      let acknowledgement;
      try {
        const reply = await post(saved.id, 'connection-probe/ack', saved.deviceToken, { probe_id: payload.probe_id });
        if (!reply.ok) {
          const error = new Error('Verbindingstest niet bevestigd.');
          error.cloudStatus = reply.status;
          throw error;
        }
        acknowledgement = await reply.json();
      } catch (error) {
        throw new Error('De verbindingstest is niet bevestigd. Controleer de status in SuriRent.', { cause: error });
      }
      if (acknowledgement?.id !== payload.probe_id || acknowledgement.mode !== 'live'
          || acknowledgement.status !== 'received') {
        throw new Error('De verbindingstest is niet bevestigd. Controleer de status in SuriRent.');
      }
    }
    return { status: 'connected', id: saved.id };
  }

  async function inspectPayment(identity) {
    if (!identity || !validId(identity.company_id) || !CONNECTOR_ID.test(identity.connector_id || '')
        || typeof identity.obligation_kind !== 'string' || !KIND.test(identity.obligation_kind)
        || !validId(identity.obligation_id) || !validId(identity.transaction_id)) {
      throw new Error('De betalingsreferentie is ongeldig.');
    }
    const expected = {
      company_id: identity.company_id, connector_id: identity.connector_id, obligation_kind: identity.obligation_kind,
      obligation_id: identity.obligation_id, transaction_id: identity.transaction_id,
    };
    const saved = await credentials();
    if (expected.connector_id !== saved.id) throw new Error('De connector-ID komt niet overeen.');
    let payload;
    try {
      const response = await post(saved.id, 'operations/inspect', saved.deviceToken, {
        obligation_kind: expected.obligation_kind, obligation_id: expected.obligation_id,
        transaction_id: expected.transaction_id,
      });
      if (!response.ok) throw new Error('Status niet beschikbaar.');
      payload = await response.json();
      if (!payload || payload.mode !== 'live' || !['dispatched', 'review'].includes(payload.state)
          || ['company_id', 'connector_id', 'obligation_kind', 'obligation_id', 'transaction_id']
            .some(key => payload[key] !== expected[key])
          || ('terminal_report' in payload
            && !['unverified_terminal_pending', 'unverified_terminal_success', 'review'].includes(payload.terminal_report))) {
        throw new Error('Status komt niet overeen.');
      }
      saleBody({ transactionId: payload.transaction_id, amountCents: payload.amount_cents, currency: payload.currency });
    } catch (error) {
      throw new Error('De status is niet bevestigd. Controleer de bestaande betaling; start geen nieuwe betaling.', { cause: error });
    }
    return {
      mode: 'live', state: payload.state, company_id: payload.company_id, connector_id: payload.connector_id,
      obligation_kind: payload.obligation_kind, obligation_id: payload.obligation_id,
      transaction_id: payload.transaction_id, amount_cents: payload.amount_cents, currency: payload.currency,
      ...('terminal_report' in payload ? { terminal_report: payload.terminal_report } : {}),
    };
  }

  async function listRecoveryCandidates() {
    const saved = await credentials();
    try {
      const response = await post(saved.id, 'operations/recovery-candidates', saved.deviceToken);
      if (!response.ok) throw new Error('Herstellijst niet beschikbaar.');
      const payload = await response.json();
      if (!payload || !Array.isArray(payload.operations) || payload.operations.length > 50
          || typeof payload.truncated !== 'boolean' || (payload.truncated && payload.operations.length !== 50)) {
        throw new Error('Ongeldige herstellijst.');
      }
      const transactions = new Set();
      const obligations = new Set();
      let company;
      const operations = payload.operations.map(row => {
        if (!row || !validId(row.company_id) || row.connector_id !== saved.id
            || typeof row.obligation_kind !== 'string' || !KIND.test(row.obligation_kind)
            || !validId(row.obligation_id) || typeof row.transaction_id !== 'string'
            || !TRANSACTION_ID.test(row.transaction_id) || !['dispatched', 'review'].includes(row.state)
            || (company !== undefined && company !== row.company_id)) {
          throw new Error('Ongeldige herstelopdracht.');
        }
        company = row.company_id;
        const obligation = JSON.stringify([row.obligation_kind, row.obligation_id]);
        if (transactions.has(row.transaction_id) || obligations.has(obligation)) {
          throw new Error('Dubbele herstelopdracht.');
        }
        transactions.add(row.transaction_id);
        obligations.add(obligation);
        return {
          company_id: row.company_id, connector_id: row.connector_id, obligation_kind: row.obligation_kind,
          obligation_id: row.obligation_id, transaction_id: row.transaction_id, state: row.state,
        };
      });
      return { operations, truncated: payload.truncated };
    } catch (error) {
      throw new Error('De herstelopdrachten zijn niet bevestigd. Controleer handmatig; start geen nieuwe betaling.', { cause: error });
    }
  }

  async function listPreparedInvoices(after) {
    const saved = await credentials();
    try {
      if (after !== undefined && (typeof after !== 'string' || !/^[a-f0-9]{64}$/.test(after))) {
        throw new Error('Ongeldige paginaverwijzing.');
      }
      const action = `operations/prepared-invoices${after === undefined ? '' : `?after=${after}`}`;
      const response = await post(saved.id, action, saved.deviceToken);
      if (!response.ok) throw new Error('Voorbereidingen niet beschikbaar.');
      const payload = await response.json();
      if (!payload || !Array.isArray(payload.operations) || payload.operations.length > 50
          || typeof payload.truncated !== 'boolean' || (payload.truncated && payload.operations.length !== 50)) {
        throw new Error('Ongeldige lijst met voorbereidingen.');
      }
      const hasCursor = Object.hasOwn(payload, 'next_cursor');
      if ((after !== undefined && !hasCursor)
          || (hasCursor && (payload.truncated
            ? typeof payload.next_cursor !== 'string' || !/^[a-f0-9]{64}$/.test(payload.next_cursor)
              || (after !== undefined && payload.next_cursor <= after)
            : payload.next_cursor !== null))) {
        throw new Error('Ongeldige paginaverwijzing.');
      }
      const transactions = new Set();
      const invoices = new Set();
      let company;
      const operations = payload.operations.map(row => {
        if (!row || !validId(row.company_id) || row.connector_id !== saved.id
            || !validId(row.invoice_id) || !validId(row.tenant_id)
            || typeof row.transaction_id !== 'string' || !TRANSACTION_ID.test(row.transaction_id)
            || row.state !== 'coordinated_not_dispatchable' || row.dispatch_allowed !== false
            || (company !== undefined && company !== row.company_id)
            || transactions.has(row.transaction_id) || invoices.has(row.invoice_id)) {
          throw new Error('Ongeldige POS-voorbereiding.');
        }
        saleBody({ transactionId: row.transaction_id, amountCents: row.amount_cents, currency: row.currency });
        company = row.company_id;
        transactions.add(row.transaction_id);
        invoices.add(row.invoice_id);
        return {
          company_id: row.company_id, connector_id: row.connector_id, invoice_id: row.invoice_id,
          tenant_id: row.tenant_id, transaction_id: row.transaction_id, amount_cents: row.amount_cents,
          currency: row.currency, state: row.state, dispatch_allowed: false,
        };
      });
      const current = await credentials();
      if (current.id !== saved.id || current.deviceToken !== saved.deviceToken) {
        throw new Error('De lokale connectorregistratie is gewijzigd.');
      }
      return { operations, truncated: payload.truncated, next_cursor: hasCursor ? payload.next_cursor : null };
    } catch (error) {
      throw new Error('De POS-voorbereidingen zijn niet bevestigd. Start geen betaling.', { cause: error });
    }
  }

  async function nextAuthorization() {
    const saved = await credentials();
    try {
      const response = await post(saved.id, 'operations/next-authorization', saved.deviceToken);
      if (!response.ok) throw new Error('Wachtrij niet beschikbaar.');
      const payload = await response.json();
      if (!payload || typeof payload.blocked !== 'boolean'
          || !Object.hasOwn(payload, 'operation')
          || (payload.blocked && payload.operation !== null)) throw new Error('Ongeldige wachtrijstatus.');
      const row = payload.operation;
      if (row !== null) {
        if (!row || !validId(row.company_id) || row.connector_id !== saved.id
            || row.obligation_kind !== 'invoice' || !validId(row.obligation_id)
            || typeof row.transaction_id !== 'string' || !TRANSACTION_ID.test(row.transaction_id)
            || typeof row.authorization_expires_at !== 'string'
            || !Number.isFinite(Date.parse(row.authorization_expires_at))) {
          throw new Error('Ongeldige betaalautorisatie.');
        }
        saleBody({ transactionId: row.transaction_id, amountCents: row.amount_cents, currency: row.currency });
      }
      const current = await credentials();
      if (current.id !== saved.id || current.deviceToken !== saved.deviceToken) {
        throw new Error('De lokale connectorregistratie is gewijzigd.');
      }
      return { blocked: payload.blocked, operation: row === null ? null : {
        company_id: row.company_id, connector_id: row.connector_id, obligation_kind: row.obligation_kind,
        obligation_id: row.obligation_id, transaction_id: row.transaction_id, amount_cents: row.amount_cents,
        currency: row.currency, authorization_expires_at: row.authorization_expires_at,
      } };
    } catch (error) {
      throw new Error('De betaalwachtrij is niet bevestigd. Controleer handmatig; start geen betaling.', { cause: error });
    }
  }

  async function dispatchPayment(identity) {
    if (!identity || !validId(identity.company_id) || !CONNECTOR_ID.test(identity.connector_id || '')
        || typeof identity.obligation_kind !== 'string' || !KIND.test(identity.obligation_kind)
        || !validId(identity.obligation_id) || typeof identity.transaction_id !== 'string'
        || !TRANSACTION_ID.test(identity.transaction_id)) {
      throw new Error('De betaalopdracht heeft ongeldige gegevens.');
    }
    const expected = {
      company_id: identity.company_id, connector_id: identity.connector_id, obligation_kind: identity.obligation_kind,
      obligation_id: identity.obligation_id, transaction_id: identity.transaction_id,
      expected_amount_cents: identity.expected_amount_cents, expected_currency: identity.expected_currency,
    };
    saleBody({ transactionId: expected.transaction_id,
      amountCents: expected.expected_amount_cents, currency: expected.expected_currency });
    const saved = await credentials();
    if (expected.connector_id !== saved.id) throw new Error('De connector-ID komt niet overeen.');
    let payload;
    try {
      const response = await post(saved.id, 'operations/dispatch', saved.deviceToken, {
        obligation_kind: expected.obligation_kind, obligation_id: expected.obligation_id,
        transaction_id: expected.transaction_id, expected_amount_cents: expected.expected_amount_cents,
        expected_currency: expected.expected_currency,
      });
      if (!response.ok) throw new Error('Uitgifte niet bevestigd.');
      payload = await response.json();
      if (!payload || payload.mode !== 'live' || payload.state !== 'dispatched'
          || Object.hasOwn(payload, 'terminal_report')
          || ['company_id', 'connector_id', 'obligation_kind', 'obligation_id', 'transaction_id']
            .some(key => payload[key] !== expected[key])
          || payload.amount_cents !== expected.expected_amount_cents || payload.currency !== expected.expected_currency) {
        throw new Error('De betaalopdracht komt niet overeen.');
      }
      const current = await credentials();
      if (current.id !== saved.id || current.deviceToken !== saved.deviceToken) {
        throw new Error('De lokale connectorregistratie is gewijzigd.');
      }
    } catch (error) {
      throw new Error('De uitgifte is niet bevestigd. Controleer de bestaande opdracht; start geen nieuwe betaling.', { cause: error });
    }
    return {
      mode: 'live', state: 'dispatched', company_id: payload.company_id, connector_id: payload.connector_id,
      obligation_kind: payload.obligation_kind, obligation_id: payload.obligation_id,
      transaction_id: payload.transaction_id, amount_cents: payload.amount_cents, currency: payload.currency,
    };
  }

  async function reportPayment(identity) {
    if (!identity || !validId(identity.company_id) || !CONNECTOR_ID.test(identity.connector_id || '')
        || typeof identity.obligation_kind !== 'string' || !KIND.test(identity.obligation_kind)
        || !validId(identity.obligation_id) || typeof identity.transaction_id !== 'string'
        || !TRANSACTION_ID.test(identity.transaction_id)
        || !['unverified_terminal_pending', 'unverified_terminal_success', 'review'].includes(identity.report)) {
      throw new Error('De betaalstatus heeft ongeldige gegevens.');
    }
    const expected = {
      company_id: identity.company_id, connector_id: identity.connector_id, obligation_kind: identity.obligation_kind,
      obligation_id: identity.obligation_id, transaction_id: identity.transaction_id, report: identity.report,
    };
    const saved = await credentials();
    if (expected.connector_id !== saved.id) throw new Error('De connector-ID komt niet overeen.');
    let payload;
    try {
      const response = await post(saved.id, 'operations/report', saved.deviceToken, {
        obligation_kind: expected.obligation_kind, obligation_id: expected.obligation_id,
        transaction_id: expected.transaction_id, report: expected.report,
      });
      if (!response.ok) throw new Error('Statusmelding niet bevestigd.');
      payload = await response.json();
      const expectedState = expected.report === 'unverified_terminal_pending' ? 'dispatched' : 'review';
      if (!payload || payload.mode !== 'live' || payload.state !== expectedState
          || payload.terminal_report !== expected.report
          || ['company_id', 'connector_id', 'obligation_kind', 'obligation_id', 'transaction_id']
            .some(key => payload[key] !== expected[key])) {
        throw new Error('Statusmelding komt niet overeen.');
      }
      saleBody({ transactionId: payload.transaction_id, amountCents: payload.amount_cents, currency: payload.currency });
    } catch (error) {
      throw new Error('De statusmelding is niet bevestigd. Controleer de bestaande betaling; start geen nieuwe betaling.', { cause: error });
    }
    return {
      mode: 'live', state: payload.state, company_id: payload.company_id, connector_id: payload.connector_id,
      obligation_kind: payload.obligation_kind, obligation_id: payload.obligation_id,
      transaction_id: payload.transaction_id, amount_cents: payload.amount_cents, currency: payload.currency,
      terminal_report: payload.terminal_report,
    };
  }

  async function claimSimulationJob() {
    const saved = await credentials();
    let response;
    try {
      response = await post(saved.id, 'simulation-jobs/claim', saved.deviceToken);
    } catch (error) {
      throw new Error('De proefopdracht is mogelijk ontvangen. Controleer de status voordat je opnieuw probeert.', { cause: error });
    }
    if (!response.ok) throw new Error('De proefopdracht kon niet worden opgehaald. Controleer de status.');
    const payload = await response.json();
    const job = payload?.job;
    if (typeof payload?.blocked !== 'boolean' || (payload.blocked && job !== null)) {
      throw new Error('De proefstatus is niet bevestigd en vereist controle.');
    }
    if (payload.blocked) throw new Error('Een eerdere proefopdracht vereist controle.');
    if (job === null) return null;
    if (!job || !CONNECTOR_ID.test(job.id) || job.mode !== 'simulation' || job.state !== 'dispatched'
        || job.amount_cents !== 1000 || job.currency !== 'SRD') {
      throw new Error('De proefopdracht is ongeldig en vereist controle.');
    }
    return job;
  }

  async function reportSimulationJob(jobId, status) {
    if (!CONNECTOR_ID.test(jobId) || !['simulated_success', 'review'].includes(status)) {
      throw new Error('Het proefresultaat is ongeldig.');
    }
    const saved = await credentials();
    let response;
    try {
      response = await post(saved.id, `simulation-jobs/${jobId}/result`, saved.deviceToken, { status });
    } catch (error) {
      throw new Error('Het proefresultaat is mogelijk opgeslagen. Controleer de status voordat je opnieuw probeert.', { cause: error });
    }
    if (!response.ok) throw new Error('Het proefresultaat is niet bevestigd. Controleer de status.');
    const payload = await response.json();
    if (payload?.status !== status) throw new Error('Het proefresultaat vereist controle.');
    return { status };
  }

  async function releaseLocal(connectorId, releaseToken) {
    ensureStorage();
    if (!CONNECTOR_ID.test(connectorId) || !TOKEN.test(releaseToken)) {
      throw new Error('De ontkoppelgegevens zijn ongeldig.');
    }
    const stored = await fs.readFile(credentialFile);
    if (stored.subarray(0, MARKER.length).equals(MARKER)) {
      if (markerIdentity(stored) !== connectorId) {
        throw new Error('De lokale koppeling kan niet aan deze connector worden gekoppeld.');
      }
    } else {
      const saved = await credentials();
      if (saved.id !== connectorId) throw new Error('De connector-ID komt niet overeen.');
    }
    let response;
    try {
      response = await post(connectorId, 'release-local', releaseToken);
      if (!response.ok) throw new Error('Ontkoppeling niet bevestigd.');
      const payload = await response.json();
      if (payload?.status !== 'release_approved'
          || (mode === 'live' && (payload.mode !== 'live' || payload.id !== connectorId))) {
        throw new Error('Ontkoppeling niet bevestigd.');
      }
    } catch (error) {
      throw new Error('Ontkoppeling niet bevestigd. Vraag zo nodig een nieuwe code aan.', { cause: error });
    }
    if (!(await fs.readFile(credentialFile)).equals(stored)) {
      throw new Error('De lokale registratie is gewijzigd en is niet verwijderd.');
    }
    await fs.unlink(credentialFile);
    return { status: 'released' };
  }

  if (mode === 'live') return { enroll, heartbeat, dispatchPayment, inspectPayment, listRecoveryCandidates, listPreparedInvoices, nextAuthorization,
    reportPayment, localIdentity, releaseLocal };
  return { enroll, heartbeat, claimSimulationJob, reportSimulationJob, localIdentity, releaseLocal };
}

function createConnectorRegistration(options) {
  return createRegistration(options, 'simulation');
}

function createLiveConnectorRegistration(options) {
  return createRegistration(options, 'live');
}

module.exports = { createConnectorRegistration, createLiveConnectorRegistration };
