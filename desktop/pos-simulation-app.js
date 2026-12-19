'use strict';

const { app, BrowserWindow, ipcMain, safeStorage } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createConnectorRegistration } = require('./pos-connector-registration');
const { createSimulationController } = require('./pos-simulation-controller');

const localLab = process.argv.includes('--pos-lab');
app.setName(localLab ? 'SuriRent POS proeftuin' : 'SuriRent POS proefconnector');
app.setPath('userData', path.join(app.getPath('appData'), localLab ? 'SuriRent-POS-proeftuin' : 'SuriRent-POS-proefconnector'));

const page = path.join(__dirname, 'pos-simulation-app.html');
let window;
let controller;
let quitting = false;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (window) { if (window.isMinimized()) window.restore(); window.focus(); }
  });

  app.whenReady().then(async () => {
    await fs.mkdir(app.getPath('userData'), { recursive: true, mode: 0o700 });
    const credentialFile = path.join(app.getPath('userData'), 'connector.bin');
    const registration = createConnectorRegistration({
      appOrigin: localLab ? 'http://127.0.0.1:18033' : 'http://127.0.0.1:18002',
      allowLocalHttp: true, credentialFile, safeStorage,
    });
    controller = createSimulationController({
      registration,
      credentialExists: async () => {
        try { await fs.access(credentialFile); return true; }
        catch (error) { if (error.code === 'ENOENT') return false; throw error; }
      },
    });
    window = new BrowserWindow({
      width: 720, height: 720, minWidth: 480, minHeight: 600,
      title: localLab ? 'SuriRent POS proeftuin' : 'SuriRent POS proefconnector',
      webPreferences: {
        preload: path.join(__dirname, 'pos-simulation-preload.js'),
        contextIsolation: true, sandbox: true, nodeIntegration: false,
      },
    });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    window.webContents.session.webRequest.onBeforeRequest((details, callback) => {
      callback({ cancel: !details.url.startsWith('file:') });
    });
    window.on('closed', () => { window = null; });
    await window.loadFile(page);
    if (localLab) window.setTitle('SuriRent POS proeftuin');
  }).catch(error => {
    console.error('De proefconnector kon niet starten:', error.message);
    app.quit();
  });

  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', event => {
    if (quitting || !controller) return;
    event.preventDefault();
    quitting = true;
    controller.close().then(() => app.quit(), error => {
      console.error('Proefconnector kon niet veilig afsluiten:', error.message);
      quitting = false;
    });
  });
}

function trusted(event) {
  return window && event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame
    && event.senderFrame.url === pathToFileURL(page).href;
}

function handle(channel, action) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!trusted(event) || !controller) throw new Error('Ongeldig verzoek.');
    try { return { ok: true, value: await action(...args) }; }
    catch {
      return { ok: false, error: 'De actie is niet bevestigd. Controleer de registratie en proefstatus in SuriRent.' };
    }
  });
}

handle('pos-simulation:status', () => controller.status());
handle('pos-simulation:enroll', (id, token) => {
  if (typeof id !== 'string' || typeof token !== 'string' || id.length !== 36 || token.length !== 43) {
    throw new Error('Ongeldige koppelgegevens.');
  }
  return controller.enroll(id, token);
});
handle('pos-simulation:start', simulateTimeout => controller.start(simulateTimeout));
handle('pos-simulation:stop', () => controller.stop());
handle('pos-simulation:identity', () => controller.identity());
handle('pos-simulation:release', (id, token) => {
  if (typeof id !== 'string' || typeof token !== 'string' || id.length !== 36 || token.length !== 43) {
    throw new Error('Ongeldige ontkoppelgegevens.');
  }
  return controller.release(id, token);
});
