'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function makeElements() {
  const elements = {};
  for (const id of ['status', 'enroll', 'check', 'presence-start', 'presence-stop', 'presence-status', 'release', 'show-identity',
    'error', 'local-identity', 'release-id', 'release-code', 'id', 'token',
    'recovery-candidates', 'recovery-results', 'recovery-summary', 'recovery-list',
    'terminal-address', 'terminal-port', 'terminal-name', 'terminal-save', 'terminal-message',
    'terminal-check', 'terminal-check-status',
    'terminal-summary', 'ip-preview', 'name-preview', 'cloud-summary', 'cloud-info', 'side-status',
    'pairing-local-check', 'pairing-local-status']) {
    elements[id] = { disabled: false, hidden: true, textContent: '', value: '', children: [], dataset: {},
      replaceChildren(...children) { this.children = children; },
      addEventListener(type, callback) { this[type] = callback; } };
  }
  return elements;
}

test('cloud indicators require a fresh connection rather than only a registration', async () => {
  const elements = makeElements();
  let state = { registered: true, registrationState: 'ready', presencePhase: 'stopped',
    presenceFresh: false, connectionChecked: true };
  let refresh;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-live-setup-ui.js'), 'utf8'), {
    document: { getElementById: id => elements[id] },
    window: { posLiveSetup: {
      status: async () => ({ ok: true, value: state }),
      terminalLoad: async () => ({ ok: true, value: null }),
    } },
    setInterval(callback) { refresh = callback; },
  });
  await new Promise(resolve => setImmediate(resolve));
  const check = (text, color) => {
    for (const id of ['cloud-summary', 'cloud-info', 'side-status']) {
      assert.equal(elements[id].textContent, text);
      assert.equal(elements[id].dataset.state, color);
    }
  };
  check('Niet verbonden', 'disconnected');
  state = { ...state, presencePhase: 'connected', presenceFresh: true };
  await refresh();
  check('Verbonden', 'connected');
  state = { ...state, presenceFresh: false };
  await refresh();
  check('Storing', 'warning');
  state = { ...state, presencePhase: 'error' };
  await refresh();
  check('Storing', 'warning');
  state = null;
  await refresh();
  check('Status onbekend', 'warning');
});

test('only checks local terminal registration on request and clears stale status on settings changes', async () => {
  const elements = makeElements();
  let calls = 0;
  let state = 'absent';
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-live-setup-ui.js'), 'utf8'), {
    document: { getElementById: id => elements[id] },
    window: { posLiveSetup: {
      status: async () => ({ ok: true, value: { registered: false, registrationState: 'absent', busy: false } }),
      terminalLoad: async () => ({ ok: true, value: null }),
      terminalSave: async () => ({ ok: true, value: { address: '192.168.1.1', port: '8080', name: '' } }),
      terminalPairingStatus: async () => { calls++; return { ok: true, value: { state } }; },
    } },
    setInterval() {},
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 0);
  elements['pairing-local-check'].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(elements['pairing-local-status'].textContent, /Geen lokale terminalregistratie/);
  state = 'unverified';
  elements['pairing-local-check'].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(elements['pairing-local-status'].textContent, /niet geverifieerd/);
  state = 'endpoint_mismatch';
  elements['pairing-local-check'].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(elements['pairing-local-status'].textContent, /wijkt af/);
  elements['terminal-save'].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(elements['pairing-local-status'].textContent, /nog geen lokale controle/);
  assert.equal(calls, 3);
});

test('discards a delayed pairing result as soon as terminal settings are edited', async () => {
  const elements = makeElements();
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-live-setup-ui.js'), 'utf8'), {
    document: { getElementById: id => elements[id] },
    window: { posLiveSetup: {
      status: async () => ({ ok: true, value: { registered: false, registrationState: 'absent', busy: false } }),
      terminalLoad: async () => ({ ok: true, value: null }),
      terminalSave: async () => ({ ok: true, value: { address: '192.168.1.1', port: '8080', name: '' } }),
      terminalPairingStatus: () => pending,
    } },
    setInterval() {},
  });
  await new Promise(resolve => setImmediate(resolve));
  elements['pairing-local-check'].click();
  elements['terminal-address'].input();
  await new Promise(resolve => setImmediate(resolve));
  finish({ ok: true, value: { state: 'unverified' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(elements['pairing-local-status'].textContent, /nog geen lokale controle/);
  assert.match(elements['terminal-summary'].textContent, /niet opgeslagen/);
  assert.match(elements['terminal-message'].textContent, /laatst opgeslagen instellingen/);
});

test('tests the saved terminal connection only on request and clears it when settings change', async () => {
  const elements = makeElements();
  let calls = 0;
  let result = { ok: true, value: { state: 'cancelled' } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-live-setup-ui.js'), 'utf8'), {
    document: { getElementById: id => elements[id] },
    window: { posLiveSetup: {
      status: async () => ({ ok: true, value: { registered: false, registrationState: 'absent', busy: false } }),
      terminalLoad: async () => ({ ok: true, value: { address: '192.168.1.20', port: '8080', name: '' } }),
      terminalSave: async () => ({ ok: true, value: { address: '192.168.1.21', port: '8080', name: '' } }),
      terminalCheck: async () => { calls++; return result; },
    } },
    setInterval() {},
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 0);
  assert.equal(elements['terminal-check'].disabled, false);
  elements['terminal-check'].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(elements['terminal-check-status'].textContent, /geannuleerd.*geen verzoek/);
  result = { ok: true, value: { state: 'reachable' } };
  elements['terminal-check'].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(elements['terminal-check-status'].textContent, /identiteit.*niet geverifieerd/);
  elements['terminal-address'].input();
  assert.equal(elements['terminal-check'].disabled, true);
  assert.match(elements['terminal-check-status'].textContent, /instellingen|Instellingen/);
  elements['terminal-check'].click();
  assert.equal(calls, 2);
  elements['terminal-save'].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements['terminal-check'].disabled, false);
  result = { ok: false, error: 'Verbinding mislukt.' };
  elements['terminal-check'].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(elements['terminal-check-status'].textContent, /Verbinding mislukt/);
});

function makeNode(tag) {
  return {
    tag, textContent: '', children: [],
    append(...children) { this.children.push(...children); },
    setAttribute(name, value) { this[name] = value; },
    addEventListener(type, callback) { this[type] = callback; },
  };
}

test('loads and saves terminal settings only on request without contacting a terminal', async () => {
  const elements = makeElements();
  const calls = [];
  let finishSave;
  const pending = new Promise(resolve => { finishSave = resolve; });
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-live-setup-ui.js'), 'utf8'), {
    document: { getElementById: id => elements[id] },
    window: { posLiveSetup: {
      status: async () => ({ ok: true, value: { registered: false, registrationState: 'absent', busy: false } }),
      terminalLoad: async () => ({ ok: true, value: { address: '192.168.1.20', port: '1234', name: 'Kassa 1' } }),
      terminalSave: (...args) => { calls.push(args); return pending; },
    } },
    setInterval() {},
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements['terminal-address'].value, '192.168.1.20');
  assert.equal(elements['terminal-name'].value, 'Kassa 1');
  assert.equal(elements['name-preview'].textContent, 'Kassa 1');
  assert.deepEqual(calls, []);
  elements['terminal-address'].value = ' 10.1.2.3 ';
  elements['terminal-port'].value = ' 5678 ';
  elements['terminal-name'].value = ' Kassa 2 ';
  elements['terminal-save'].click();
  assert.equal(elements['terminal-address'].disabled, true);
  assert.equal(elements['terminal-name'].disabled, true);
  assert.deepEqual(calls, [['10.1.2.3', '5678', 'Kassa 2']]);
  finishSave({ ok: true, value: { address: '10.1.2.3', port: '5678', name: 'Kassa 2' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(elements['terminal-message'].textContent, /niet gecontroleerd of verbonden/);
  assert.equal(elements['terminal-address'].disabled, false);
  assert.equal(elements['terminal-name'].disabled, false);
  assert.equal(elements['name-preview'].textContent, 'Kassa 2');
});

test('does not save over unreadable terminal settings and reports failures', async () => {
  const elements = makeElements();
  let saves = 0;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-live-setup-ui.js'), 'utf8'), {
    document: { getElementById: id => elements[id] },
    window: { posLiveSetup: {
      status: async () => ({ ok: true, value: { registered: false, registrationState: 'absent', busy: false } }),
      terminalLoad: async () => ({ ok: false, error: 'Lezen mislukt.' }),
      terminalSave: async () => { saves++; },
    } },
    setInterval() {},
  });
  await new Promise(resolve => setImmediate(resolve));
  elements['terminal-save'].click();
  assert.equal(saves, 0);
  assert.match(elements['terminal-message'].textContent, /Lezen mislukt/);
});

test('reports a failed terminal save and allows correction', async () => {
  const elements = makeElements();
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-live-setup-ui.js'), 'utf8'), {
    document: { getElementById: id => elements[id] },
    window: { posLiveSetup: {
      status: async () => ({ ok: true, value: { registered: false, registrationState: 'absent', busy: false } }),
      terminalLoad: async () => ({ ok: true, value: null }),
      terminalSave: async () => ({ ok: false, error: 'Opslaan mislukt.' }),
    } },
    setInterval() {},
  });
  await new Promise(resolve => setImmediate(resolve));
  elements['terminal-save'].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(elements['terminal-message'].textContent, /Opslaan mislukt/);
  assert.equal(elements['terminal-save'].disabled, false);
});

test('requires explicit actions and clears codes after use', async () => {
  const elements = makeElements();
  const calls = [];
  const context = {
    document: { getElementById: id => elements[id] },
    window: { posLiveSetup: {
      status: async () => ({ ok: true, value: { registered: true, registrationState: 'ready', busy: false } }),
      checkConnection: async () => { calls.push('check'); return { ok: true }; },
      identity: async () => ({ ok: true, value: { id: 'connector-id', incomplete: true } }),
      release: async (...args) => { calls.push(args); return { ok: true }; },
    } },
    setInterval() {},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-live-setup-ui.js'), 'utf8'), context);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, []);
  elements.check.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['check']);
  elements['show-identity'].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(elements['local-identity'].textContent, /connector-id.*niet afgerond/);
  elements['release-code'].value = 'one-time-code';
  elements.release.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls[1], ['connector-id', 'one-time-code']);
  assert.equal(elements['release-code'].value, '');
  assert.equal(elements['local-identity'].textContent, '');
});

test('starts and stops cloud presence only on request without suggesting payments are active', async () => {
  const elements = makeElements();
  let phase = 'stopped';
  const calls = [];
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-live-setup-ui.js'), 'utf8'), {
    document: { getElementById: id => elements[id] },
    window: { posLiveSetup: {
      status: async () => ({ ok: true, value: {
        registered: true, registrationState: 'ready', busy: false, presencePhase: phase, presenceFresh: phase === 'connected',
      } }),
      terminalLoad: async () => ({ ok: true, value: null }),
      startPresence: async () => { calls.push('start'); phase = 'connected'; return { ok: true, value: { phase } }; },
      stopPresence: async () => { calls.push('stop'); phase = 'stopped'; return { ok: true }; },
    } },
    setInterval() {},
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, []);
  assert.equal(elements['presence-start'].disabled, false);
  assert.equal(elements['presence-stop'].disabled, true);
  elements['presence-start'].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['start']);
  assert.match(elements['presence-status'].textContent, /actief.*geen betaalopdrachten/);
  assert.equal(elements['presence-stop'].disabled, false);
  elements['presence-stop'].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['start', 'stop']);
  assert.match(elements['presence-status'].textContent, /gestopt/);
});

test('does not send registration data if local status is unavailable', async () => {
  const elements = makeElements();
  let enrolls = 0;
  const context = {
    document: { getElementById: id => elements[id] },
    window: { posLiveSetup: {
      status: async () => ({ ok: false }),
      enroll: async () => { enrolls++; return { ok: true }; },
    } },
    setInterval() {},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-live-setup-ui.js'), 'utf8'), context);
  await new Promise(resolve => setImmediate(resolve));
  elements.id.value = 'connector-id';
  elements.token.value = 'one-time-code';
  elements.enroll.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(enrolls, 0);
  assert.equal(elements.token.value, '');
  assert.equal(elements.enroll.disabled, true);
});

test('blocks unsafe actions for incomplete and unreadable registrations', async () => {
  const elements = makeElements();
  let state = 'incomplete';
  let refresh;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-live-setup-ui.js'), 'utf8'), {
    document: { getElementById: id => elements[id] },
    window: { posLiveSetup: {
      status: async () => ({ ok: true, value: { registered: true, registrationState: state, busy: false } }),
      terminalLoad: async () => ({ ok: true, value: null }),
    } },
    setInterval(callback) { refresh = callback; },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(elements.status.textContent, /niet afgerond/);
  assert.equal(elements.enroll.disabled, true);
  assert.equal(elements.check.disabled, true);
  assert.equal(elements['recovery-candidates'].disabled, true);
  assert.equal(elements['show-identity'].disabled, false);
  assert.equal(elements.release.disabled, false);
  state = 'unreadable';
  await refresh();
  assert.match(elements.status.textContent, /niet leesbaar/);
  assert.equal(elements['show-identity'].disabled, true);
  assert.equal(elements.release.disabled, true);
  assert.equal(elements.enroll.disabled, true);
  state = 'ready';
  await refresh();
  assert.match(elements.status.textContent, /cloudverbinding niet gecontroleerd/);
  assert.equal(elements.check.disabled, false);
});

test('fails closed when the registration status is missing or inconsistent', async () => {
  const elements = makeElements();
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-live-setup-ui.js'), 'utf8'), {
    document: { getElementById: id => elements[id] },
    window: { posLiveSetup: {
      status: async () => ({ ok: true, value: { registered: false, registrationState: 'ready', busy: false } }),
      terminalLoad: async () => ({ ok: true, value: null }),
    } },
    setInterval() {},
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements.status.textContent, 'Status niet beschikbaar');
  assert.equal(elements.enroll.disabled, true);
  assert.equal(elements.check.disabled, true);
});

test('shows only explicitly requested recovery candidates and clears stale results', async () => {
  const elements = makeElements();
  let calls = 0;
  let registered = true;
  let refresh;
  let result = { ok: true, value: {
    operations: [{ obligation_kind: 'invoice', obligation_id: '<img onerror=alert(1)>',
      transaction_id: 'txn-1', state: 'review' }], truncated: true,
  } };
  const context = {
    document: {
      getElementById: id => elements[id],
      createElement: makeNode,
    },
    window: { posLiveSetup: {
      status: async () => ({ ok: true, value: { registered, registrationState: registered ? 'ready' : 'absent', busy: false } }),
      recoveryCandidates: async () => { calls++; return result; },
    } },
    setInterval(callback) { refresh = callback; },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-live-setup-ui.js'), 'utf8'), context);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 0);
  elements['recovery-candidates'].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.equal(elements['recovery-results'].hidden, false);
  assert.match(elements['recovery-summary'].textContent, /onvolledig/);
  assert.equal(elements['recovery-list'].children[0].tag, 'li');
  assert.match(elements['recovery-list'].children[0].children[0].textContent, /<img onerror=alert\(1\)>.*Vereist controle/);

  elements['terminal-port'].input();
  assert.equal(elements['recovery-results'].hidden, true);
  assert.equal(elements['recovery-list'].children.length, 0);

  result = { ok: false, error: 'Controle niet beschikbaar.' };
  elements['recovery-candidates'].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements['recovery-results'].hidden, true);
  assert.equal(elements['recovery-list'].children.length, 0);
  assert.match(elements.error.textContent, /Controle niet beschikbaar/);
  result = { ok: true, value: { operations: [], truncated: false } };
  elements['recovery-candidates'].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(elements['recovery-summary'].textContent, /bewijst niet dat betalen veilig is/);
  registered = false;
  await refresh();
  assert.equal(elements['recovery-results'].hidden, true);
  assert.equal(elements['recovery-candidates'].disabled, true);
});

test('exposes recovery listing only through its dedicated IPC action', async () => {
  let bridge;
  const calls = [];
  const electron = {
    contextBridge: { exposeInMainWorld: (name, value) => { assert.equal(name, 'posLiveSetup'); bridge = value; } },
    ipcRenderer: { invoke: async (...args) => { calls.push(args); return { ok: true }; } },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-live-setup-preload.js'), 'utf8'), {
    require: name => { assert.equal(name, 'electron'); return electron; },
  });
  assert.deepEqual(calls, []);
  await bridge.recoveryCandidates();
  await bridge.inspectLocalRecovery({ transaction_id: 'txn' });
  await bridge.reportLocalRecovery({ transaction_id: 'txn' }, 'review');
  await bridge.reportLocalFollowUp({ transaction_id: 'txn' }, 'review');
  await bridge.checkPendingStatus({ transaction_id: 'txn' });
  await bridge.terminalLoad();
  await bridge.terminalSave('10.0.0.1', '1234', 'Kassa');
  await bridge.terminalCheck();
  await bridge.startPresence();
  await bridge.stopPresence();
  assert.deepEqual(calls, [
    ['pos-live-setup:recovery-candidates'],
    ['pos-live-setup:inspect-local-recovery', { transaction_id: 'txn' }],
    ['pos-live-setup:report-local-recovery', { transaction_id: 'txn' }, 'review'],
    ['pos-live-setup:report-local-follow-up', { transaction_id: 'txn' }, 'review'],
    ['pos-live-setup:check-pending-status', { transaction_id: 'txn' }],
    ['pos-live-setup:terminal-load'],
    ['pos-live-setup:terminal-save', '10.0.0.1', '1234', 'Kassa'],
    ['pos-live-setup:terminal-check'],
    ['pos-live-setup:start-presence'],
    ['pos-live-setup:stop-presence'],
  ]);
});

test('compares a selected recovery record only on request and treats the match as no proof', async () => {
  const elements = makeElements();
  let calls = 0;
  let outcome;
  let amountCents = 102501;
  let currency = 'SRD';
  const row = { company_id: 'company', connector_id: 'connector', obligation_kind: 'invoice',
    obligation_id: 'invoice-1', transaction_id: 'txn', state: 'review' };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-live-setup-ui.js'), 'utf8'), {
    document: { getElementById: id => elements[id], createElement: makeNode },
    window: { posLiveSetup: {
      status: async () => ({ ok: true, value: { registered: true, registrationState: 'ready', busy: false } }),
      terminalLoad: async () => ({ ok: true, value: null }),
      recoveryCandidates: async () => ({ ok: true, value: { operations: [row], truncated: false } }),
      inspectLocalRecovery: async request => {
        calls++;
        assert.equal(request.transaction_id, 'txn');
        return { ok: true, value: {
          transactionId: 'txn', localRegistration: 'matches', amountCents, currency, localOutcome: outcome,
        } };
      },
    } },
    setInterval() {},
  });
  await new Promise(resolve => setImmediate(resolve));
  elements['recovery-candidates'].click();
  await new Promise(resolve => setImmediate(resolve));
  const [, button, comparison] = elements['recovery-list'].children[0].children;
  assert.equal(calls, 0);
  button.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.match(comparison.textContent, /Opdrachtbedrag: SRD 1\.025,01/);
  assert.match(comparison.textContent, /geen betaalbewijs.*geen terminalresultaat/);
  outcome = 'unverified_terminal_success';
  button.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(comparison.textContent, /eerste terminalantwoord meldde succes.*niet geverifieerd.*geen betaalbewijs/);
  outcome = 'not_recorded';
  button.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(comparison.textContent, /zegt niet of er is betaald.*geen betaalbewijs/);
  outcome = 'unexpected';
  button.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(comparison.textContent, /Vergelijking niet bevestigd/);
  outcome = 'not_recorded';
  amountCents = 1.5;
  button.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(comparison.textContent, /Vergelijking niet bevestigd/);
  amountCents = 102501;
  currency = 'XYZ';
  button.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(comparison.textContent, /Vergelijking niet bevestigd/);
});

test('offers recovery reporting only after a recorded match and handles cancellation and uncertainty', async () => {
  const elements = makeElements();
  let outcome = 'not_recorded';
  let attempt = 'not_attempted';
  let confirmation = 'unconfirmed';
  let calls = 0;
  let response = { ok: true, value: { status: 'cancelled' } };
  const row = { company_id: 'company', connector_id: 'connector', obligation_kind: 'invoice',
    obligation_id: 'invoice-1', transaction_id: 'txn', state: 'review' };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-live-setup-ui.js'), 'utf8'), {
    document: { getElementById: id => elements[id], createElement: makeNode },
    window: { posLiveSetup: {
      status: async () => ({ ok: true, value: { registered: true, registrationState: 'ready', busy: false } }),
      terminalLoad: async () => ({ ok: true, value: null }),
      recoveryCandidates: async () => ({ ok: true, value: { operations: [row], truncated: false } }),
      inspectLocalRecovery: async () => ({ ok: true, value: {
        transactionId: 'txn', localRegistration: 'matches', amountCents: 1025, currency: 'SRD',
        localOutcome: outcome, localReportAttempt: attempt,
        localReportConfirmation: confirmation,
      } }),
      reportLocalRecovery: async (value, selected) => { calls++; assert.equal(value.transaction_id, 'txn'); assert.equal(selected, 'unverified_terminal_success'); return response; },
    } },
    setInterval() {},
  });
  await new Promise(resolve => setImmediate(resolve));
  elements['recovery-candidates'].click();
  await new Promise(resolve => setImmediate(resolve));
  const [, compare, , report, message] = elements['recovery-list'].children[0].children;
  assert.equal(report.hidden, true);
  compare.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(report.hidden, true);
  assert.equal(calls, 0);
  outcome = 'unverified_terminal_success';
  attempt = 'attempted';
  compare.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(report.hidden, true);
  assert.match(message.textContent, /al geprobeerd.*probeer niet opnieuw/);
  confirmation = 'confirmed';
  compare.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(report.hidden, true);
  assert.match(message.textContent, /bevestigde eerder.*geen actuele betaalstatus of betaalbewijs/);
  attempt = 'not_attempted';
  compare.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(report.hidden, true);
  assert.match(elements['recovery-list'].children[0].children[2].textContent, /Vergelijking niet bevestigd/);
  confirmation = 'unconfirmed';
  compare.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(report.hidden, false);
  report.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(message.textContent, /geannuleerd/);
  assert.equal(report.disabled, false);
  response = { ok: false, error: 'Doorgifte onzeker' };
  report.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(message.textContent, /niet bevestigd.*probeer niet opnieuw/);
  assert.equal(report.disabled, true);
  compare.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(report.hidden, true);
  assert.equal(calls, 2);
});

test('shows a later terminal status as unverified and does not offer to resend it', async () => {
  const elements = makeElements();
  let followUp = { outcome: 'unverified_terminal_success', attempt: 'attempted', confirmation: 'confirmed' };
  const row = { company_id: 'company', connector_id: 'connector', obligation_kind: 'invoice',
    obligation_id: 'invoice-1', transaction_id: 'txn', state: 'review' };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-live-setup-ui.js'), 'utf8'), {
    document: { getElementById: id => elements[id], createElement: makeNode },
    window: { posLiveSetup: {
      status: async () => ({ ok: true, value: { registered: true, registrationState: 'ready', busy: false } }),
      terminalLoad: async () => ({ ok: true, value: null }),
      recoveryCandidates: async () => ({ ok: true, value: { operations: [row], truncated: false } }),
      inspectLocalRecovery: async () => ({ ok: true, value: {
        transactionId: 'txn', localRegistration: 'matches', amountCents: 1025, currency: 'SRD',
        localOutcome: 'unverified_terminal_pending', localReportAttempt: 'attempted',
        localReportConfirmation: 'confirmed', localFollowUp: followUp,
      } }),
    } },
    setInterval() {},
  });
  await new Promise(resolve => setImmediate(resolve));
  elements['recovery-candidates'].click();
  await new Promise(resolve => setImmediate(resolve));
  const [, compare, result, report, message] = elements['recovery-list'].children[0].children;
  compare.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(result.textContent, /latere terminalstatus meldde succes.*niet geverifieerd/);
  assert.match(message.textContent, /geen betaalbewijs/);
  assert.equal(report.hidden, true);
  followUp = { outcome: 'unverified_terminal_success', attempt: 'not_attempted', confirmation: 'confirmed' };
  compare.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(result.textContent, /Vergelijking niet bevestigd/);
});

test('offers one explicit stored follow-up report and handles cancellation and uncertainty', async () => {
  const elements = makeElements();
  let followUp = { outcome: 'review', attempt: 'attempted', confirmation: 'unconfirmed' };
  let response = { ok: true, value: { status: 'cancelled' } };
  let calls = 0;
  const row = { company_id: 'company', connector_id: 'connector', obligation_kind: 'invoice',
    obligation_id: 'invoice-1', transaction_id: 'txn', state: 'dispatched' };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-live-setup-ui.js'), 'utf8'), {
    document: { getElementById: id => elements[id], createElement: makeNode },
    window: { posLiveSetup: {
      status: async () => ({ ok: true, value: { registered: true, registrationState: 'ready', busy: false } }),
      terminalLoad: async () => ({ ok: true, value: null }),
      recoveryCandidates: async () => ({ ok: true, value: { operations: [row], truncated: false } }),
      inspectLocalRecovery: async () => ({ ok: true, value: {
        transactionId: 'txn', localRegistration: 'matches', amountCents: 1025, currency: 'SRD',
        localOutcome: 'unverified_terminal_pending', localReportAttempt: 'attempted',
        localReportConfirmation: 'confirmed', localFollowUp: followUp,
      } }),
      reportLocalFollowUp: async (value, selected) => {
        calls++;
        assert.equal(value.transaction_id, 'txn');
        assert.equal(selected, 'review');
        return response;
      },
    } },
    setInterval() {},
  });
  await new Promise(resolve => setImmediate(resolve));
  elements['recovery-candidates'].click();
  await new Promise(resolve => setImmediate(resolve));
  const [, compare, , , , report, message] = elements['recovery-list'].children[0].children;
  compare.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(report.hidden, true);
  followUp = { outcome: 'review', attempt: 'not_attempted', confirmation: 'unconfirmed' };
  compare.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(report.hidden, false);
  assert.equal(calls, 0);
  report.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(message.textContent, /geannuleerd/);
  assert.equal(report.disabled, false);
  response = { ok: false, error: 'Doorgifte onzeker' };
  report.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(message.textContent, /niet bevestigd.*probeer niet opnieuw/);
  compare.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(report.hidden, true);
  assert.equal(calls, 2);
});

test('labels a reported follow-up as unverified, not proof of payment', async () => {
  const elements = makeElements();
  const row = { company_id: 'company', connector_id: 'connector', obligation_kind: 'invoice',
    obligation_id: 'invoice-1', transaction_id: 'txn', state: 'dispatched' };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-live-setup-ui.js'), 'utf8'), {
    document: { getElementById: id => elements[id], createElement: makeNode },
    window: { posLiveSetup: {
      status: async () => ({ ok: true, value: { registered: true, registrationState: 'ready', busy: false } }),
      terminalLoad: async () => ({ ok: true, value: null }),
      recoveryCandidates: async () => ({ ok: true, value: { operations: [row], truncated: false } }),
      inspectLocalRecovery: async () => ({ ok: true, value: {
        transactionId: 'txn', localRegistration: 'matches', amountCents: 1025, currency: 'SRD',
        localOutcome: 'unverified_terminal_pending', localReportAttempt: 'attempted',
        localReportConfirmation: 'confirmed',
        localFollowUp: { outcome: 'unverified_terminal_success', attempt: 'not_attempted', confirmation: 'unconfirmed' },
      } }),
      reportLocalFollowUp: async () => ({ ok: true, value: { transactionId: 'txn', report: 'unverified_terminal_success' } }),
    } },
    setInterval() {},
  });
  await new Promise(resolve => setImmediate(resolve));
  elements['recovery-candidates'].click();
  await new Promise(resolve => setImmediate(resolve));
  const [, compare, , , , report, message] = elements['recovery-list'].children[0].children;
  compare.click();
  await new Promise(resolve => setImmediate(resolve));
  report.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(message.textContent, /Ongeverifieerde vervolgmelding doorgegeven.*geen betaalbewijs/);
  assert.equal(report.disabled, true);
});

test('requires a matching pending registration before offering an explicitly confirmed terminal status check', async () => {
  const elements = makeElements();
  let confirmation = 'unconfirmed';
  let followUp;
  let response = { ok: true, value: { status: 'cancelled' } };
  let checks = 0;
  const row = { company_id: 'company', connector_id: 'connector', obligation_kind: 'invoice',
    obligation_id: 'invoice-1', transaction_id: 'txn', state: 'dispatched' };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-live-setup-ui.js'), 'utf8'), {
    document: { getElementById: id => elements[id], createElement: makeNode },
    window: { posLiveSetup: {
      status: async () => ({ ok: true, value: { registered: true, registrationState: 'ready', busy: false } }),
      terminalLoad: async () => ({ ok: true, value: null }),
      recoveryCandidates: async () => ({ ok: true, value: { operations: [row], truncated: false } }),
      inspectLocalRecovery: async () => ({ ok: true, value: {
        transactionId: 'txn', localRegistration: 'matches', amountCents: 1025, currency: 'SRD',
        localOutcome: 'unverified_terminal_pending', localReportAttempt: 'attempted',
        localReportConfirmation: confirmation, localFollowUp: followUp,
      } }),
      checkPendingStatus: async value => { assert.equal(value.transaction_id, 'txn'); checks++; return response; },
    } },
    setInterval() {},
  });
  await new Promise(resolve => setImmediate(resolve));
  elements['recovery-candidates'].click();
  await new Promise(resolve => setImmediate(resolve));
  const [, compare, , , , followUpReport, , check, message] = elements['recovery-list'].children[0].children;
  compare.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(check.hidden, true);
  confirmation = 'confirmed';
  compare.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(check.hidden, false);
  assert.equal(checks, 0);
  check.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(message.textContent, /geannuleerd.*geen verzoek/);
  response = { ok: true, value: { transactionId: 'txn', report: 'unverified_terminal_pending' } };
  check.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(message.textContent, /lopende transactie.*niet geverifieerd.*geen betaalbewijs/);
  response = { ok: true, value: { transactionId: 'txn', report: 'unverified_terminal_success' } };
  check.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(check.hidden, true);
  assert.match(message.textContent, /lokaal opgeslagen.*niet geverifieerd.*geen betaalbewijs/);
  followUp = { outcome: 'unverified_terminal_success', attempt: 'not_attempted', confirmation: 'unconfirmed' };
  compare.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(check.hidden, true);
  assert.equal(followUpReport.hidden, false);
  assert.equal(checks, 3);
});

test('labels a reported local result as unverified, not proof of payment', async () => {
  const elements = makeElements();
  const row = { company_id: 'company', connector_id: 'connector', obligation_kind: 'invoice',
    obligation_id: 'invoice-1', transaction_id: 'txn', state: 'dispatched' };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-live-setup-ui.js'), 'utf8'), {
    document: { getElementById: id => elements[id], createElement: makeNode },
    window: { posLiveSetup: {
      status: async () => ({ ok: true, value: { registered: true, registrationState: 'ready', busy: false } }),
      terminalLoad: async () => ({ ok: true, value: null }),
      recoveryCandidates: async () => ({ ok: true, value: { operations: [row], truncated: false } }),
      inspectLocalRecovery: async () => ({ ok: true, value: {
        transactionId: 'txn', localRegistration: 'matches', amountCents: 1025, currency: 'SRD',
        localOutcome: 'review', localReportAttempt: 'not_attempted',
      } }),
      reportLocalRecovery: async () => ({ ok: true, value: { transactionId: 'txn', report: 'review' } }),
    } },
    setInterval() {},
  });
  await new Promise(resolve => setImmediate(resolve));
  elements['recovery-candidates'].click();
  await new Promise(resolve => setImmediate(resolve));
  const [, compare, , report, message] = elements['recovery-list'].children[0].children;
  compare.click();
  await new Promise(resolve => setImmediate(resolve));
  report.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(message.textContent, /Ongeverifieerde melding doorgegeven.*geen betaalbewijs/);
  assert.equal(report.disabled, true);
});

test('ignores a delayed status response after a newer status failure', async () => {
  const elements = makeElements();
  let resolveInitial;
  let statusCalls = 0;
  let recoveryCalls = 0;
  const initial = new Promise(resolve => { resolveInitial = resolve; });
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-live-setup-ui.js'), 'utf8'), {
    document: { getElementById: id => elements[id] },
    window: { posLiveSetup: {
      status: () => ++statusCalls === 1 ? initial : Promise.resolve({ ok: false }),
      recoveryCandidates: async () => { recoveryCalls++; return { ok: true }; },
    } },
    setInterval() {},
  });
  elements['recovery-candidates'].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(recoveryCalls, 0);
  assert.equal(elements['recovery-candidates'].disabled, true);
  resolveInitial({ ok: true, value: { registered: true, registrationState: 'ready', busy: false } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements.status.textContent, 'Status niet beschikbaar');
  assert.equal(elements['recovery-candidates'].disabled, true);
});

test('does not poll during recovery and clears its result if registration is lost', async () => {
  const elements = makeElements();
  let refresh;
  let statusCalls = 0;
  let registered = true;
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-live-setup-ui.js'), 'utf8'), {
    document: { getElementById: id => elements[id], createElement: makeNode },
    window: { posLiveSetup: {
      status: async () => { statusCalls++; return { ok: true, value: { registered, registrationState: registered ? 'ready' : 'absent', busy: false } }; },
      recoveryCandidates: () => pending,
    } },
    setInterval(callback) { refresh = callback; },
  });
  await new Promise(resolve => setImmediate(resolve));
  elements['recovery-candidates'].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(statusCalls, 2);
  await refresh();
  assert.equal(statusCalls, 2);
  registered = false;
  finish({ ok: true, value: { operations: [], truncated: false } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements['recovery-results'].hidden, true);
  assert.equal(elements['recovery-candidates'].disabled, true);
});

test('withholds a recovery result until the final local status is confirmed', async () => {
  const elements = makeElements();
  let resolveStatus;
  let statusCalls = 0;
  const lastStatus = new Promise(resolve => { resolveStatus = resolve; });
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pos-live-setup-ui.js'), 'utf8'), {
    document: { getElementById: id => elements[id], createElement: makeNode },
    window: { posLiveSetup: {
      status: () => ++statusCalls === 3 ? lastStatus
        : Promise.resolve({ ok: true, value: { registered: true, registrationState: 'ready', busy: false } }),
      recoveryCandidates: async () => ({ ok: true, value: { operations: [], truncated: false } }),
    } },
    setInterval() {},
  });
  await new Promise(resolve => setImmediate(resolve));
  elements['recovery-candidates'].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements['recovery-results'].hidden, true);
  resolveStatus({ ok: false });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements['recovery-results'].hidden, true);
  assert.equal(elements['recovery-candidates'].disabled, true);
});
