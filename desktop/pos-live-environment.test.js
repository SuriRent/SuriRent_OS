'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { liveEnvironment } = require('./pos-live-environment');
const production = require('./electron-builder.pos-live.cjs');
const preview = require('./electron-builder.pos-preview.cjs');

test('preview build uses a different cloud origin, Windows identity and local profile', () => {
  const live = liveEnvironment(production.extraMetadata);
  const testProfile = liveEnvironment(preview.extraMetadata);
  assert.equal(live.origin, 'https://app.surirent.sr');
  assert.equal(testProfile.origin, 'https://preview.surirent.sr');
  assert.equal(testProfile.dataDirectory, 'SuriRent-POS-preview');
  assert.notEqual(testProfile.dataDirectory, live.dataDirectory);
  assert.notEqual(testProfile.appId, live.appId);
  assert.equal(preview.appId, testProfile.appId);
  assert.notEqual(preview.executableName, production.executableName);
  assert.notEqual(preview.directories.output, production.directories.output);
  assert.notEqual(preview.nsis.artifactName, production.nsis.artifactName);
  assert.ok(preview.files.includes('pos-live-environment.js'));
  assert.throws(() => liveEnvironment({ posEnvironment: 'unknown' }), /Onbekende POS-omgeving/);
});
