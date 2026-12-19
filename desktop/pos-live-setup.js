'use strict';

const { app, BrowserWindow, dialog, ipcMain, safeStorage, Tray, Menu, nativeImage } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { APP_ORIGIN } = require('./navigation');
const { createLiveConnectorRegistration } = require('./pos-connector-registration');
const { createLiveSetupController } = require('./pos-live-setup-controller');
const { createLivePresence } = require('./pos-live-presence');
const { createTerminalSettings } = require('./pos-terminal-settings');
const { createTerminalPairingStore } = require('./pos-terminal-pairing-store');
const {
  createLiveRecoveryInspector, createLiveRecoveryReporter, createLiveFollowUpReporter, createLivePendingStatusChecker,
} = require('./pos-live-recovery-inspector');
const { checkConfiguredTerminal } = require('./pos-terminal-http');
const { createBackgroundTray, installSafeQuit } = require('./pos-live-background');

app.setName('SuriRent POS instellen');
if (process.platform === 'win32') app.setAppUserModelId('sr.surirent.poslive');
app.setPath('userData', path.join(app.getPath('appData'), 'SuriRent-POS-productie'));
const page = path.join(__dirname, 'pos-live-setup.html');
let window;
let controller;
let terminalSettings;
let terminalPairing;
let background;
let quitting = false;
let terminalCheckActive = false;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (background) background.show();
  });
  app.whenReady().then(async () => {
    await fs.mkdir(app.getPath('userData'), { recursive: true, mode: 0o700 });
    const credentialFile = path.join(app.getPath('userData'), 'connector.bin');
    terminalSettings = createTerminalSettings(path.join(app.getPath('userData'), 'terminal-settings.json'));
    terminalPairing = createTerminalPairingStore({
      filePath: path.join(app.getPath('userData'), 'terminal-pairing.bin'), safeStorage,
    });
    const registration = createLiveConnectorRegistration({ appOrigin: APP_ORIGIN, credentialFile, safeStorage });
    const recoveryOptions = {
      registration, terminalSettings, safeStorage,
      journalDirectory: path.join(app.getPath('userData'), 'terminal-journal'),
    };
    const recoveryInspector = createLiveRecoveryInspector(recoveryOptions);
    const recoveryReporter = createLiveRecoveryReporter(recoveryOptions);
    const followUpReporter = createLiveFollowUpReporter(recoveryOptions);
    const pendingStatusChecker = createLivePendingStatusChecker({
      ...recoveryOptions, terminalPairing, isClosing: () => quitting || !window,
    });
    controller = createLiveSetupController({
      registration,
      presence: createLivePresence({ registration }),
      recoveryInspector,
      recoveryReporter,
      followUpReporter,
      pendingStatusChecker,
      confirmRecoveryReport: async (identity, expectedOutcome) => {
        if (typeof identity?.transaction_id !== 'string'
            || !/^[A-Za-z0-9_-]{1,128}$/.test(identity.transaction_id)) {
          throw new Error('Ongeldige transactie.');
        }
        const descriptions = {
          unverified_terminal_pending: 'lopende transactie',
          unverified_terminal_success: 'succes gemeld',
          review: 'controle vereist',
        };
        if (!Object.hasOwn(descriptions, expectedOutcome)) throw new Error('Ongeldige terminalmelding.');
        const result = await dialog.showMessageBox(window, {
          type: 'warning',
          buttons: ['Annuleren', 'Melding doorgeven'],
          defaultId: 0,
          cancelId: 0,
          title: 'Ongeverifieerde melding doorgeven',
          message: `De eerste lokale terminalmelding voor transactie ${identity.transaction_id} doorgeven aan SuriRent?`,
          detail: `Eerste melding: ${descriptions[expectedOutcome]}. Dit is geen betaalbewijs en kan verouderd zijn. Er wordt geen betaling gestart of geboekt. Controleer de bestaande betaling handmatig en betaal niet opnieuw.`,
          noLink: true,
        });
        return result.response === 1;
      },
      confirmFollowUpReport: async (identity, expectedOutcome) => {
        if (typeof identity?.transaction_id !== 'string'
            || !/^[A-Za-z0-9_-]{1,128}$/.test(identity.transaction_id)
            || !['unverified_terminal_success', 'review'].includes(expectedOutcome)) {
          throw new Error('Ongeldige vervolgmelding.');
        }
        const description = expectedOutcome === 'unverified_terminal_success' ? 'succes gemeld' : 'controle vereist';
        const result = await dialog.showMessageBox(window, {
          type: 'warning',
          buttons: ['Annuleren', 'Vervolgmelding doorgeven'],
          defaultId: 0,
          cancelId: 0,
          title: 'Ongeverifieerde vervolgmelding doorgeven',
          message: `De lokaal opgeslagen vervolgmelding voor transactie ${identity.transaction_id} doorgeven aan SuriRent?`,
          detail: `Latere melding: ${description}. Dit is geen betaalbewijs en kan verouderd zijn. De pinautomaat wordt niet benaderd en er wordt geen betaling gestart of geboekt. Controleer de bestaande betaling handmatig; betaal niet opnieuw.`,
          noLink: true,
        });
        return result.response === 1;
      },
      confirmPendingStatus: async identity => {
        if (typeof identity?.transaction_id !== 'string'
            || !/^[A-Za-z0-9_-]{1,128}$/.test(identity.transaction_id)) {
          throw new Error('Ongeldige transactie.');
        }
        const settings = await terminalSettings.load();
        if (!settings || quitting || !window) throw new Error('De pinautomaatinstellingen zijn niet beschikbaar.');
        const result = await dialog.showMessageBox(window, {
          type: 'warning',
          buttons: ['Annuleren', 'Status opvragen'],
          defaultId: 0,
          cancelId: 0,
          title: 'Lopende transactie controleren',
          message: `De status van transactie ${identity.transaction_id} opvragen bij ${settings.address}:${settings.port}?`,
          detail: 'Dit verstuurt het transactienummer en ondertekende connectorgegevens via onbeveiligde HTTP op uw lokale netwerk. Het antwoord is niet geverifieerd en geen betaalbewijs. Er wordt geen betaling gestart, geboekt of automatisch doorgestuurd.',
          noLink: true,
        });
        return result.response === 1 ? { address: settings.address, port: settings.port } : null;
      },
      credentialExists: async () => {
        try { await fs.access(credentialFile); return true; }
        catch (error) { if (error.code === 'ENOENT') return false; throw error; }
      },
    });
    const iconPath = app.isPackaged
      ? path.join(process.resourcesPath, 'pos-connector.ico')
      : path.join(__dirname, 'assets', 'pos-connector.ico');
    window = new BrowserWindow({
      width: 1280, height: 850, minWidth: 480, minHeight: 600, title: 'SuriRent POS Connector',
      icon: iconPath,
      webPreferences: {
        preload: path.join(__dirname, 'pos-live-setup-preload.js'),
        contextIsolation: true, sandbox: true, nodeIntegration: false,
      },
    });
    background = createBackgroundTray({
      app, window, Tray, Menu, nativeImage, iconPath, isQuitting: () => quitting,
    });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    window.webContents.session.webRequest.onBeforeRequest((details, callback) => {
      callback({ cancel: !details.url.startsWith('file:') });
    });
    window.on('closed', () => { window = null; });
    await window.loadFile(page);
  }).catch(error => {
    console.error('POS instellen kon niet starten:', error.message);
    dialog.showErrorBox('SuriRent POS Connector', `De connector kon niet starten: ${error.message}`);
    app.quit();
  });
  app.on('window-all-closed', () => app.quit());
  installSafeQuit({
    app,
    shouldWait: () => Boolean(controller),
    close: () => controller.close().then(() => Promise.all([terminalSettings.close(), terminalPairing.close()])),
    onQuitting: value => { quitting = value; },
    onFailure: error => {
      console.error('POS instellen kon niet veilig afsluiten:', error.message);
      if (background) background.show();
      dialog.showErrorBox('Afsluiten niet bevestigd', 'De connector kon niet veilig worden afgesloten. Controleer eventuele lopende betalingen handmatig; start geen nieuwe betaling.');
    },
  });
}

function trusted(event) {
  return window && event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame
    && event.senderFrame.url === pathToFileURL(page).href;
}

function handle(channel, action, failure = 'De actie is niet bevestigd. Controleer de registratie en verbinding in SuriRent.') {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!trusted(event) || !controller) throw new Error('Ongeldig verzoek.');
    try { return { ok: true, value: await action(...args) }; }
    catch (error) {
      console.error(`POS instellen: ${channel}:`, error.message);
      return { ok: false, error: failure };
    }
  });
}

handle('pos-live-setup:status', () => controller.status());
handle('pos-live-setup:terminal-load', () => terminalSettings.load(),
  'Pinautomaatinstellingen konden niet worden gelezen. Controleer het lokale instellingenbestand.');
handle('pos-live-setup:terminal-save', (address, port, name) => terminalSettings.save(address, port, name),
  'Opslaan mislukt. Controleer het lokale IP-adres, de poort, de naam en de toegang tot de instellingen.');
handle('pos-live-setup:terminal-check', async () => {
  if (terminalCheckActive || quitting) throw new Error('De terminalcontrole is al bezig of wordt afgesloten.');
  terminalCheckActive = true;
  try {
    return await checkConfiguredTerminal({
      loadSettings: () => terminalSettings.load(),
      isClosing: () => quitting || !window,
      confirm: async settings => {
        const answer = await dialog.showMessageBox(window, {
          type: 'question',
          buttons: ['Annuleren', 'Verbinding testen'],
          defaultId: 0,
          cancelId: 0,
          title: 'Lokale verbinding testen',
          message: `Een statusverzoek sturen naar ${settings.address}:${settings.port}?`,
          detail: 'Dit gebruikt onbeveiligde HTTP op uw lokale netwerk. Er worden geen koppelgegevens verzonden en geen betaling gestart. Het antwoord bewijst niet dat dit de juiste pinautomaat is.',
          noLink: true,
        });
        return answer.response === 1;
      },
    });
  } finally {
    terminalCheckActive = false;
  }
}, 'De lokale verbinding is niet bevestigd. Controleer het adres en de pinautomaat.');
handle('pos-live-setup:terminal-pairing-status', async () => {
  const settings = await terminalSettings.load();
  const endpoint = settings ? `http://${settings.address}:${settings.port}` : null;
  return terminalPairing.inspect(endpoint);
}, 'De lokale terminalregistratie kon niet worden gecontroleerd. Controleer de registratie handmatig.');
handle('pos-live-setup:enroll', (id, token) => {
  if (typeof id !== 'string' || typeof token !== 'string' || id.length !== 36 || token.length !== 43) {
    throw new Error('Ongeldige koppelgegevens.');
  }
  return controller.enroll(id, token);
});
handle('pos-live-setup:check', () => controller.checkConnection());
handle('pos-live-setup:start-presence', () => controller.startPresence(),
  'Cloudverbinding niet gestart. Controleer de registratie en verbinding.');
handle('pos-live-setup:stop-presence', () => controller.stopPresence(),
  'Cloudverbinding niet gestopt. Controleer de connector.');
handle('pos-live-setup:identity', () => controller.identity());
handle('pos-live-setup:recovery-candidates', () => controller.recoveryCandidates());
handle('pos-live-setup:inspect-local-recovery', identity => controller.inspectLocalRecovery(identity),
  'De lokale vergelijking is niet bevestigd. Controleer handmatig en start geen nieuwe betaling.');
handle('pos-live-setup:report-local-recovery', (identity, outcome) => controller.reportLocalRecovery(identity, outcome),
  'De herstelmelding is niet bevestigd. Controleer handmatig en start geen nieuwe betaling.');
handle('pos-live-setup:report-local-follow-up', (identity, outcome) => controller.reportLocalFollowUp(identity, outcome),
  'De vervolgmelding is niet bevestigd. Controleer handmatig; probeer niet opnieuw en start geen nieuwe betaling.');
handle('pos-live-setup:check-pending-status', identity => controller.checkPendingStatus(identity),
  'De terminalstatus is niet bevestigd. Controleer de lokale terminalregistratie en de bestaande betaling; start geen nieuwe betaling.');
handle('pos-live-setup:release', (id, token) => {
  if (typeof id !== 'string' || typeof token !== 'string' || id.length !== 36 || token.length !== 43) {
    throw new Error('Ongeldige ontkoppelgegevens.');
  }
  return controller.release(id, token);
});
