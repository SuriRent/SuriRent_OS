const test = require('node:test');
const assert = require('node:assert/strict');
const { TenantLock } = require('./tenant-lock');
const { TENANT_URL, isTenantNavigation, isTenantPopup } = require('./tenant-navigation');

const escape = { type: 'keyDown', key: 'Escape' };

test('vier keer Esc verlaat kioskmodus; vier nieuwe drukken sluiten de app', () => {
  const lock = new TenantLock();
  assert.equal(lock.locked, true);
  for (const time of [0, 200, 400]) assert.equal(lock.handle(escape, time), null);
  assert.equal(lock.handle(escape, 600), 'unlock');
  assert.equal(lock.locked, false);
  for (const time of [700, 900, 1100]) assert.equal(lock.handle(escape, time), null);
  assert.equal(lock.handle(escape, 1300), 'quit');
});

test('langzame of onderbroken Esc-reeksen ontgrendelen niet', () => {
  const lock = new TenantLock();
  for (const time of [0, 500, 1000, 3100]) assert.equal(lock.handle(escape, time), null);
  lock.handle({ type: 'keyDown', key: 'a' }, 3200);
  for (const time of [3300, 3400, 3500]) assert.equal(lock.handle(escape, time), null);
  assert.equal(lock.locked, true);
  assert.equal(lock.handle(escape, 3600), 'unlock');
});

test('vasthouden, key-up en gewijzigde Esc tellen niet als vier drukken', () => {
  const lock = new TenantLock();
  assert.equal(lock.handle(escape, 0), null);
  for (let i = 1; i < 10; i++) {
    assert.equal(lock.handle({ ...escape, isAutoRepeat: true }, i * 50), null);
    assert.equal(lock.handle({ ...escape, type: 'keyUp' }, i * 50), null);
  }
  assert.equal(lock.locked, true);
  assert.equal(lock.handle({ ...escape, control: true }, 600), null);
  for (const time of [700, 800, 900]) assert.equal(lock.handle(escape, time), null);
  assert.equal(lock.handle(escape, 1000), 'unlock');
});

test('huurdersapp gebruikt eigen startpagina en weigert native protocollen', () => {
  assert.equal(TENANT_URL, 'https://app.surirent.sr/kiosk/huurder');
  assert.equal(isTenantNavigation(`${TENANT_URL}?company=example`), true);
  for (const url of ['https://other.example', 'file:///C:/Windows', 'javascript:alert(1)',
    'http://app.surirent.sr', 'https://user:secret@app.surirent.sr/kiosk/huurder']) {
    assert.equal(isTenantNavigation(url), false, url);
  }
  assert.equal(isTenantPopup('https://payments.example/checkout'), true);
  assert.equal(isTenantPopup('blob:https://app.surirent.sr/document'), true);
  for (const url of ['file:///C:/Windows', 'javascript:alert(1)', 'ms-settings:', 'http://example.com',
    'blob:https://other.example/document', 'https://user:secret@payments.example']) {
    assert.equal(isTenantPopup(url), false, url);
  }
});
