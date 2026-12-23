'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

function createSingleTrialGuard({ directory }) {
  if (!path.isAbsolute(directory)) throw new Error('De proefregistratie is niet beschikbaar.');
  const marker = path.join(directory, 'single-srd1-trial.attempt');

  async function check() {
    const info = await fs.stat(directory);
    if (!info.isDirectory()) throw new Error('De proefregistratie is niet beschikbaar.');
    try {
      await fs.lstat(marker);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    throw new Error('De proef is al geprobeerd en vereist handmatige controle.');
  }

  async function claim() {
    let file;
    try {
      file = await fs.open(marker, 'wx', 0o600);
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error('De proef is al geprobeerd en vereist handmatige controle.');
      throw error;
    }
    try {
      await file.writeFile('SuriRent single SRD 1 trial attempted\n');
      await file.sync();
    } finally {
      await file.close();
    }
  }

  return Object.freeze({ check, claim });
}

module.exports = { createSingleTrialGuard };
