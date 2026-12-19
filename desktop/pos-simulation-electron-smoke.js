'use strict';

const assert = require('node:assert/strict');
const { app, safeStorage } = require('electron');

if (!process.env.POS_SMOKE_APPDATA) throw new Error('Afzonderlijke testmap is verplicht.');
app.setPath('appData', process.env.POS_SMOKE_APPDATA);
const timeout = setTimeout(() => { console.error('Proefvenster reageert niet.'); app.exit(1); }, 20000);

app.on('browser-window-created', (_event, window) => {
  window.webContents.once('did-finish-load', async () => {
    try {
      assert.equal(safeStorage.isEncryptionAvailable(), true);
      assert.equal(safeStorage.decryptString(safeStorage.encryptString('proef')), 'proef');
      const result = await window.webContents.executeJavaScript(`(async () => ({
        title: document.title,
        notice: document.querySelector('.notice').textContent,
        status: await window.posSimulation.status(),
        invalid: await window.posSimulation.enroll('invalid', 'invalid'),
        start: await window.posSimulation.start()
      }))()`);
      assert.match(result.title, /proefconnector/i);
      assert.match(result.notice, /Geen verbinding met Uni5Pay/);
      assert.equal(result.status.ok, true);
      assert.equal(result.status.value.phase, 'unregistered');
      assert.equal(result.invalid.ok, false);
      assert.equal(result.start.ok, false);
      console.log('Electron-proefvenster en veilige opslag werken.');
      clearTimeout(timeout);
      app.quit();
    } catch (error) {
      console.error(error);
      clearTimeout(timeout);
      app.exit(1);
    }
  });
});

require('./pos-simulation-app');
