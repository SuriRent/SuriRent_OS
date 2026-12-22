'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { validTerminalEndpoint } = require('./pos-terminal-endpoint');

const MARKER = Buffer.from('SuriRent POS terminal pairing pending\n');
const MAX_BYTES = 16384;
const REPLACEMENT_SUFFIX = '.replacement-pending';

function validField(value, maxLength) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength
    && value === value.trim() && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
}

function createPairBody({ clientName, machineFingerprint, pairingCode }) {
  if (!validField(clientName, 128) || !validField(machineFingerprint, 512) || !validField(pairingCode, 512)) {
    throw new Error('Ongeldige gegevens voor de terminalkoppeling.');
  }
  return JSON.stringify({
    client_name: clientName, machine_fingerprint: machineFingerprint, pairing_code: pairingCode,
  });
}

function createTerminalPairingStore({ filePath, safeStorage }) {
  if (!path.isAbsolute(filePath)) throw new Error('Ongeldig pad voor terminalkoppeling.');
  let operation;
  let closing = false;

  function ensureStorage() {
    if (!safeStorage || !safeStorage.isEncryptionAvailable()
        || (process.platform === 'linux' && (typeof safeStorage.getSelectedStorageBackend !== 'function'
          || safeStorage.getSelectedStorageBackend() === 'basic_text'))) {
      throw new Error('Veilige lokale sleutelopslag is niet beschikbaar.');
    }
  }

  function exclusive(action) {
    if (closing || operation) throw new Error('De terminalkoppeling is bezig of wordt afgesloten.');
    const task = Promise.resolve().then(action);
    operation = task;
    return task.finally(() => { if (operation === task) operation = undefined; });
  }

  async function read(file) {
    const info = await file.stat();
    if (!info.isFile() || !info.size || info.size > MAX_BYTES) {
      throw new Error('De lokale terminalkoppeling vereist controle.');
    }
    const data = Buffer.alloc(MAX_BYTES + 1);
    let length = 0;
    while (length < data.length) {
      const { bytesRead } = await file.read(data, length, data.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (!length || length > MAX_BYTES) throw new Error('De lokale terminalkoppeling vereist controle.');
    return data.subarray(0, length);
  }

  function parseMarker(data) {
    if (!data.subarray(0, MARKER.length).equals(MARKER)) throw new Error('De terminalkoppeling vereist controle.');
    let value;
    try { value = JSON.parse(data.subarray(MARKER.length).toString('utf8')); }
    catch (error) { throw new Error('De terminalkoppeling vereist controle.', { cause: error }); }
    if (value?.version !== 1 || !validTerminalEndpoint(value.endpoint)
        || typeof value.attemptId !== 'string' || !/^[0-9a-f]{32}$/.test(value.attemptId)
        || (value.machineFingerprint !== undefined && !validField(value.machineFingerprint, 512))
        || (value.replacement !== undefined && typeof value.replacement !== 'boolean')) {
      throw new Error('De terminalkoppeling vereist controle.');
    }
    return value;
  }

  function decrypt(data) {
    let value;
    try { value = JSON.parse(safeStorage.decryptString(data)); }
    catch (error) { throw new Error('De lokale terminalkoppeling vereist controle.', { cause: error }); }
    if (value?.version !== 1 || !validTerminalEndpoint(value.endpoint)
        || !validField(value.clientId, 512) || !validField(value.secret, 4096)
        || typeof value.authRequired !== 'boolean'
        || (value.machineFingerprint !== undefined && !validField(value.machineFingerprint, 512))) {
      throw new Error('De lokale terminalkoppeling vereist controle.');
    }
    return value;
  }

  async function readReplacementMarker() {
    let file;
    try { file = await fs.open(`${filePath}${REPLACEMENT_SUFFIX}`, 'r'); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    try {
      const marker = parseMarker(await read(file));
      if (marker.replacement !== true) throw new Error('De terminalkoppeling vereist controle.');
      return marker;
    } finally { await file.close(); }
  }

  async function replacementPending() {
    const marker = await readReplacementMarker();
    if (!marker) return false;
    let file;
    try { file = await fs.open(filePath, 'r'); }
    catch (error) {
      if (error.code === 'ENOENT') return true;
      throw error;
    }
    try {
      const saved = decrypt(await read(file));
      if (saved.endpoint === marker.endpoint && saved.machineFingerprint === marker.machineFingerprint) {
        await fs.unlink(`${filePath}${REPLACEMENT_SUFFIX}`);
        return false;
      }
      return true;
    } finally { await file.close(); }
  }

  function begin(endpoint, machineFingerprint, { replaceExisting = false } = {}) {
    return exclusive(async () => {
      ensureStorage();
      if (!validTerminalEndpoint(endpoint)) throw new Error('Ongeldig lokaal terminaladres.');
      if (machineFingerprint !== undefined && !validField(machineFingerprint, 512)) {
        throw new Error('Ongeldige terminalidentificatie.');
      }
      if (typeof replaceExisting !== 'boolean') throw new Error('Ongeldige herstelactie.');
      const attemptId = crypto.randomBytes(16).toString('hex');
      if (replaceExisting) {
        const existing = await readReplacementMarker();
        if (existing) throw new Error('Een terminalvervanging vereist controle.');
        let current;
        try {
          const file = await fs.open(filePath, 'r');
          try {
            const data = await read(file);
            if (data.subarray(0, MARKER.length).equals(MARKER)) {
              throw new Error('Een onvoltooide terminalkoppeling vereist controle.');
            }
            current = decrypt(data);
          } finally { await file.close(); }
        } catch (error) {
          if (error.code === 'ENOENT') throw new Error('Er is geen bestaande terminalregistratie om te herstellen.');
          throw error;
        }
        if (current.endpoint !== endpoint) throw new Error('Het terminaladres is gewijzigd; controleer de koppeling.');
        let file;
        try { file = await fs.open(`${filePath}${REPLACEMENT_SUFFIX}`, 'wx', 0o600); }
        catch (error) {
          if (error.code === 'EEXIST') throw new Error('Een terminalvervanging bestaat al of vereist controle.');
          throw error;
        }
        try {
          await file.writeFile(Buffer.concat([MARKER, Buffer.from(JSON.stringify({
            version: 1, endpoint, attemptId, machineFingerprint, replacement: true,
          }))]));
          await file.sync();
        } finally { await file.close(); }
        return { attemptId };
      }
      if (await readReplacementMarker()) throw new Error('Een terminalvervanging vereist controle.');
      let file;
      try { file = await fs.open(filePath, 'wx', 0o600); }
      catch (error) {
        if (error.code === 'EEXIST') throw new Error('Een terminalkoppeling bestaat al of vereist controle.');
        throw error;
      }
      try {
        await file.writeFile(Buffer.concat([MARKER, Buffer.from(JSON.stringify({ version: 1, endpoint, attemptId, machineFingerprint }))]));
        await file.sync();
      } finally { await file.close(); }
      return { attemptId };
    });
  }

  function complete({ endpoint, attemptId, response }) {
    return exclusive(async () => {
      ensureStorage();
      const { client_id: clientId, secret, auth_required: authRequired } = response?.body || {};
      if (!validTerminalEndpoint(endpoint) || typeof attemptId !== 'string' || !/^[0-9a-f]{32}$/.test(attemptId)
          || response?.statusCode !== 200
          || !validField(clientId, 512) || !validField(secret, 4096) || typeof authRequired !== 'boolean') {
        throw new Error('De terminalkoppeling heeft ongeldige gegevens.');
      }
      const replacement = await readReplacementMarker();
      if (replacement) {
        if (replacement.endpoint !== endpoint || replacement.attemptId !== attemptId) {
          throw new Error('De terminalvervanging komt niet overeen en vereist controle.');
        }
        const data = safeStorage.encryptString(JSON.stringify({
          version: 1, endpoint, clientId, secret, authRequired, machineFingerprint: replacement.machineFingerprint,
        }));
        if (!Buffer.isBuffer(data) || !data.length || data.length > MAX_BYTES) {
          throw new Error('Veilige opslag is mislukt.');
        }
        const temporaryPath = `${filePath}.${attemptId}.replacement`;
        const temporary = await fs.open(temporaryPath, 'wx', 0o600);
        try {
          await temporary.writeFile(data);
          await temporary.sync();
        } finally { await temporary.close(); }
        await fs.rename(temporaryPath, filePath);
        await fs.unlink(`${filePath}${REPLACEMENT_SUFFIX}`);
        return;
      }
      const file = await fs.open(filePath, 'r+');
      try {
        const marker = parseMarker(await read(file));
        if (marker.endpoint !== endpoint || marker.attemptId !== attemptId) {
          throw new Error('De terminalkoppeling komt niet overeen en vereist controle.');
        }
        const data = safeStorage.encryptString(JSON.stringify({
          version: 1, endpoint, clientId, secret, authRequired, machineFingerprint: marker.machineFingerprint,
        }));
        if (!Buffer.isBuffer(data) || !data.length || data.length > MAX_BYTES) {
          throw new Error('Veilige opslag is mislukt.');
        }
        const written = await file.write(data, 0, data.length, 0);
        if (written.bytesWritten !== data.length) throw new Error('Veilige opslag is onvolledig.');
        await file.truncate(data.length);
        await file.sync();
      } finally { await file.close(); }
    });
  }

  async function load() {
    ensureStorage();
    if (await replacementPending()) {
      throw new Error('De terminalvervanging is niet afgerond en vereist controle.');
    }
    let file;
    try { file = await fs.open(filePath, 'r'); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    try {
      const data = await read(file);
      if (data.subarray(0, MARKER.length).equals(MARKER)) {
        parseMarker(data);
        throw new Error('De terminalkoppeling is niet afgerond en vereist controle.');
      }
      return decrypt(data);
    } finally { await file.close(); }
  }

  function readUnverifiedCredentials(endpoint) {
    return exclusive(async () => {
      if (!validTerminalEndpoint(endpoint)) throw new Error('Ongeldig lokaal terminaladres.');
      const value = await load();
      if (!value) return null;
      if (value.endpoint !== endpoint) throw new Error('Het terminaladres is gewijzigd; controleer de koppeling.');
      return { clientId: value.clientId, secret: value.secret, authRequired: value.authRequired };
    });
  }

  function inspect(endpoint) {
    return exclusive(async () => {
      ensureStorage();
      if (endpoint !== null && !validTerminalEndpoint(endpoint)) throw new Error('Ongeldig lokaal terminaladres.');
      if (await replacementPending()) return { state: 'replacement_incomplete' };
      let file;
      try { file = await fs.open(filePath, 'r'); }
      catch (error) { if (error.code === 'ENOENT') return { state: 'absent' }; throw error; }
      try {
        const data = await read(file);
        if (data.subarray(0, MARKER.length).equals(MARKER)) {
          parseMarker(data);
          return { state: 'incomplete' };
        }
        const saved = decrypt(data);
        if (endpoint === null) return { state: 'settings_missing' };
        if (saved.endpoint !== endpoint) return { state: 'endpoint_mismatch' };
        return { state: 'unverified' };
      } finally { await file.close(); }
    });
  }

  async function close() {
    closing = true;
    if (operation) await operation;
  }

  return Object.freeze({ begin, complete, readUnverifiedCredentials, inspect, close });
}

module.exports = { createPairBody, createTerminalPairingStore };
