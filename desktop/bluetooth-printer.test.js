const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { installBluetoothPrinter } = require('./bluetooth-printer');

function fixture() {
  const contents = new EventEmitter();
  contents.url = 'https://app.surirent.sr/kiosk';
  contents.getURL = () => contents.url;
  contents.isDestroyed = () => false;
  const ipcMain = new EventEmitter();
  const session = { setBluetoothPairingHandler(handler) { this.pair = handler; } };
  const windows = [];
  const parent = { isDestroyed: () => false };
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.webContents = new EventEmitter();
      this.webContents.mainFrame = {};
      this.messages = [];
      this.webContents.send = (...args) => this.messages.push(args);
      this.destroyed = false;
      windows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    loadFile() { return Promise.resolve(); }
    close() { this.destroyed = true; this.emit('closed'); }
    static fromWebContents() { return parent; }
  }
  installBluetoothPrinter({ contents, BrowserWindow, ipcMain, session, webContents: { fromFrame: () => contents } });
  const emit = (devices, callback) => {
    let prevented = false;
    contents.emit('select-bluetooth-device', { preventDefault() { prevented = true; } }, devices, callback);
    assert.equal(prevented, true);
  };
  const respond = (window, value, sender = window.webContents) => {
    ipcMain.emit('bluetooth-dialog:response', { sender, senderFrame: sender.mainFrame }, value);
  };
  return { contents, session, windows, ipcMain, emit, respond };
}

test('laat apparaten tijdens het zoeken bijwerken en kiest alleen het geselecteerde apparaat', () => {
  const f = fixture();
  const results = [];
  f.emit([], (id) => results.push(id));
  const dialog = f.windows[0];
  dialog.webContents.emit('did-finish-load');
  f.emit([{ deviceId: 'printer', deviceName: 'Bonprinter' }], () => assert.fail('duplicate callback'));
  assert.deepEqual(dialog.messages.at(-1)[1], { kind: 'select', devices: [{ id: 'printer', name: 'Bonprinter' }] });
  f.respond(dialog, { deviceId: 'printer' }, { mainFrame: {} });
  assert.deepEqual(results, []);
  f.respond(dialog, { deviceId: 'printer' });
  assert.deepEqual(results, ['printer']);
  assert.equal(f.ipcMain.listenerCount('bluetooth-dialog:response'), 0);
});

test('annuleert zoeken bij sluiten, navigatie, verdwenen apparaat of onbetrouwbare pagina', () => {
  for (const action of ['close', 'navigate', 'missing', 'untrusted']) {
    const f = fixture();
    const results = [];
    if (action === 'untrusted') f.contents.url = 'https://other.example';
    f.emit([{ deviceId: 'printer', deviceName: 'Bonprinter' }], (id) => results.push(id));
    if (action === 'close') f.windows[0].close();
    if (action === 'navigate') f.contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    if (action === 'missing') f.respond(f.windows[0], { deviceId: 'other' });
    assert.deepEqual(results, [''], action);
  }
});

test('vraagt toestemming en pincode bij Bluetooth-koppeling', () => {
  for (const kind of ['confirm', 'confirmPin', 'providePin']) {
    const f = fixture();
    const responses = [];
    f.session.pair({ frame: { url: 'https://app.surirent.sr/kiosk' }, pairingKind: kind, pin: '123456' },
      (value) => responses.push(value));
    const dialog = f.windows[0];
    dialog.webContents.emit('did-finish-load');
    f.respond(dialog, { confirmed: true, pin: '1234' });
    assert.deepEqual(responses, [kind === 'providePin' ? { confirmed: true, pin: '1234' } : { confirmed: true }]);
  }
});

test('weigert koppeling zonder vertrouwde pagina of geldige pincode', () => {
  const f = fixture();
  const responses = [];
  f.session.pair({ frame: { url: 'https://other.example' }, pairingKind: 'confirm' }, (value) => responses.push(value));
  assert.deepEqual(responses, [{ confirmed: false }]);
  f.session.pair({ frame: { url: 'https://app.surirent.sr' }, pairingKind: 'providePin' }, (value) => responses.push(value));
  f.respond(f.windows[0], { confirmed: true, pin: '' });
  assert.deepEqual(responses[1], { confirmed: false });
});
