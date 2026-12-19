'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { createBackgroundTray, installSafeQuit } = require('./pos-live-background');

test('closing hides the window, while the tray restores it or requests a full quit', () => {
  const window = new EventEmitter();
  const calls = [];
  let quitting = false;
  Object.assign(window, {
    isDestroyed: () => false, isMinimized: () => true,
    restore: () => calls.push('restore'), show: () => calls.push('show'),
    focus: () => calls.push('focus'), hide: () => calls.push('hide'),
  });
  class Tray extends EventEmitter {
    setToolTip(value) { this.tooltip = value; }
    setContextMenu(menu) { this.menu = menu; }
  }
  const { tray, show } = createBackgroundTray({
    app: { quit: () => calls.push('quit') }, window, Tray,
    Menu: { buildFromTemplate: template => template },
    nativeImage: { createFromPath: () => ({ isEmpty: () => false }) },
    iconPath: 'icon', isQuitting: () => quitting,
  });
  let prevented = false;
  window.emit('close', { preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.deepEqual(calls, ['hide']);
  tray.emit('click');
  tray.menu[0].click();
  show();
  assert.deepEqual(calls, ['hide', 'restore', 'show', 'focus', 'restore', 'show', 'focus', 'restore', 'show', 'focus']);
  tray.menu[2].click();
  assert.equal(calls.at(-1), 'quit');
  quitting = true;
  prevented = false;
  window.emit('close', { preventDefault() { prevented = true; } });
  assert.equal(prevented, false);
});

test('does not hide the window if the tray icon is unavailable', () => {
  const window = new EventEmitter();
  assert.throws(() => createBackgroundTray({
    window, nativeImage: { createFromPath: () => ({ isEmpty: () => true }) }, iconPath: 'missing',
  }), /systeemvakpictogram/);
  assert.equal(window.listenerCount('close'), 0);
});

test('full quit waits for ongoing work even when requested repeatedly', async () => {
  const app = new EventEmitter();
  let finish;
  let calls = 0;
  let quitting = false;
  let allowed = 0;
  const pending = new Promise(resolve => { finish = resolve; });
  app.quit = () => {
    let prevented = false;
    app.emit('before-quit', { preventDefault() { prevented = true; } });
    if (!prevented) allowed++;
  };
  installSafeQuit({
    app, shouldWait: () => true, close: () => { calls++; return pending; },
    onQuitting: value => { quitting = value; }, onFailure: error => { throw error; },
  });
  app.quit();
  app.quit();
  assert.equal(quitting, true);
  assert.equal(allowed, 0);
  await Promise.resolve();
  assert.equal(calls, 1);
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(allowed, 1);
});

test('a failed safe shutdown remains open and surfaces the failure', async () => {
  const app = new EventEmitter();
  let quitting;
  let failure;
  app.quit = () => { throw new Error('must not quit'); };
  installSafeQuit({
    app, shouldWait: () => true, close: async () => { throw new Error('not confirmed'); },
    onQuitting: value => { quitting = value; }, onFailure: error => { failure = error; },
  });
  let prevented = false;
  app.emit('before-quit', { preventDefault() { prevented = true; } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(prevented, true);
  assert.equal(quitting, false);
  assert.equal(failure.message, 'not confirmed');
});
