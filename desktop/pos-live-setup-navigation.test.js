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
    window: { scrollTo() {}, posLiveSetup: { preview: false } },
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

test('preview labels identify the isolated environment and do not claim payment support', () => {
  const elements = {
    'environment-label': {}, 'environment-cloud': {}, 'environment-notice': {}, 'terminal-preview-note': { hidden: true },
    breadcrumb: {}, 'page-title': {}, 'page-description': {},
  };
  const cloud = {
    dataset: { page: 'cloud' }, classList: { toggle() {} }, setAttribute() {}, removeAttribute() {},
    addEventListener(name, callback) { this[name] = callback; },
  };
  const document = {
    querySelectorAll: selector => selector === '[data-page]' ? [cloud] : [],
    getElementById: id => elements[id],
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-live-setup-navigation.js'), 'utf8'), {
    document, window: { posLiveSetup: { preview: true }, scrollTo() {} },
  });
  assert.match(document.title, /Preview/);
  assert.match(elements['environment-label'].textContent, /PREVIEW/);
  assert.match(elements['environment-cloud'].textContent, /Preview/);
  assert.match(elements['environment-notice'].textContent, /PIN-betalingen zijn nog geblokkeerd/);
  assert.equal(elements['terminal-preview-note'].hidden, false);
  cloud.click();
  assert.match(elements['page-description'].textContent, /previewomgeving/);
});
