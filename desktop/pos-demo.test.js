'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createDemo } = require('./pos-demo');

test('books only the fictitious invoice after a matching simulated approval', async () => {
  const demo = createDemo();
  assert.throws(() => demo.book(), /nog niet bevestigd/);
  assert.equal((await demo.start()).status, 'reported_success');
  await assert.rejects(demo.start(), /bestaat al/);
  assert.equal(demo.snapshot().invoiceStatus, 'open');
  assert.equal(demo.book().invoiceStatus, 'paid');
  assert.equal(demo.book().events.filter((event) => event.includes('proeffactuur')).length, 1);
});

test('keeps an uncertain result blocked until the same simulated transaction is confirmed', async () => {
  const demo = createDemo();
  const started = await demo.start({ timeout: true });
  assert.equal(started.status, 'review');
  assert.throws(() => demo.book(), /nog niet bevestigd/);
  assert.equal((await demo.check()).status, 'pending');
  await assert.rejects(demo.start(), /bestaat al/);
  demo.finish();
  const checked = await demo.check();
  assert.equal(checked.transactionId, started.transactionId);
  assert.equal(checked.status, 'reported_success');
  assert.equal(demo.book().invoiceStatus, 'paid');
});
