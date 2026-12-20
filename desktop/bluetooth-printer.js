const path = require('node:path');
const { isTrustedOrigin } = require('./navigation');

function installBluetoothPrinter({ contents, BrowserWindow, ipcMain, session, webContents }) {
  let chooser;
  const dialogs = new Set();

  function openDialog(parent, update, onResponse, onCancel) {
    const window = new BrowserWindow({
      parent, modal: true, width: 460, height: 480, minWidth: 360, minHeight: 300,
      title: 'Bluetooth printer', autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, 'bluetooth-dialog-preload.js'),
        nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true,
      },
    });
    let ready = false;
    let done = false;
    let current = update;
    const send = () => {
      if (ready && !window.isDestroyed()) window.webContents.send('bluetooth-dialog:update', current);
    };
    const finish = (value) => {
      if (done) return;
      done = true;
      dialogs.delete(controller);
      ipcMain.removeListener('bluetooth-dialog:response', receive);
      if (!window.isDestroyed()) window.close();
      onResponse(value);
    };
    const receive = (event, value) => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) return;
      finish(value);
    };
    ipcMain.on('bluetooth-dialog:response', receive);
    window.webContents.once('did-finish-load', () => { ready = true; send(); });
    window.on('closed', () => finish(onCancel));
    window.loadFile(path.join(__dirname, 'bluetooth-dialog.html')).catch((error) => {
      console.error('Bluetoothvenster openen mislukt:', error);
      finish(onCancel);
    });
    const controller = {
      update: (data) => { current = data; send(); },
      cancel: () => finish(onCancel),
    };
    dialogs.add(controller);
    return controller;
  }

  contents.on('select-bluetooth-device', (event, devices, callback) => {
    event.preventDefault();
    if (!isTrustedOrigin(contents.getURL()) || contents.isDestroyed()) {
      callback('');
      return;
    }
    const list = devices.map((device) => ({
      id: device.deviceId, name: device.deviceName || 'Onbekend Bluetooth-apparaat',
    }));
    if (chooser) {
      chooser.devices = list;
      chooser.dialog.update({ kind: 'select', devices: list });
      return;
    }
    const parent = BrowserWindow.fromWebContents(contents);
    if (!parent || parent.isDestroyed()) {
      callback('');
      return;
    }
    chooser = { devices: list, dialog: null };
    chooser.dialog = openDialog(parent, { kind: 'select', devices: list }, (value) => {
      const selected = chooser?.devices.find((device) => device.id === value?.deviceId);
      chooser = null;
      callback(isTrustedOrigin(contents.getURL()) && selected ? selected.id : '');
    }, null);
  });

  contents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) {
      for (const dialog of dialogs) dialog.cancel();
    }
  });
  contents.on('destroyed', () => {
    for (const dialog of dialogs) dialog.cancel();
  });

  session.setBluetoothPairingHandler((details, callback) => {
    const frame = details.frame;
    const parent = frame && webContents.fromFrame(frame) === contents && BrowserWindow.fromWebContents(contents);
    if (!parent || parent.isDestroyed() || !isTrustedOrigin(frame.url) || !isTrustedOrigin(contents.getURL())
        || !['confirm', 'confirmPin', 'providePin'].includes(details.pairingKind)) {
      callback({ confirmed: false });
      return;
    }
    openDialog(parent, { kind: details.pairingKind, pin: details.pin }, (value) => {
      const trusted = !contents.isDestroyed() && isTrustedOrigin(contents.getURL()) && isTrustedOrigin(frame.url);
      if (!trusted || value?.confirmed !== true) return callback({ confirmed: false });
      if (details.pairingKind === 'providePin') {
        if (typeof value.pin !== 'string' || !value.pin.trim() || value.pin.length > 16) return callback({ confirmed: false });
        return callback({ confirmed: true, pin: value.pin.trim() });
      }
      callback({ confirmed: true });
    }, { confirmed: false });
  });
}

module.exports = { installBluetoothPrinter };
