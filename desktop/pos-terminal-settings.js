'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { validTerminalEndpoint } = require('./pos-terminal-endpoint');

function validate(address, port, name = '') {
  if (typeof address !== 'string' || typeof port !== 'string'
      || !validTerminalEndpoint(`http://${address}:${port}`)) {
    throw new Error('Gebruik een lokaal IPv4-adres en een poort van 1 tot en met 65535.');
  }
  if (typeof name !== 'string' || name.length > 80 || name !== name.trim()
      || /[\u0000-\u001f\u007f-\u009f]/.test(name)) {
    throw new Error('Gebruik een herkenbare naam van maximaal 80 tekens zonder besturingstekens.');
  }
  return { address, port, name };
}

function createTerminalSettings(filePath) {
  if (!path.isAbsolute(filePath)) throw new Error('Ongeldig pad voor pinautomaatinstellingen.');
  let operation;
  let closing = false;

  async function load() {
    let data;
    try { data = await fs.readFile(filePath, 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    const saved = JSON.parse(data);
    const keys = saved && typeof saved === 'object' && !Array.isArray(saved) && Object.keys(saved).sort().join(',');
    if (keys !== 'address,port' && keys !== 'address,name,port') {
      throw new Error('Ongeldige opgeslagen pinautomaatinstellingen.');
    }
    return validate(saved.address, saved.port, keys === 'address,port' ? '' : saved.name);
  }

  function save(address, port, name = '') {
    const settings = validate(address, port, name);
    if (closing || operation) throw new Error('De pinautomaatinstellingen zijn bezig of worden afgesloten.');
    const task = (async () => {
      const temp = `${filePath}.${randomUUID()}.tmp`;
      let created = false;
      try {
        const file = await fs.open(temp, 'wx', 0o600);
        created = true;
        try {
          await file.writeFile(JSON.stringify(settings), 'utf8');
          await file.sync();
        } finally { await file.close(); }
        await fs.rename(temp, filePath);
        created = false;
      } finally {
        if (created) {
          try { await fs.unlink(temp); }
          catch (error) { console.error('Tijdelijk instellingenbestand kon niet worden verwijderd:', error.message); }
        }
      }
      return settings;
    })();
    operation = task;
    return task.finally(() => { if (operation === task) operation = null; });
  }

  async function close() {
    closing = true;
    if (operation) await operation;
  }

  return { load, save, close };
}

module.exports = { createTerminalSettings };
