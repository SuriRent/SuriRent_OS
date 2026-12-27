const path = require('node:path');
const { app, BrowserWindow, Menu, dialog, nativeImage, screen } = require('electron');
const { isTrustedOrigin } = require('./navigation');
const { isTenantNavigation: isKioskNavigation, isTenantPopup: isKioskPopup } = require('./tenant-navigation');
const { NavigationRecovery, observeNavigationRequests } = require('./navigation-recovery');
const { TenantLock } = require('./tenant-lock');

function startKiosk({ name, appId, startUrl, iconName }) {
  app.setName(name);
  app.setPath('userData', path.join(app.getPath('appData'), name));
  if (process.platform === 'win32') app.setAppUserModelId(appId);

  const lock = new TenantLock();
  let mainWindow;
  let recovery;
  let quitting = false;
  let icon;

  function showMainWindow() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }

  function unlockWindows() {
    for (const window of BrowserWindow.getAllWindows()) {
      window.setKiosk(false);
      window.setFullScreen(false);
      window.setClosable(true);
      window.setMinimizable(true);
      window.setMaximizable(true);
    }
  }

  app.on('web-contents-created', (_event, contents) => {
    contents.on('before-input-event', (event, input) => {
      if (input.key === 'Escape') event.preventDefault();
      if (lock.locked && (input.key === 'F11' || input.key === 'F12' ||
          ((input.control || input.meta) && ['r', 'w', 'q', 'n', 't', 'l', 'i', 'j'].includes(input.key.toLowerCase())))) {
        event.preventDefault();
      }
      const action = lock.handle(input);
      if (action === 'unlock') unlockWindows();
      if (action === 'quit') app.quit();
    });
    for (const eventName of ['will-navigate', 'will-redirect']) {
      contents.on(eventName, (event, url) => {
        const allowed = contents === mainWindow?.webContents ? isKioskNavigation(url) : isKioskPopup(url);
        if (!allowed) {
          event.preventDefault();
          console.error(`${name}: navigatie buiten de toegestane app is geblokkeerd.`);
        }
      });
    }
    contents.setWindowOpenHandler(({ url }) => {
      if (!isKioskPopup(url)) return { action: 'deny' };
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          title: name, icon, autoHideMenuBar: true,
          kiosk: lock.locked, fullscreen: lock.locked,
          closable: true, minimizable: !lock.locked, maximizable: !lock.locked,
          webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, devTools: false },
        },
      };
    });
    contents.on('did-create-window', (window) => protectWindow(window));
  });

  function protectWindow(window) {
    window.setMenu(null);
    window.on('leave-full-screen', () => {
      if (lock.locked && !window.isDestroyed()) {
        window.setKiosk(true);
        window.setFullScreen(true);
      }
    });
    window.on('close', (event) => {
      if (!quitting && lock.locked && window === mainWindow) event.preventDefault();
    });
  }

  function createWindow() {
    mainWindow = new BrowserWindow({
      ...screen.getPrimaryDisplay().bounds,
      title: name, icon, autoHideMenuBar: true,
      kiosk: true, fullscreen: true, closable: false, minimizable: false, maximizable: false,
      webPreferences: {
        nodeIntegration: false, contextIsolation: true, sandbox: true,
        webSecurity: true, devTools: false, backgroundThrottling: false,
      },
    });
    protectWindow(mainWindow);
    recovery = new NavigationRecovery({
      isTrusted: isTrustedOrigin,
      reload: (url) => {
        if (!mainWindow.isDestroyed()) mainWindow.loadURL(url).catch((error) => console.error(`${name} herstellen mislukt:`, error.message));
      },
    });
    const contents = mainWindow.webContents;
    contents.on('did-start-navigation', (details) => {
      if (details.isMainFrame) recovery.navigationStarted(details.url);
    });
    contents.on('did-navigate', (_event, url, status) => recovery.navigated(url, status));
    contents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
      if (!isMainFrame || code === -3 || recovery.networkFailed(url, code)) return;
      console.error(`${name} openen mislukt:`, code, description);
      dialog.showMessageBox(mainWindow, {
        type: 'error', title: name, message: `${name} kon niet worden geopend.`,
        detail: 'Controleer de internetverbinding.', buttons: ['Opnieuw proberen'],
      }).then(() => {
        if (!mainWindow.isDestroyed()) contents.loadURL(startUrl).catch((error) => console.error(error.message));
      }).catch((error) => console.error('Verbindingsmelding tonen mislukt:', error.message));
    });
    mainWindow.on('closed', () => {
      recovery.reset();
      app.quit();
    });
    contents.session.setPermissionCheckHandler((_contents, permission, origin) =>
      isTrustedOrigin(origin) && ['media', 'clipboard-sanitized-write', 'fullscreen'].includes(permission));
    contents.session.setPermissionRequestHandler((requestingContents, permission, callback, details) => {
      const origin = details.requestingUrl || requestingContents.getURL();
      const allowed = isTrustedOrigin(origin) && isTrustedOrigin(requestingContents.getURL()) &&
        ['media', 'clipboard-sanitized-write', 'fullscreen'].includes(permission);
      if (!allowed || permission !== 'media') return callback(allowed);
      dialog.showMessageBox(mainWindow, {
        type: 'question', title: name, message: 'Camera en/of microfoon toestaan?',
        buttons: ['Toestaan', 'Weigeren'], defaultId: 1, cancelId: 1,
      }).then(({ response }) => callback(response === 0)).catch((error) => {
        console.error('Cameratoestemming vragen mislukt:', error.message);
        callback(false);
      });
    });
    mainWindow.loadURL('about:blank').then(async () => {
      try {
        await observeNavigationRequests(contents, recovery);
      } catch (error) {
        console.error('Navigatiebewaking starten mislukt:', error.message);
      }
      if (!mainWindow.isDestroyed()) await mainWindow.loadURL(startUrl);
    }).catch((error) => console.error(`${name} openen mislukt:`, error.message));
  }

  const hasInstanceLock = app.requestSingleInstanceLock();
  if (!hasInstanceLock) app.quit();
  app.on('second-instance', showMainWindow);
  app.on('before-quit', () => { quitting = true; });
  app.on('window-all-closed', () => app.quit());

  if (hasInstanceLock) app.whenReady().then(() => {
    require('./auto-update').startAutoUpdate();
    const iconPath = app.isPackaged ? path.join(process.resourcesPath, iconName) : path.join(__dirname, 'assets', iconName);
    icon = nativeImage.createFromPath(iconPath);
    if (icon.isEmpty()) throw new Error(`Het icoon van ${name} kon niet worden geladen.`);
    Menu.setApplicationMenu(null);
    createWindow();
  }).catch((error) => {
    console.error(`${name} starten mislukt:`, error);
    dialog.showErrorBox(`${name} kon niet starten`, error.message);
    app.quit();
  });
}

module.exports = { startKiosk };
