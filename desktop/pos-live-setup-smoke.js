'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { app, dialog, safeStorage } = require('electron');

const profile = process.env.POS_LIVE_SMOKE_APPDATA;
const packagedApp = process.env.POS_LIVE_SMOKE_APP;
if (!profile || !path.isAbsolute(profile) || !packagedApp || !path.isAbsolute(packagedApp)) {
  throw new Error('Een afzonderlijk testprofiel en een ingepakte testapp zijn verplicht.');
}
if (!fs.statSync(profile).isDirectory() || fs.readdirSync(profile).length !== 0
    || fs.realpathSync(profile) === fs.realpathSync(app.getPath('appData'))) {
  throw new Error('Gebruik een nieuwe, lege en afzonderlijke testmap.');
}
app.setPath('appData', profile);
globalThis.fetch = async () => { throw new Error('Netwerktoegang is niet toegestaan tijdens deze test.'); };
for (const protocol of ['node:http', 'node:https']) {
  require(protocol).request = () => { throw new Error('Netwerktoegang is niet toegestaan tijdens deze test.'); };
}
const timeout = setTimeout(() => { console.error('POS-instelvenster reageert niet.'); app.exit(1); }, 20000);

app.on('browser-window-created', (_event, window) => {
  window.webContents.once('did-finish-load', async () => {
    try {
      assert.equal(safeStorage.isEncryptionAvailable(), true);
      assert.equal(safeStorage.decryptString(safeStorage.encryptString('proef')), 'proef');
      const result = await window.webContents.executeJavaScript(`(async () => {
        const status = await window.posLiveSetup.status();
        const initial = await window.posLiveSetup.terminalLoad();
        const saved = await window.posLiveSetup.terminalSave('192.168.99.42', '1234', 'Testterminal');
        const loaded = await window.posLiveSetup.terminalLoad();
        const invalid = await window.posLiveSetup.enroll('invalid', 'invalid');
        const presence = await window.posLiveSetup.startPresence();
        const invalidRecovery = await window.posLiveSetup.reportLocalRecovery({ transaction_id: 'invalid/value' }, 'review');
        return { title: document.title, notice: document.querySelector('.notice').textContent,
          status, initial, saved, loaded, invalid, presence, invalidRecovery };
      })()`);
      assert.match(result.title, /POS Connector/);
      assert.match(result.notice, /PIN-betalingen zijn nog niet beschikbaar/);
      assert.equal(result.status.ok, true);
      assert.equal(result.status.value.registrationState, 'absent');
      assert.equal(result.status.value.presencePhase, 'stopped');
      assert.deepEqual(result.initial, { ok: true, value: null });
      assert.equal(result.saved.ok, true);
      assert.deepEqual(result.loaded.value, { address: '192.168.99.42', port: '1234', name: 'Testterminal' });
      assert.equal(result.invalid.ok, false);
      assert.equal(result.presence.ok, false);
      assert.equal(result.invalidRecovery.ok, false);
      const originalDialog = dialog.showMessageBox;
      try {
        dialog.showMessageBox = async () => ({ response: 0 });
        const cancelled = await window.webContents.executeJavaScript('window.posLiveSetup.terminalCheck()');
        assert.deepEqual(cancelled, { ok: true, value: { state: 'cancelled' } });
        dialog.showMessageBox = async () => ({ response: 1 });
        const blocked = await window.webContents.executeJavaScript('window.posLiveSetup.terminalCheck()');
        assert.equal(blocked.ok, false);
      } finally {
        dialog.showMessageBox = originalDialog;
      }
      const empty = await window.webContents.executeJavaScript('window.posLiveSetup.terminalPairingStatus()');
      assert.deepEqual(empty, { ok: true, value: { state: 'absent' } });
      const { createTerminalPairingStore } = require(path.join(path.dirname(packagedApp), 'pos-terminal-pairing-store.js'));
      const filePath = path.join(app.getPath('userData'), 'terminal-pairing.bin');
      const store = createTerminalPairingStore({ filePath, safeStorage });
      const endpoint = 'http://192.168.99.42:1234';
      const { attemptId } = await store.begin(endpoint);
      const incomplete = await window.webContents.executeJavaScript('window.posLiveSetup.terminalPairingStatus()');
      assert.deepEqual(incomplete, { ok: true, value: { state: 'incomplete' } });
      await store.complete({ endpoint, attemptId, response: { statusCode: 200,
        body: { client_id: 'smoke-test-client', secret: 'smoke-test-secret', auth_required: true } } });
      const bytes = fs.readFileSync(filePath);
      assert.equal(bytes.includes('smoke-test-secret'), false);
      const present = await window.webContents.executeJavaScript('window.posLiveSetup.terminalPairingStatus()');
      assert.deepEqual(present, { ok: true, value: { state: 'unverified' } });
      await store.close();
      const { createTerminalPairingClient } = require(path.join(path.dirname(packagedApp), 'pos-terminal-pairing-client.js'));
      const { createTerminalPairingHttpTransport } = require(path.join(path.dirname(packagedApp), 'pos-terminal-http.js'));
      const flowStore = createTerminalPairingStore({ filePath: path.join(profile, 'pairing-flow-test.bin'), safeStorage });
      let requests = 0;
      const transport = createTerminalPairingHttpTransport({ address: '192.168.99.42', port: 1234,
        requestImpl: (options, callback) => {
          const req = new EventEmitter();
          req.destroy = error => req.emit('error', error);
          req.end = body => {
            queueMicrotask(async () => {
              try {
                requests++;
                assert.equal(options.path, '/pair');
                assert.equal(JSON.parse(body).pairing_code, 'smoke-test-code');
                assert.deepEqual(await flowStore.inspect(endpoint), { state: 'incomplete' });
                const res = new PassThrough();
                res.statusCode = 200;
                callback(res);
                res.end(JSON.stringify({ client_id: 'smoke-test-client', secret: 'smoke-test-secret', auth_required: true }));
              } catch (error) { req.emit('error', error); }
            });
          };
          return req;
        },
      });
      const pairing = createTerminalPairingClient({ store: flowStore, transport });
      assert.deepEqual(await pairing.pair({
        clientName: 'Testkassa', machineFingerprint: 'test-machine', pairingCode: 'smoke-test-code',
      }), { state: 'local_pairing_saved_unverified' });
      assert.equal(requests, 1);
      assert.deepEqual(await flowStore.inspect(endpoint), { state: 'unverified' });
      await flowStore.close();
      const { createTerminalJournal } = require(path.join(path.dirname(packagedApp), 'pos-terminal-journal.js'));
      const { createTerminalClient } = require(path.join(path.dirname(packagedApp), 'pos-terminal-client.js'));
      const journalDirectory = path.join(profile, 'journal-test');
      const journal = createTerminalJournal({ directory: journalDirectory, safeStorage });
      const payment = { transactionId: 'smoke-test-transaction', amountCents: 500, currency: 'SRD',
        companyId: 'smoke-company', connectorId: 'smoke-connector', obligationKind: 'invoice',
        obligationId: 'smoke-invoice', terminalEndpoint: endpoint };
      const client = createTerminalClient({ journal, clientId: 'smoke-test-client', secret: 'smoke-test-secret',
        transport: Object.freeze({ endpoint, request: async () => ({ statusCode: 200, body: {
          transaction_id: payment.transactionId, status: 'SUCCESS', rsp_code: '0',
          amount: payment.amountCents, masked_pan: 'smoke-not-to-store',
        } }) }),
      });
      assert.deepEqual(await client.startSale(payment), { state: 'unverified_terminal_success' });
      assert.equal(await journal.readOutcome(payment), 'unverified_terminal_success');
      for (const name of fs.readdirSync(journalDirectory)) {
        const data = fs.readFileSync(path.join(journalDirectory, name));
        assert.equal(data.includes('smoke-not-to-store'), false);
        assert.equal(data.includes('unverified_terminal_success'), false);
      }
      const { createLiveConnectorRegistration } = require(path.join(path.dirname(packagedApp), 'pos-connector-registration.js'));
      const connectorId = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
      const probeId = 'c0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
      const identity = { company_id: 'smoke-company', connector_id: connectorId, obligation_kind: 'invoice',
        obligation_id: 'smoke-invoice', transaction_id: 'smoke-test-transaction', report: 'unverified_terminal_success' };
      let cloudCalls = 0;
      const registration = createLiveConnectorRegistration({
        appOrigin: 'https://example.test', credentialFile: path.join(profile, 'connector-test.bin'), safeStorage,
        fetchImpl: async (url, options) => {
          cloudCalls++;
          if (url.endsWith('/enroll')) return { ok: true, json: async () => ({
            mode: 'live', id: connectorId, device_token: 'b'.repeat(43),
          }) };
          if (url.endsWith('/heartbeat')) return { ok: true, json: async () => ({
            mode: 'live', id: connectorId, status: 'connected', probe_id: probeId,
          }) };
          if (url.endsWith('/connection-probe/ack')) {
            assert.deepEqual(JSON.parse(options.body), { probe_id: probeId });
            return { ok: true, json: async () => ({ mode: 'live', id: probeId, status: 'received' }) };
          }
          assert.ok(url.endsWith('/operations/report'));
          assert.equal(JSON.parse(options.body).report, identity.report);
          return { ok: true, json: async () => ({ ...identity, mode: 'live', state: 'review',
            terminal_report: identity.report, amount_cents: 500, currency: 'SRD' }) };
        },
      });
      assert.equal(cloudCalls, 0);
      await registration.enroll(connectorId, 'a'.repeat(43));
      assert.deepEqual(await registration.heartbeat(connectorId), { status: 'connected', id: connectorId });
      const acknowledgement = await registration.reportPayment(identity);
      assert.equal(acknowledgement.state, 'review');
      assert.equal(acknowledgement.terminal_report, 'unverified_terminal_success');
      assert.equal(cloudCalls, 4);
      const { createLiveRecoveryReporter } = require(path.join(path.dirname(packagedApp), 'pos-live-recovery-inspector.js'));
      const recoveryPayment = { ...payment, connectorId, transactionId: 'smoke-recovery-transaction' };
      await journal.claim(recoveryPayment);
      await journal.recordOutcome(recoveryPayment, 'review');
      const recoveryIdentity = { company_id: payment.companyId, connector_id: connectorId, obligation_kind: 'invoice',
        obligation_id: payment.obligationId, transaction_id: recoveryPayment.transactionId };
      let recoveryReports = 0;
      const recovery = createLiveRecoveryReporter({
        journalDirectory, safeStorage,
        terminalSettings: { load: async () => ({ address: '192.168.99.42', port: '1234' }) },
        registration: {
          inspectPayment: async () => ({ ...recoveryIdentity, mode: 'live', state: 'dispatched',
            amount_cents: 500, currency: 'SRD' }),
          reportPayment: async value => {
            recoveryReports++;
            assert.deepEqual(value, { ...recoveryIdentity, report: 'review' });
            return { ...recoveryIdentity, mode: 'live', state: 'review',
              terminal_report: 'review', amount_cents: 500, currency: 'SRD' };
          },
        },
      });
      assert.deepEqual(await recovery.report(recoveryIdentity, 'review'),
        { transactionId: recoveryIdentity.transaction_id, report: 'review' });
      await assert.rejects(recovery.report(recoveryIdentity, 'review'), /al geprobeerd/);
      assert.equal(await journal.reportAttemptState(recoveryPayment), 'attempted');
      assert.equal(await journal.reportConfirmationState(recoveryPayment), 'confirmed');
      const restartedRecovery = createLiveRecoveryReporter({
        journalDirectory, safeStorage,
        terminalSettings: { load: async () => ({ address: '192.168.99.42', port: '1234' }) },
        registration: {
          inspectPayment: async () => ({ ...recoveryIdentity, mode: 'live', state: 'review',
            amount_cents: 500, currency: 'SRD' }),
          reportPayment: async () => { recoveryReports++; },
        },
      });
      await assert.rejects(restartedRecovery.report(recoveryIdentity, 'review'), /al geprobeerd/);
      assert.equal(recoveryReports, 1);
      const { createTerminalWorker } = require(path.join(path.dirname(packagedApp), 'pos-terminal-worker.js'));
      const workerPayment = { ...recoveryPayment, transactionId: 'smoke-worker-transaction' };
      const workerIdentity = { ...recoveryIdentity, transaction_id: workerPayment.transactionId };
      const job = { ...workerIdentity, mode: 'live', state: 'dispatched', amount_cents: 500, currency: 'SRD' };
      const workerClient = createTerminalClient({
        journal, clientId: 'smoke-test-client', secret: 'smoke-test-secret', wait: async () => {},
        transport: Object.freeze({ endpoint, request: async request => ({ statusCode: request.method === 'POST' ? 202 : 200,
          body: { transaction_id: workerPayment.transactionId, status: 'PENDING' } }) }),
      });
      let workerReports = 0;
      const worker = createTerminalWorker({
        companyId: workerIdentity.company_id, connectorId,
        terminal: workerClient,
        gateway: {
          dispatchPayment: async () => job,
          reportPayment: async value => {
            workerReports++;
            assert.equal(await journal.reportAttemptState(workerPayment), 'attempted');
            return { ...job, terminal_report: value.report };
          },
        },
      });
      assert.deepEqual(await worker.executeOnce(workerIdentity),
        { transactionId: workerIdentity.transaction_id, report: 'unverified_terminal_pending' });
      const reopenedJournal = createTerminalJournal({ directory: journalDirectory, safeStorage });
      assert.equal(await reopenedJournal.reportConfirmationState(workerPayment), 'confirmed');
      await assert.rejects(reopenedJournal.claimReportAttempt(workerPayment, 'unverified_terminal_pending'), /al geprobeerd/);
      assert.equal(workerReports, 1);
      const confirmations = fs.readdirSync(journalDirectory).filter(name => name.endsWith('.report-confirmation'));
      assert.equal(confirmations.length, 2);
      for (const name of confirmations) {
        const data = fs.readFileSync(path.join(journalDirectory, name));
        assert.equal(data.includes('smoke-company'), false);
        assert.equal(data.includes('unverified_terminal_pending'), false);
        assert.equal(data.includes('smoke-recovery-transaction'), false);
      }
      console.log('Ingepakte POS-instelapp, veilige opslag en lokale instellingen werken zonder netwerk.');
      clearTimeout(timeout);
      app.quit();
    } catch (error) {
      console.error(error);
      clearTimeout(timeout);
      app.exit(1);
    }
  });
});

require(packagedApp);
