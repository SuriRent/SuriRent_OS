const path = require('node:path');
const { execFile } = require('node:child_process');
const { app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage, Notification, safeStorage, screen, shell } = require('electron');
const { APP_URL, changesIdentity, isAllowedPopup, isTrustedOrigin, isWebUrl } = require('./navigation');
const { coversDisplay } = require('./window-layout');
const { PushController } = require('./push-controller');

let mainWindow;
let tray;
let quitting = false;
let push;

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function setWindowTitle(contents, title, url) {
  const window = BrowserWindow.fromWebContents(contents);
  if (!window) return;
  let hostname = 'SuriRent';
  try {
    const parsed = new URL(url);
    if (parsed.hostname) hostname = parsed.hostname;
  } catch {
    // Blank popups may receive their address later.
  }
  window.setTitle(`${title || 'SuriRent'} — ${hostname}`);
}

function createWindow() {
  const bounds = screen.getPrimaryDisplay().bounds;
  const window = new BrowserWindow({
    ...bounds,
    minWidth: 360,
    minHeight: 500,
    title: 'SuriRent',
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      backgroundThrottling: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  mainWindow = window;
  window.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    window.hide();
  });
  window.on('closed', () => { mainWindow = null; });
  let desiredTaskbarState;
  let appliedTaskbarState;
  let taskbarUpdateInFlight = false;
  let taskbarErrorShown = false;
  const helper = path.join(app.isPackaged ? process.resourcesPath : path.join(__dirname, 'build'), 'taskbar-helper.exe');
  const nativeHandle = window.getNativeWindowHandle();
  const handle = (nativeHandle.length === 8 ? nativeHandle.readBigUInt64LE() : BigInt(nativeHandle.readUInt32LE())).toString();

  function applyTaskbarState() {
    if (window.isDestroyed() || taskbarUpdateInFlight || desiredTaskbarState === appliedTaskbarState) return;
    const state = desiredTaskbarState;
    taskbarUpdateInFlight = true;
    execFile(helper, [handle, state ? '1' : '0'], { windowsHide: true }, (error, _stdout, stderr) => {
      taskbarUpdateInFlight = false;
      appliedTaskbarState = state;
      if (error) {
        console.error('Windows-taakbalk bijwerken mislukt:', error, stderr);
        if (!taskbarErrorShown && !window.isDestroyed()) {
          taskbarErrorShown = true;
          dialog.showErrorBox('SuriRent', 'De Windows-taakbalk kon niet worden verborgen. De app blijft bruikbaar.');
        }
      }
      applyTaskbarState();
    });
  }

  function updateTaskbarState() {
    if (window.isDestroyed()) return;
    const current = window.getBounds();
    desiredTaskbarState = window.isVisible() && !window.isMinimized() && coversDisplay(current, screen.getDisplayMatching(current).bounds);
    applyTaskbarState();
  }
  for (const event of ['move', 'resize', 'minimize', 'restore', 'hide', 'show']) {
    window.on(event, updateTaskbarState);
  }
  window.setBounds(bounds);
  updateTaskbarState();
  window.loadURL(APP_URL).catch((error) => {
    console.error('SuriRent kon niet worden geopend:', error);
  });
}

app.on('web-contents-created', (_event, contents) => {
  contents.on('page-title-updated', (event, title) => {
    event.preventDefault();
    setWindowTitle(contents, title, contents.getURL());
  });
  contents.on('did-navigate', (_event, url) => setWindowTitle(contents, contents.getTitle(), url));
  contents.on('will-navigate', (event, url) => {
    if (isWebUrl(url) || url.startsWith('blob:')) return;
    event.preventDefault();
    if (/^(mailto|tel):/i.test(url)) {
      shell.openExternal(url).catch((error) => console.error('Link openen mislukt:', error));
    }
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (isAllowedPopup(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          autoHideMenuBar: true,
          webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true },
        },
      };
    }
    if (/^(mailto|tel):/i.test(url)) {
      shell.openExternal(url).catch((error) => console.error('Link openen mislukt:', error));
    }
    return { action: 'deny' };
  });
  contents.on('did-fail-load', (_event, errorCode, description, url, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    const window = BrowserWindow.fromWebContents(contents);
    if (!window) return;
    dialog.showMessageBox(window, {
      type: 'error',
      title: 'SuriRent niet bereikbaar',
      message: 'De pagina kon niet worden geopend.',
      detail: `${description}\n${url}\nControleer je internetverbinding en probeer het opnieuw.`,
      buttons: ['Opnieuw proberen', 'Sluiten'],
    }).then(({ response }) => {
      if (response === 0 && !window.isDestroyed()) contents.loadURL(url).catch(console.error);
    }).catch(console.error);
  });
});

const hasInstanceLock = app.requestSingleInstanceLock();
if (!hasInstanceLock) app.quit();

app.on('second-instance', () => {
  if (app.isReady()) showMainWindow();
});
app.on('before-quit', () => {
  quitting = true;
  if (push) push.stopReceiver();
});

if (hasInstanceLock) app.whenReady().then(() => {
  const iconPath = app.isPackaged
    ? path.join(process.resourcesPath, 'surirent.ico')
    : path.join(__dirname, 'assets', 'surirent.ico');
  const icon = nativeImage.createFromPath(iconPath);
  if (icon.isEmpty()) throw new Error('Het systeemvakpictogram kon niet worden geladen.');
  tray = new Tray(icon);
  tray.setToolTip('SuriRent');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'SuriRent openen', click: showMainWindow },
    { type: 'separator' },
    { label: 'SuriRent volledig afsluiten', click: () => app.quit() },
  ]));
  tray.on('click', showMainWindow);

  const allowedPermissions = new Set(['media', 'notifications', 'clipboard-sanitized-write', 'fullscreen']);
  const session = require('electron').session.defaultSession;
  push = new PushController({
    session,
    safeStorage,
    userData: app.getPath('userData'),
    configPath: app.isPackaged ? path.join(process.resourcesPath, 'firebase.config.env') : path.join(__dirname, 'firebase.config.env'),
    showNotification: ({ title, body, url }) => {
      if (!Notification.isSupported()) {
        console.error('Windows-meldingen worden niet ondersteund op dit apparaat.');
        return;
      }
      const notice = new Notification({ title, body, icon: iconPath });
      notice.on('click', () => {
        showMainWindow();
        if (mainWindow && isTrustedOrigin(mainWindow.webContents.getURL())) {
          mainWindow.loadURL(new URL(url, APP_URL).href).catch((error) => console.error('Melding openen mislukt:', error.message));
        }
      });
      notice.show();
    },
  });
  try {
    push.load();
    push.resume().catch((error) => console.error('Meldingen starten mislukt:', error.message));
  } catch (error) {
    console.error('Meldingen laden mislukt:', error.message);
    dialog.showErrorBox('SuriRent meldingen', error.message);
  }
  session.webRequest.onBeforeRequest({ urls: ['https://app.surirent.sr/api/*'] }, (details, callback) => {
    const url = new URL(details.url);
    if (!changesIdentity(details.method, url.pathname) || (!push.state && !push.starting)) {
      callback({});
      return;
    }
    push.disable().catch((error) => console.error('Meldingen bij afmelden ontkoppelen mislukt:', error.message));
    callback({});
  });
  for (const action of ['status', 'enable', 'disable', 'test']) {
    ipcMain.handle(`desktop-push:${action}`, async (event) => {
      const ensureTrusted = () => {
        if (!mainWindow || !event.senderFrame || event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame ||
            !isTrustedOrigin(event.senderFrame.url)) {
          throw new Error('Meldingen zijn alleen beschikbaar in de SuriRent-app.');
        }
      };
      ensureTrusted();
      if (action === 'enable') {
        const { response } = await dialog.showMessageBox(mainWindow, {
          type: 'question',
          title: 'SuriRent meldingen',
          message: 'Meldingen op deze Windows-computer toestaan?',
          buttons: ['Toestaan', 'Annuleren'],
          defaultId: 1,
          cancelId: 1,
        });
        if (response !== 0) throw new Error('Toestemming voor meldingen is niet gegeven.');
        ensureTrusted();
      }
      return push[action]();
    });
  }
  session.setPermissionCheckHandler((_contents, permission, origin) =>
    isTrustedOrigin(origin) && allowedPermissions.has(permission));
  session.setPermissionRequestHandler((contents, permission, callback, details) => {
    const origin = details.requestingUrl || contents.getURL();
    if (!isTrustedOrigin(origin) || !isTrustedOrigin(contents.getURL()) || !allowedPermissions.has(permission)) {
      callback(false);
      return;
    }
    if (permission !== 'media' && permission !== 'notifications') {
      callback(true);
      return;
    }
    const window = BrowserWindow.fromWebContents(contents);
    if (!window) {
      callback(false);
      return;
    }
    const resource = permission === 'media' ? 'camera en/of microfoon' : 'meldingen';
    dialog.showMessageBox(window, {
      type: 'question',
      title: 'Toestemming voor SuriRent',
      message: `Mag SuriRent ${resource} gebruiken?`,
      buttons: ['Toestaan', 'Weigeren'],
      defaultId: 1,
      cancelId: 1,
    }).then(({ response }) => callback(response === 0)).catch((error) => {
      console.error('Toestemming vragen mislukt:', error);
      callback(false);
    });
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Navigatie', submenu: [
      { label: 'Terug', accelerator: 'Alt+Left', click: (_item, win) => {
        if (win && win.webContents.navigationHistory.canGoBack()) win.webContents.navigationHistory.goBack();
      } },
      { label: 'Vooruit', accelerator: 'Alt+Right', click: (_item, win) => {
        if (win && win.webContents.navigationHistory.canGoForward()) win.webContents.navigationHistory.goForward();
      } },
      { role: 'reload', label: 'Opnieuw laden' },
      { role: 'quit', label: 'Afsluiten' },
    ] },
  ]));
  createWindow();
  app.on('activate', () => {
    showMainWindow();
  });
}).catch((error) => {
  console.error('SuriRent kon niet worden gestart:', error);
  dialog.showErrorBox('SuriRent kon niet worden gestart', error.message);
  app.quit();
});

app.on('window-all-closed', () => app.quit());
