'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('switches views without starting connector actions', () => {
  const names = ['dashboard', 'terminal', 'cloud', 'payments', 'settings'];
  const views = names.map(view => ({ dataset: { view }, hidden: view !== 'dashboard' }));
  const buttons = names.map(page => ({
    dataset: { page },
    classList: { toggle(name, value) { this[name] = value; } },
    setAttribute(name, value) { this[name] = value; },
    removeAttribute(name) { delete this[name]; },
    addEventListener(name, callback) { this[name] = callback; },
  }));
  const link = { dataset: { go: 'cloud' }, addEventListener(name, callback) { this[name] = callback; } };
  const elements = { breadcrumb: {}, 'page-title': {}, 'page-description': {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-live-setup-navigation.js'), 'utf8'), {
    document: {
      querySelectorAll: selector => selector === '[data-view]' ? views : selector === '[data-page]' ? buttons : [link],
      getElementById: id => elements[id],
    },
    window: { scrollTo() {} },
  });
  buttons[1].click();
  assert.equal(views[1].hidden, false);
  assert.equal(views[0].hidden, true);
  assert.equal(buttons[1]['aria-current'], 'page');
  assert.equal(elements['page-title'].textContent, 'PAX-terminal instellen');
  link.click();
  assert.equal(views[2].hidden, false);
  assert.equal(views[1].hidden, true);
  assert.equal(buttons[1]['aria-current'], undefined);
  assert.equal(elements.breadcrumb.textContent, 'CLOUDKOPPELING');
});
