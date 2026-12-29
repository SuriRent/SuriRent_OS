const path = require('node:path');
const { app, BrowserWindow, Notification, dialog, ipcMain, safeStorage, webContents: allContents } = require('electron');
const { APP_URL, isTrustedOrigin, persistAdminSessionCookie } = require('./navigation');
const { PushController, createIdentityMonitor } = require('./push-controller');
const { installBluetoothPrinter } = require('./bluetooth-printer');
const { createWifiPrinterHelper, PORT: PRINTER_HELPER_PORT } = require('./wifi-printer-helper');

const resourcePath = (name) => (app.isPackaged ? path.join(process.resourcesPath, name) : path.join(__dirname, name));

// Zet meldingen, Bluetooth- en WiFi-printers aan voor de ingebedde SuriRent-app.
function installDesktopFeatures({ contents, getWindow, showWindow, openUrl }) {
  const session = contents.session;
  const iconPath = resourcePath('surirent.ico');
  let push;
  let printerHelper;

  // Een ingebedde view heeft geen eigen venster; geef het Launcher-venster als ouder door.
  class HostWindow extends BrowserWindow {
    static fromWebContents(target) {
      return target === contents ? getWindow() : BrowserWindow.fromWebContents(target);
    }
  }
  installBluetoothPrinter({ contents, BrowserWindow: HostWindow, ipcMain, session, webContents: allContents });

  try {
    push = new PushController({
      session, safeStorage,
      getAuthToken: () => (contents.isDestroyed() ? '' : contents.executeJavaScript("localStorage.getItem('admin_token') || ''")),
      userData: app.getPath('userData'),
      configPath: resourcePath('firebase.config.env'),
      showNotification: ({ title, body, url }) => {
        if (!Notification.isSupported()) return;
        const notice = new Notification({ title, body, icon: iconPath });
        notice.on('click', () => {
          showWindow();
          openUrl(new URL(url, APP_URL).href);
        });
        notice.show();
      },
    });
    push.load();
    push.resume().catch((error) => console.error('Meldingen starten mislukt:', error.message));
  } catch (error) {
    console.error('Meldingen laden mislukt:', error.message);
    push = null;
  }

  session.webRequest.onHeadersReceived({ urls: ['https://app.surirent.sr/api/*'] }, (details, callback) => {
    callback({ responseHeaders: persistAdminSessionCookie(details.url, details.responseHeaders || {}) });
  });
  if (push) {
    const identityMonitor = createIdentityMonitor(push);
    session.webRequest.onBeforeRequest({ urls: ['https://app.surirent.sr/*'] }, (details, callback) => {
      identityMonitor.before(details);
      callback({});
    });
    session.webRequest.onCompleted({ urls: ['https://app.surirent.sr/api/*'] }, identityMonitor.finished);
    session.webRequest.onErrorOccurred({ urls: ['https://app.surirent.sr/api/*'] }, identityMonitor.finished);
    for (const action of ['status', 'enable', 'disable', 'test']) {
      ipcMain.handle(`desktop-push:${action}`, async (event) => {
        const trusted = () => event.sender === contents && event.senderFrame === contents.mainFrame && isTrustedOrigin(event.senderFrame.url);
        if (!trusted()) throw new Error('Meldingen zijn alleen beschikbaar in de SuriRent-app.');
        if (action === 'enable') {
          const { response } = await dialog.showMessageBox(getWindow(), {
            type: 'question', title: 'SuriRent meldingen',
            message: 'Meldingen op deze Windows-computer toestaan?',
            buttons: ['Toestaan', 'Annuleren'], defaultId: 1, cancelId: 1,
          });
          if (response !== 0) throw new Error('Toestemming voor meldingen is niet gegeven.');
          if (!trusted()) throw new Error('Meldingen zijn alleen beschikbaar in de SuriRent-app.');
        }
        return push[action]();
      });
    }
  }

  try {
    printerHelper = createWifiPrinterHelper({
      BrowserWindow: HostWindow, dialog, getMainWindow: getWindow, showMainWindow: showWindow,
      userData: app.getPath('userData'), safeStorage,
    });
    // Poort al bezet (bijv. losse SuriRent-app actief): dan neemt die de printers over.
    printerHelper.on('error', (error) => console.error('Printerhulp starten mislukt:', error.message));
    printerHelper.listen(PRINTER_HELPER_PORT, '127.0.0.1');
  } catch (error) {
    console.error('Printerhulp starten mislukt:', error.message);
  }

  return {
    close() {
      if (push) push.stopReceiver();
      if (printerHelper) printerHelper.close();
    },
  };
}

module.exports = { installDesktopFeatures };
