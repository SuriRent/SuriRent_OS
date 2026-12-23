'use strict';

const { app, BrowserWindow, dialog, ipcMain, safeStorage, Tray, Menu, nativeImage } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { liveEnvironment } = require('./pos-live-environment');
const { createLiveConnectorRegistration } = require('./pos-connector-registration');
const { createLiveSetupController } = require('./pos-live-setup-controller');
const { createLivePresence } = require('./pos-live-presence');
const { createCloudDiagnostics } = require('./pos-cloud-diagnostics');
const { createLivePaymentProcessor } = require('./pos-live-payment-processor');
const { createSingleTrialGuard } = require('./pos-single-trial');
const { createTerminalSettings } = require('./pos-terminal-settings');
const { createTerminalPairingStore } = require('./pos-terminal-pairing-store');
const { pairConfiguredTerminal } = require('./pos-live-terminal-pairing');
const { createConfiguredPaymentExecutor } = require('./pos-live-terminal-payment');
const {
  createLiveRecoveryInspector, createLiveRecoveryReporter, createLiveFollowUpReporter, createLivePendingStatusChecker,
} = require('./pos-live-recovery-inspector');
const { checkConfiguredTerminal } = require('./pos-terminal-http');
const { checkConfiguredTerminalAuthentication } = require('./pos-live-terminal-auth-check');
const { createBackgroundTray, installSafeQuit } = require('./pos-live-background');

const metadata = require('./package.json');
if (Object.hasOwn(metadata, 'posSingleTrial') && metadata.posSingleTrial !== true) {
  throw new Error('De proefconnectorconfiguratie is ongeldig.');
}
const environment = liveEnvironment(metadata);
app.setName(environment.name);
if (process.platform === 'win32') app.setAppUserModelId(environment.appId);
app.setPath('userData', path.join(app.getPath('appData'), environment.dataDirectory));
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
    const registration = createLiveConnectorRegistration({ appOrigin: environment.origin, credentialFile, safeStorage });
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
    let paymentProcessor;
    const presence = createLivePresence({ registration,
      onDiagnostic: createCloudDiagnostics(path.join(app.getPath('userData'), 'cloud-diagnose.log')),
      onDisconnect: () => {
        if (['starting', 'waiting'].includes(paymentProcessor?.status().phase)) {
          paymentProcessor.stop().catch(error => console.error('Stoppen van betaalverwerking mislukt:', error.message));
        }
      } });
    paymentProcessor = createLivePaymentProcessor({
      registration, presence,
      ...(metadata.posSingleTrial === true
        ? { singleTrialGuard: createSingleTrialGuard({ directory: app.getPath('userData') }) } : {}),
      executePayment: createConfiguredPaymentExecutor({
        terminalSettings, terminalPairing, safeStorage, journalDirectory: recoveryOptions.journalDirectory,
        presence, registration, isClosing: () => quitting || !window,
      }),
    });
    controller = createLiveSetupController({
      registration,
      presence,
      paymentProcessor,
      pairTerminal: (pairingCode, replaceExisting) => pairConfiguredTerminal({
        pairingCode, replaceExisting, loadSettings: () => terminalSettings.load(), store: terminalPairing,
        isClosing: () => quitting || !window,
        confirm: async (settings, { replaceExisting: replacing } = {}) => {
          const answer = await dialog.showMessageBox(window, {
            type: 'warning',
            buttons: ['Annuleren', replacing ? 'Koppeling herstellen' : 'Terminal koppelen'],
            defaultId: 0,
            cancelId: 0,
            title: replacing ? 'Bestaande terminalkoppeling herstellen' : 'Terminal via lokaal netwerk koppelen',
            message: replacing
              ? `De lokaal opgeslagen terminalkoppeling voor ${settings.address}:${settings.port} vervangen?`
              : `Een koppelverzoek naar ${settings.address}:${settings.port} sturen?`,
            detail: `${replacing
              ? 'Dit vervangt alleen de lokale terminalkoppelgegevens na een bevestigd antwoord. Cloudgegevens en de aparte transactieregistratie worden niet verwijderd. '
              : ''}De JSON-koppeling gebruikt onbeveiligde HTTP. De koppelcode en het terminalgeheim kunnen op het netwerk worden afgeluisterd of gewijzigd; de identiteit van de terminal wordt niet gecontroleerd. Gebruik dit alleen op een vertrouwd, afgeschermd netwerk. Dit start geen betaling en bevestigt geen betaalresultaat.`,
            noLink: true,
          });
          return answer.response === 1;
        },
      }),
      confirmPaymentProcessing: async () => {
        if (presence.status().phase !== 'connected' || terminalCheckActive || quitting || !window) {
          throw new Error('Start eerst de cloudverbinding en rond de terminalcontrole af.');
        }
        const settings = await terminalSettings.load();
        if (!settings) throw new Error('De pinautomaatinstellingen ontbreken.');
        const endpoint = `http://${settings.address}:${settings.port}`;
        const credentials = await terminalPairing.readUnverifiedCredentials(endpoint);
        if (!credentials || credentials.authRequired !== true) {
          throw new Error('Een lokale terminalregistratie met authenticatie ontbreekt.');
        }
        const answer = await dialog.showMessageBox(window, {
          type: 'warning',
          buttons: ['Annuleren', 'Betaalopdrachten inschakelen'],
          defaultId: 0,
          cancelId: 0,
          title: 'Echte betaalopdrachten inschakelen',
          message: 'Geautoriseerde kioskbetalingen automatisch naar de ingestelde pinautomaat sturen?',
          detail: 'Dit kan echte betalingen starten. Het lokale netwerk gebruikt onbeveiligde HTTP en de identiteit en antwoorden van de pinautomaat zijn niet onafhankelijk geverifieerd. De uitkomst wordt niet automatisch geboekt. Na één opdracht of een fout stopt de verwerking voor controle. Stoppen wacht op een lopende opdracht.',
          noLink: true,
        });
        if (answer.response !== 1) return false;
        const current = await terminalSettings.load();
        if (!current || current.address !== settings.address || current.port !== settings.port
            || presence.status().phase !== 'connected' || terminalCheckActive || quitting || !window) {
          throw new Error('De terminalinstellingen of cloudverbinding zijn gewijzigd.');
        }
        return true;
      },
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
      width: 1280, height: 850, minWidth: 480, minHeight: 600, title: environment.title,
      icon: iconPath,
      webPreferences: {
        preload: path.join(__dirname, 'pos-live-setup-preload.js'),
        contextIsolation: true, sandbox: true, nodeIntegration: false,
      },
    });
    background = createBackgroundTray({
      app, window, Tray, Menu, nativeImage, iconPath, title: environment.title, isQuitting: () => quitting,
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
    dialog.showErrorBox(environment.title, `De connector kon niet starten: ${error.message}`);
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

ipcMain.on('pos-live-setup:environment', event => {
  event.returnValue = environment.preview ? 'preview' : 'production';
});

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
handle('pos-live-setup:terminal-save', async (address, port, name) => {
  if (terminalCheckActive || quitting || controller.paymentProcessingActive()) {
    throw new Error('Stop eerst de terminalactie en de verwerking van betaalopdrachten.');
  }
  terminalCheckActive = true;
  try { return await controller.terminalAction(() => terminalSettings.save(address, port, name)); }
  finally { terminalCheckActive = false; }
},
  'Opslaan mislukt. Controleer het lokale IP-adres, de poort, de naam en de toegang tot de instellingen.');
handle('pos-live-setup:terminal-check', async () => {
  if (terminalCheckActive || quitting || controller.paymentProcessingActive()) {
    throw new Error('De terminalcontrole is al bezig of de betaalverwerking is actief.');
  }
  terminalCheckActive = true;
  try {
    return await controller.terminalAction(() => checkConfiguredTerminal({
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
    }));
  } finally {
    terminalCheckActive = false;
  }
}, 'De lokale verbinding is niet bevestigd. Controleer het adres en de pinautomaat.');
handle('pos-live-setup:terminal-auth-check', async () => {
  if (terminalCheckActive || quitting || controller.paymentProcessingActive()) {
    throw new Error('De terminalcontrole is al bezig of de betaalverwerking is actief.');
  }
  terminalCheckActive = true;
  try {
    return await controller.terminalAction(() => checkConfiguredTerminalAuthentication({
      loadSettings: () => terminalSettings.load(),
      store: terminalPairing,
      isClosing: () => quitting || !window,
      confirm: async settings => {
        const answer = await dialog.showMessageBox(window, {
          type: 'question',
          buttons: ['Annuleren', 'Alleen-lezen controle uitvoeren'],
          defaultId: 0,
          cancelId: 0,
          title: 'Ondertekende terminalverbinding testen',
          message: `Eén ondertekend statusverzoek sturen naar ${settings.address}:${settings.port}?`,
          detail: 'Dit stuurt één ondertekend GET-verzoek voor de huidige mandstatus. Het antwoord kan mandgegevens bevatten; deze worden niet getoond of opgeslagen. Er wordt geen betaling gestart. HTTP is onbeveiligd en de identiteit van de terminal wordt niet onafhankelijk geverifieerd.',
          noLink: true,
        });
        return answer.response === 1;
      },
    }));
  } finally {
    terminalCheckActive = false;
  }
}, 'De ondertekende terminalcontrole is niet bevestigd. Controleer de lokale koppeling en terminalstatus.');
handle('pos-live-setup:terminal-pairing-status', async () => {
  const settings = await terminalSettings.load();
  const endpoint = settings ? `http://${settings.address}:${settings.port}` : null;
  return terminalPairing.inspect(endpoint);
}, 'De lokale terminalregistratie kon niet worden gecontroleerd. Controleer de registratie handmatig.');
handle('pos-live-setup:terminal-pair', async (pairingCode, replaceExisting) => {
  if (environment.preview) throw new Error('Terminalkoppeling is in deze preview geblokkeerd.');
  if (terminalCheckActive || quitting || controller.paymentProcessingActive()) {
    throw new Error('De terminal is bezig of wordt afgesloten.');
  }
  if (typeof pairingCode !== 'string' || typeof replaceExisting !== 'boolean') {
    throw new Error('Ongeldige terminalkoppeling.');
  }
  terminalCheckActive = true;
  try { return await controller.terminalPair(pairingCode, replaceExisting); }
  finally { terminalCheckActive = false; }
}, environment.preview
  ? 'Terminal koppelen is in deze preview geblokkeerd om de bestaande koppeling te beschermen.'
  : 'De terminalkoppeling is niet bevestigd. Controleer de lokale registratie en koppel niet opnieuw.');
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
handle('pos-live-setup:start-payments', () => {
  if (environment.preview) throw new Error('Betaalopdrachten zijn in deze preview geblokkeerd.');
  return controller.startPaymentProcessing();
}, environment.preview
  ? 'Betaalopdrachten zijn in deze preview geblokkeerd totdat de betaalroute veilig is gecontroleerd.'
  : 'Betaalopdrachten niet gestart. Controleer de connector en de eerdere betaalstatus.');
handle('pos-live-setup:stop-payments', () => controller.stopPaymentProcessing(),
  'Betaalopdrachten niet gestopt. Controleer de bestaande betaling.');
handle('pos-live-setup:identity', () => controller.identity());
handle('pos-live-setup:recovery-candidates', () => controller.recoveryCandidates());
handle('pos-live-setup:prepared-invoices', after => controller.preparedInvoices(after),
  'De POS-voorbereidingen zijn niet beschikbaar. Start geen betaling.');
handle('pos-live-setup:inspect-prepared-invoice', identity => controller.inspectPreparedInvoice(identity),
  'De lokale blokkade is niet gecontroleerd. Controleer handmatig en start geen betaling.');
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
