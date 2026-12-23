import asyncio
import os
import re
import secrets
import socket
import uuid
from pathlib import Path

import pytest
import uvicorn
from httpx import ASGITransport, AsyncClient
from motor.motor_asyncio import AsyncIOMotorClient


NODE_RUNNER = r"""
const crypto = require('node:crypto');
const { createConnectorRegistration } = require(process.env.POS_TEST_REGISTRATION_MODULE);
const { createSimulationService } = require(process.env.POS_TEST_SERVICE_MODULE);
const { createSimulationController } = require(process.env.POS_TEST_CONTROLLER_MODULE);
const key = Buffer.from(process.env.POS_TEST_KEY, 'hex');
const secure = {
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptString(value) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]);
  },
  decryptString(value) {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
    decipher.setAuthTag(value.subarray(12, 28));
    return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8');
  },
};
const registration = createConnectorRegistration({
  appOrigin: process.env.POS_TEST_ORIGIN, allowLocalHttp: true,
  credentialFile: process.env.POS_TEST_CREDENTIAL_FILE, safeStorage: secure,
});
(async () => {
  let service;
  const workerRegistration = {
    ...registration,
    async reportSimulationJob(id, status) {
      const result = await registration.reportSimulationJob(id, status);
      if (process.env.POS_TEST_ACTION === 'work') service.stop();
      return result;
    },
  };
  const controller = createSimulationController({
    registration: workerRegistration,
    credentialExists: async () => {
      try { await require('node:fs/promises').access(process.env.POS_TEST_CREDENTIAL_FILE); return true; }
      catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    },
    serviceFactory: registered => {
      service = createSimulationService(registered, {
        intervalMs: 1, simulateTimeout: process.env.POS_TEST_ACTION === 'review',
      });
      return service;
    },
  });
  if (process.env.POS_TEST_ACTION === 'enroll') {
    await controller.enroll(process.env.POS_TEST_ID, process.env.POS_TEST_ENROLLMENT);
    await registration.heartbeat();
  } else if (process.env.POS_TEST_ACTION === 'release') {
    await controller.release(process.env.POS_TEST_ID, process.env.POS_TEST_RELEASE);
  } else {
    await controller.start();
    const expected = process.env.POS_TEST_ACTION === 'review' ? 'review'
      : process.env.POS_TEST_ACTION === 'blocked' ? 'error' : 'stopped';
    let phase;
    for (let i = 0; i < 500; i++) {
      phase = (await controller.status()).phase;
      if (phase === expected) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    if (phase !== expected) throw new Error('simulation controller failed');
    if (expected === 'stopped' && await registration.claimSimulationJob() !== null) throw new Error('duplicate job');
  }
  await controller.close();
})().catch(error => { console.error(error.message); process.exitCode = 1; });
"""

NODE_LIVE_STATUS_RUNNER = r"""
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createLiveConnectorRegistration } = require(process.env.POS_TEST_REGISTRATION_MODULE);
const { createTerminalJournal, createLocalJournalChecker } = require(process.env.POS_TEST_JOURNAL_MODULE);
const { createTerminalClient } = require(process.env.POS_TEST_TERMINAL_MODULE);
const { createTerminalInspector, createTerminalWorker } = require(process.env.POS_TEST_WORKER_MODULE);
const {
  createLiveRecoveryInspector, createLiveRecoveryReporter, createLiveFollowUpReporter, createLivePendingStatusChecker,
} = require(process.env.POS_TEST_RECOVERY_MODULE);
const { createLivePresence } = require(process.env.POS_TEST_PRESENCE_MODULE);
const { createConfiguredPaymentExecutor } = require(process.env.POS_TEST_PAYMENT_MODULE);
const { createLivePaymentProcessor } = require(process.env.POS_TEST_PROCESSOR_MODULE);
const key = Buffer.from(process.env.POS_TEST_KEY, 'hex');
const safeStorage = {
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptString(value) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]);
  },
  decryptString(value) {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
    decipher.setAuthTag(value.subarray(12, 28));
    return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8');
  },
};
const registration = createLiveConnectorRegistration({
  appOrigin: process.env.POS_TEST_ORIGIN,
  credentialFile: process.env.POS_TEST_CREDENTIAL_FILE, safeStorage,
});
const payment = {
  transactionId: process.env.POS_TEST_TRANSACTION, amountCents: Number(process.env.POS_TEST_AMOUNT_CENTS || 1025), currency: 'SRD',
  companyId: 'company', connectorId: process.env.POS_TEST_ID, obligationKind: 'invoice',
  obligationId: process.env.POS_TEST_OBLIGATION || 'invoice-1',
  terminalEndpoint: 'http://192.168.10.20:8080',
};
(async () => {
  if (process.env.POS_TEST_ACTION === 'enroll') {
    await registration.enroll(process.env.POS_TEST_ID, process.env.POS_TEST_ENROLLMENT);
    return;
  }
  if (process.env.POS_TEST_ACTION === 'presence') {
    const presence = createLivePresence({ registration });
    assert.deepEqual(await presence.start(), { phase: 'connected' });
    await presence.stop();
    assert.deepEqual(presence.status(), { phase: 'stopped' });
    return;
  }
  if (process.env.POS_TEST_ACTION === 'candidates-unavailable') {
    await assert.rejects(registration.listRecoveryCandidates(), /niet bevestigd/);
    return;
  }
  if (process.env.POS_TEST_ACTION === 'kiosk-history-lost-blocked') {
    let executed = 0;
    const queued = await registration.nextAuthorization();
    assert.deepEqual(queued, { blocked: true, operation: null });
    const processor = createLivePaymentProcessor({
      registration,
      presence: { status: () => ({ phase: 'connected' }), matchesIdentity: id => id === payment.connectorId },
      singleTrialGuard: require(process.env.POS_TEST_TRIAL_MODULE).createSingleTrialGuard({
        directory: process.env.POS_TEST_TRIAL_DIRECTORY,
      }),
      executePayment: async () => { executed++; },
    });
    await assert.rejects(processor.start(), /handmatige controle/);
    assert.equal(executed, 0);
    await processor.stop();
    return;
  }
  if (process.env.POS_TEST_ACTION === 'kiosk-restart-blocked') {
    let executed = 0;
    let tick;
    const presence = {
      status: () => ({ phase: 'connected' }),
      matchesIdentity: id => id === payment.connectorId,
    };
    const processor = createLivePaymentProcessor({
      registration, presence,
      ...(process.env.POS_TEST_SINGLE_TRIAL === '1' ? {
        singleTrialGuard: require(process.env.POS_TEST_TRIAL_MODULE).createSingleTrialGuard({
          directory: process.env.POS_TEST_TRIAL_DIRECTORY,
        }),
      } : {}),
      executePayment: async () => { executed++; },
      setTimer: callback => { tick = callback; return 1; }, clearTimer: () => {},
    });
    if (process.env.POS_TEST_SINGLE_TRIAL === '1') {
      await assert.rejects(processor.start(), /handmatige controle/);
    } else {
      await processor.start();
      tick();
      for (let i = 0; i < 500 && processor.status().phase === 'waiting'; i++) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(processor.status().phase, 'review');
    }
    assert.equal(executed, 0);
    await processor.stop();
    assert.deepEqual(await registration.nextAuthorization(), { blocked: true, operation: null });
    return;
  }
  if (['kiosk-success', 'kiosk-timeout', 'kiosk-partial'].includes(process.env.POS_TEST_ACTION)) {
    let calls = 0;
    let tick;
    let finish;
    const finished = new Promise(resolve => { finish = resolve; });
    const presence = {
      status: () => ({ phase: 'connected' }),
      matchesIdentity: id => id === payment.connectorId,
    };
    const executor = createConfiguredPaymentExecutor({
      terminalSettings: { load: async () => ({ address: '192.168.10.20', port: '8080' }) },
      terminalPairing: { readUnverifiedCredentials: async () => ({
        authRequired: true, clientId: 'test-client', secret: 'test-secret',
      }) },
      safeStorage, journalDirectory: process.env.POS_TEST_JOURNAL, presence, registration,
      isClosing: () => false,
      createTransport: () => Object.freeze({
        endpoint: payment.terminalEndpoint,
        request: async request => {
          calls++;
          assert.equal(request.method, 'POST');
          const body = JSON.parse(request.body);
          assert.equal(body.transaction_id, payment.transactionId);
          assert.equal(body.amount, payment.amountCents / 100);
          assert.equal(body.currency, payment.currency);
          if (process.env.POS_TEST_ACTION === 'kiosk-timeout') throw new Error('simulated timeout');
          return { statusCode: 200, body: {
            transaction_id: payment.transactionId, status: 'SUCCESS', rsp_code: '0', amount: payment.amountCents,
          } };
        },
      }),
    });
    const processor = createLivePaymentProcessor({
      registration, presence,
      ...(process.env.POS_TEST_SINGLE_TRIAL === '1' ? {
        singleTrialGuard: require(process.env.POS_TEST_TRIAL_MODULE).createSingleTrialGuard({
          directory: process.env.POS_TEST_TRIAL_DIRECTORY,
        }),
      } : {}),
      executePayment: async operation => {
        try {
          const result = await executor(operation);
          assert.equal(result.report, 'unverified_terminal_success');
        } finally { finish(); }
      },
      setTimer: callback => { tick = callback; return 1; }, clearTimer: () => {},
    });
    await processor.start();
    tick();
    await finished;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
    assert.equal(processor.status().phase, process.env.POS_TEST_ACTION === 'kiosk-timeout' ? 'error' : 'review');
    await processor.stop();
    assert.deepEqual(await registration.nextAuthorization(), { blocked: true, operation: null });
    return;
  }
  const directory = ['missing-journal', 'missing-local'].includes(process.env.POS_TEST_ACTION)
    ? process.env.POS_TEST_MISSING_JOURNAL : process.env.POS_TEST_JOURNAL;
  const journal = createTerminalJournal({ directory, safeStorage });
  if (process.env.POS_TEST_ACTION === 'prepare-pending') {
    const identity = {
      company_id: payment.companyId, connector_id: payment.connectorId, obligation_kind: payment.obligationKind,
      obligation_id: payment.obligationId, transaction_id: payment.transactionId,
    };
    await journal.claim(payment);
    await journal.recordOutcome(payment, 'unverified_terminal_pending');
    await journal.claimReportAttempt(payment, 'unverified_terminal_pending');
    const ack = await registration.reportPayment({ ...identity, report: 'unverified_terminal_pending' });
    assert.equal(ack.state, 'dispatched');
    await journal.recordReportConfirmation(payment, 'unverified_terminal_pending');
    return;
  }
  if (process.env.POS_TEST_ACTION === 'check-pending-ui') {
    let calls = 0;
    const checker = createLivePendingStatusChecker({
      registration, journalDirectory: directory, safeStorage,
      terminalSettings: { load: async () => ({ address: '192.168.10.20', port: '8080' }) },
      terminalPairing: { readUnverifiedCredentials: async endpoint => {
        assert.equal(endpoint, payment.terminalEndpoint);
        return { clientId: 'test-client', secret: 'test-secret' };
      } },
      createTransport: () => ({ endpoint: payment.terminalEndpoint, request: async request => {
        calls++;
        assert.equal(request.method, 'GET');
        assert.equal(request.path, `/transaction/${payment.transactionId}/status`);
        return { statusCode: 200, body: {
          transaction_id: payment.transactionId, status: 'SUCCESS',
          result: { transaction_id: payment.transactionId, status: 'SUCCESS', rsp_code: '0', amount: 1025 },
        } };
      } }),
    });
    const identity = {
      company_id: payment.companyId, connector_id: payment.connectorId, obligation_kind: payment.obligationKind,
      obligation_id: payment.obligationId, transaction_id: payment.transactionId,
    };
    assert.deepEqual(await checker.check(identity, { address: '192.168.10.20', port: '8080' }), {
      transactionId: payment.transactionId, report: 'unverified_terminal_success',
    });
    assert.equal(calls, 1);
    assert.deepEqual(await journal.pendingFollowUpState(payment), {
      outcome: 'unverified_terminal_success', attempt: 'not_attempted', confirmation: 'unconfirmed',
    });
    return;
  }
  if (['report-follow-up', 'report-follow-up-restart'].includes(process.env.POS_TEST_ACTION)) {
    const reporter = createLiveFollowUpReporter({
      registration, journalDirectory: directory, safeStorage,
      terminalSettings: { load: async () => ({ address: '192.168.10.20', port: '8080' }) },
    });
    const identity = {
      company_id: payment.companyId, connector_id: payment.connectorId, obligation_kind: payment.obligationKind,
      obligation_id: payment.obligationId, transaction_id: payment.transactionId,
    };
    if (process.env.POS_TEST_ACTION === 'report-follow-up') {
      assert.deepEqual(await reporter.report(identity, 'unverified_terminal_success'), {
        transactionId: payment.transactionId, report: 'unverified_terminal_success',
      });
      assert.deepEqual(await journal.pendingFollowUpState(payment), {
        outcome: 'unverified_terminal_success', attempt: 'attempted', confirmation: 'confirmed',
      });
    } else {
      await assert.rejects(reporter.report(identity, 'unverified_terminal_success'), /controle/);
    }
    return;
  }
  if (['follow-pending', 'follow-pending-restart'].includes(process.env.POS_TEST_ACTION)) {
    let calls = 0;
    const terminal = createTerminalClient({
      clientId: 'test-client', secret: 'test-secret', journal,
      transport: Object.freeze({ endpoint: payment.terminalEndpoint, request: async request => {
        calls++;
        assert.equal(request.method, 'GET');
        assert.equal(request.path, `/transaction/${payment.transactionId}/status`);
        return { statusCode: 200, body: {
          transaction_id: payment.transactionId, status: 'SUCCESS',
          result: { transaction_id: payment.transactionId, status: 'SUCCESS', rsp_code: '0', amount: 1025 },
        } };
      } }),
    });
    const worker = createTerminalWorker({
      companyId: payment.companyId, connectorId: payment.connectorId, terminal,
      gateway: {
        dispatchPayment: async () => { throw new Error('must not dispatch'); },
        inspectPayment: identity => registration.inspectPayment(identity),
        reportPayment: identity => registration.reportPayment(identity),
      },
    });
    const identity = {
      obligation_kind: payment.obligationKind, obligation_id: payment.obligationId, transaction_id: payment.transactionId,
    };
    if (process.env.POS_TEST_ACTION === 'follow-pending') {
      assert.deepEqual(await worker.continuePending(identity), {
        transactionId: payment.transactionId, report: 'unverified_terminal_success',
      });
      assert.equal(calls, 1);
      assert.deepEqual(await journal.pendingFollowUpState(payment), {
        outcome: 'unverified_terminal_success', attempt: 'attempted', confirmation: 'confirmed',
      });
    } else {
      await assert.rejects(worker.continuePending(identity), /vereist controle/);
      assert.equal(calls, 0);
    }
    return;
  }
  if (process.env.POS_TEST_ACTION === 'process-async') {
    const calls = [];
    const terminal = createTerminalClient({
      clientId: 'test-client', secret: 'test-secret', journal, wait: async () => {},
      transport: Object.freeze({ endpoint: payment.terminalEndpoint, request: async request => {
        calls.push(request.method);
        if (request.method === 'POST') return { statusCode: 202, body: {
          transaction_id: payment.transactionId, status: 'PENDING',
        } };
        assert.equal(request.path, `/transaction/${payment.transactionId}/status`);
        return { statusCode: 200, body: {
          transaction_id: payment.transactionId, status: 'SUCCESS',
          result: { transaction_id: payment.transactionId, status: 'SUCCESS', rsp_code: '0', amount: 1025 },
        } };
      } }),
    });
    const worker = createTerminalWorker({
      companyId: payment.companyId, connectorId: payment.connectorId, terminal,
      gateway: {
        dispatchPayment: identity => registration.inspectPayment(identity),
        reportPayment: identity => registration.reportPayment(identity),
      },
    });
    assert.deepEqual(await worker.executeOnce({
      obligation_kind: payment.obligationKind, obligation_id: payment.obligationId,
      transaction_id: payment.transactionId, amount_cents: payment.amountCents, currency: payment.currency,
    }), { transactionId: payment.transactionId, report: 'unverified_terminal_success' });
    assert.deepEqual(calls, ['POST', 'GET']);
    assert.equal(await journal.reportConfirmationState(payment), 'confirmed');
    return;
  }
  if (process.env.POS_TEST_ACTION === 'prepare-journal') {
    await journal.claim(payment);
    return;
  }
  if (process.env.POS_TEST_ACTION === 'prepare-outcome') {
    await journal.recordOutcome(payment, 'unverified_terminal_success');
    return;
  }
  if (['report', 'report-after-restart', 'report-lost', 'report-lost-after-restart'].includes(process.env.POS_TEST_ACTION)) {
    let reports = 0;
    const lostResponse = process.env.POS_TEST_ACTION === 'report-lost';
    const reporter = createLiveRecoveryReporter({
      journalDirectory: directory, safeStorage,
      terminalSettings: { load: async () => ({ address: '192.168.10.20', port: '8080' }) },
      registration: {
        inspectPayment: identity => registration.inspectPayment(identity),
        async reportPayment(identity) {
          reports++;
          const result = await registration.reportPayment(identity);
          if (lostResponse) throw new Error('Simulated lost response');
          return result;
        },
      },
    });
    const identity = {
      company_id: payment.companyId, connector_id: payment.connectorId, obligation_kind: payment.obligationKind,
      obligation_id: payment.obligationId, transaction_id: payment.transactionId,
    };
    if (process.env.POS_TEST_ACTION === 'report') {
      assert.deepEqual(await reporter.report(identity, 'unverified_terminal_success'), {
        transactionId: payment.transactionId, report: 'unverified_terminal_success',
      });
      assert.equal(reports, 1);
    } else if (lostResponse) {
      await assert.rejects(reporter.report(identity, 'unverified_terminal_success'), /niet bevestigd/);
      assert.equal(reports, 1);
    } else {
      assert.equal(await journal.reportAttemptState(payment), 'attempted');
      assert.equal(await journal.reportConfirmationState(payment),
        process.env.POS_TEST_ACTION === 'report-lost-after-restart' ? 'unconfirmed' : 'confirmed');
      await assert.rejects(reporter.report(identity, 'unverified_terminal_success'), /al geprobeerd/);
      assert.equal(reports, 0);
    }
    return;
  }
  let terminalCalls = 0;
  const localOnly = ['inspect-local', 'missing-local'].includes(process.env.POS_TEST_ACTION);
  const terminal = localOnly ? createLocalJournalChecker({
    directory, safeStorage, terminalEndpoint: payment.terminalEndpoint,
  }) : createTerminalClient({
    clientId: 'test-client', secret: 'test-secret', journal,
    transport: Object.freeze({ endpoint: payment.terminalEndpoint, request: async request => {
      terminalCalls++;
      assert.equal(request.method, 'GET');
      assert.equal(request.path, `/transaction/${payment.transactionId}/status`);
      return { statusCode: 200, body: {
        transaction_id: payment.transactionId, status: 'SUCCESS',
        result: { transaction_id: payment.transactionId, status: 'SUCCESS', rsp_code: '0', amount: 1025 },
      } };
    } }),
  });
  const inspector = createTerminalInspector({
    companyId: 'company', connectorId: process.env.POS_TEST_ID, gateway: registration, terminal,
  });
  const request = { obligation_kind: 'invoice', obligation_id: payment.obligationId, transaction_id: payment.transactionId };
  if (process.env.POS_TEST_ACTION === 'inspect') {
    assert.deepEqual(await inspector.inspectExisting(request), {
      transactionId: payment.transactionId, report: 'unverified_terminal_success',
    });
    assert.equal(terminalCalls, 1);
  } else if (process.env.POS_TEST_ACTION === 'inspect-local') {
    const listing = await registration.listRecoveryCandidates();
    assert.deepEqual(listing, { operations: [{
      company_id: 'company', connector_id: process.env.POS_TEST_ID, ...request, state: 'dispatched',
    }], truncated: false });
    assert.deepEqual(await inspector.inspectLocal(listing.operations[0]), {
      transactionId: payment.transactionId, localRegistration: 'matches', localOutcome: 'not_recorded',
      localReportAttempt: 'not_attempted', localReportConfirmation: 'unconfirmed',
    });
    const recovery = createLiveRecoveryInspector({
      registration, journalDirectory: directory, safeStorage,
      terminalSettings: { load: async () => ({ address: '192.168.10.20', port: '8080' }) },
    });
    assert.deepEqual(await recovery.inspect(listing.operations[0]), {
      transactionId: payment.transactionId, localRegistration: 'matches', localOutcome: 'not_recorded',
      localReportAttempt: 'not_attempted', localReportConfirmation: 'unconfirmed',
      amountCents: 1025, currency: 'SRD',
    });
    assert.equal(terminalCalls, 0);
  } else if (process.env.POS_TEST_ACTION === 'missing-local') {
    await assert.rejects(inspector.inspectLocal(request), /Geen lokale betaalopdracht/);
    assert.equal(terminalCalls, 0);
  } else {
    await assert.rejects(inspector.inspectExisting(request));
    assert.equal(terminalCalls, 0);
  }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
"""


def test_node_connector_and_server_exchange_only_simulation_jobs(monkeypatch, tmp_path):
    mongo_url = os.environ.get("TEST_MONGO_URL", "")
    if not mongo_url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", mongo_url):
        pytest.fail("TEST_MONGO_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        os.environ.setdefault("MONGO_URL", mongo_url)
        os.environ.setdefault("DB_NAME", "test_unused_pos_node")
        os.environ.setdefault("JWT_SECRET", "test-only-pos-node-secret")
        import server

        client = AsyncIOMotorClient(mongo_url, directConnection=True, serverSelectionTimeoutMS=3000)
        db_name = f"surirent_pos_node_{uuid.uuid4().hex}"
        db = client[db_name]
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setenv("ENABLE_POS_CONNECTOR", "1")
        monkeypatch.setenv("POS_CONNECTOR_COMPANY_ID", "company")
        user = {"id": "admin", "company_id": "company", "active_company_id": "company", "role": "admin"}
        monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user, lambda: user)
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        listener.bind(("127.0.0.1", 0))
        listener.listen(10)
        port = listener.getsockname()[1]
        runner = uvicorn.Server(uvicorn.Config(server.app, log_level="error", lifespan="off"))
        task = asyncio.create_task(runner.serve(sockets=[listener]))
        desktop = Path(__file__).resolve().parents[2] / "desktop"
        credential_file = tmp_path / "connector.bin"
        env = {
            **os.environ,
            "POS_TEST_REGISTRATION_MODULE": str(desktop / "pos-connector-registration.js"),
            "POS_TEST_SERVICE_MODULE": str(desktop / "pos-simulation-service.js"),
            "POS_TEST_CONTROLLER_MODULE": str(desktop / "pos-simulation-controller.js"),
            "POS_TEST_KEY": secrets.token_hex(32),
            "POS_TEST_ORIGIN": f"http://127.0.0.1:{port}",
            "POS_TEST_CREDENTIAL_FILE": str(credential_file),
        }

        async def run_node(action):
            process = await asyncio.create_subprocess_exec(
                "node", "-e", NODE_RUNNER,
                env={**env, "POS_TEST_ACTION": action},
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            )
            stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=20)
            assert process.returncode == 0, (stdout + stderr).decode(errors="replace")

        try:
            for _ in range(100):
                if runner.started:
                    break
                await asyncio.sleep(0.05)
            assert runner.started
            async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as api:
                created = await api.post("/api/settings/pos-connectors", json={"name": "Proefconnector"})
                assert created.status_code == 200
                connector = created.json()
                env["POS_TEST_ID"] = connector["id"]
                env["POS_TEST_ENROLLMENT"] = connector["enrollment_token"]
                await run_node("enroll")
                assert (await db.pos_connectors.find_one({"_id": connector["id"]}))["last_seen"]
                created_job = await api.post(f"/api/settings/pos-connectors/{connector['id']}/simulation-jobs")
                assert created_job.status_code == 200
                await run_node("work")
                status = await api.get(f"/api/settings/pos-connectors/{connector['id']}/simulation-job")
                assert status.json()["job"]["id"] == created_job.json()["id"]
                assert status.json()["job"]["state"] == "simulated_success"
                reviewed_job = await api.post(f"/api/settings/pos-connectors/{connector['id']}/simulation-jobs")
                assert reviewed_job.status_code == 200
                await run_node("review")
                status = await api.get(f"/api/settings/pos-connectors/{connector['id']}/simulation-job")
                assert status.json()["job"]["id"] == reviewed_job.json()["id"]
                assert status.json()["job"]["state"] == "review"
                await run_node("blocked")
                assert (await api.post(f"/api/settings/pos-connectors/{connector['id']}/simulation-jobs")).status_code == 409
                base = f"/api/settings/pos-connectors/{connector['id']}"
                assert (await api.post(f"{base}/revoke")).status_code == 200
                issued = await api.post(f"{base}/local-release-code")
                assert issued.status_code == 200
                env["POS_TEST_RELEASE"] = issued.json()["release_token"]
                await run_node("release")
                assert not credential_file.exists()
                assert (await api.post(
                    f"/api/pos-connectors/{connector['id']}/release-local",
                    headers={"Authorization": f"Bearer {env['POS_TEST_RELEASE']}"},
                )).status_code == 401
                next_connector = (await api.post("/api/settings/pos-connectors", json={"name": "Nieuwe proef"})).json()
                env["POS_TEST_ID"] = next_connector["id"]
                env["POS_TEST_ENROLLMENT"] = next_connector["enrollment_token"]
                await run_node("enroll")
                assert credential_file.exists()
                assert await db.payments.count_documents({}) == 0
        finally:
            runner.should_exit = True
            await asyncio.wait_for(task, timeout=10)
            listener.close()
            monkeypatch.delitem(server.app.dependency_overrides, server.get_current_user, raising=False)
            await client.drop_database(db_name)
            client.close()
            credential_file.unlink(missing_ok=True)

    asyncio.run(scenario())


def test_node_connector_and_kiosk_over_local_https_require_manual_booking(monkeypatch, tmp_path):
    mongo_url = os.environ.get("TEST_MONGO_REPLICA_URL", "")
    if not mongo_url:
        pytest.skip("TEST_MONGO_REPLICA_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", mongo_url):
        pytest.fail("TEST_MONGO_REPLICA_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        import ipaddress
        from datetime import datetime, timedelta, timezone
        from cryptography import x509
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import rsa
        from cryptography.x509.oid import NameOID

        os.environ.setdefault("MONGO_URL", mongo_url)
        os.environ.setdefault("DB_NAME", "test_unused_pos_status_node")
        os.environ.setdefault("JWT_SECRET", "test-only-pos-status-node-secret")
        import server
        from routes import _deps
        import pos_connector_registry as registry
        import pos_payment_dispatch as dispatch

        private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "127.0.0.1")])
        now = datetime.now(timezone.utc)
        cert = (
            x509.CertificateBuilder().subject_name(subject).issuer_name(subject).public_key(private_key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now - timedelta(minutes=1))
            .not_valid_after(now + timedelta(hours=1))
            .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.IPv4Address("127.0.0.1"))]), critical=False)
            .sign(private_key, hashes.SHA256())
        )
        cert_path, key_path = tmp_path / "test-cert.pem", tmp_path / "test-key.pem"
        cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
        key_path.write_bytes(private_key.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption(),
        ))

        client = AsyncIOMotorClient(mongo_url, directConnection=True, serverSelectionTimeoutMS=3000)
        db_name = f"surirent_pos_status_node_{uuid.uuid4().hex}"
        db = client[db_name]
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(_deps, "db", db)
        monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "1")
        monkeypatch.setenv("POS_LIVE_CONNECTOR_COMPANY_ID", "company")
        monkeypatch.setenv("ENABLE_POS_LIVE_OPERATION_INSPECTION", "1")
        monkeypatch.setenv("ENABLE_POS_LIVE_RECOVERY_CANDIDATES", "0")

        async def billing_access(_company_id):
            return {"access_restricted": False}

        monkeypatch.setattr(server, "_company_billing_access", billing_access)
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        listener.bind(("127.0.0.1", 0))
        listener.listen(10)
        port = listener.getsockname()[1]
        runner = uvicorn.Server(uvicorn.Config(
            server.app, log_level="error", lifespan="off", ssl_certfile=str(cert_path), ssl_keyfile=str(key_path),
        ))
        task = asyncio.create_task(runner.serve(sockets=[listener]))
        desktop = Path(os.environ.get("POS_TEST_DESKTOP_ASAR", Path(__file__).resolve().parents[2] / "desktop"))
        env = {
            **os.environ,
            "POS_TEST_REGISTRATION_MODULE": str(desktop / "pos-connector-registration.js"),
            "POS_TEST_JOURNAL_MODULE": str(desktop / "pos-terminal-journal.js"),
            "POS_TEST_TERMINAL_MODULE": str(desktop / "pos-terminal-client.js"),
            "POS_TEST_WORKER_MODULE": str(desktop / "pos-terminal-worker.js"),
            "POS_TEST_RECOVERY_MODULE": str(desktop / "pos-live-recovery-inspector.js"),
            "POS_TEST_PRESENCE_MODULE": str(desktop / "pos-live-presence.js"),
            "POS_TEST_PAYMENT_MODULE": str(desktop / "pos-live-terminal-payment.js"),
            "POS_TEST_PROCESSOR_MODULE": str(desktop / "pos-live-payment-processor.js"),
            "POS_TEST_KEY": secrets.token_hex(32),
            "POS_TEST_ORIGIN": f"https://127.0.0.1:{port}",
            "POS_TEST_CREDENTIAL_FILE": str(tmp_path / "connector.bin"),
            "POS_TEST_JOURNAL": str(tmp_path / "journal"),
            "POS_TEST_MISSING_JOURNAL": str(tmp_path / "missing-journal"),
            "NODE_EXTRA_CA_CERTS": str(cert_path),
        }
        env.pop("NODE_TLS_REJECT_UNAUTHORIZED", None)
        env.pop("NODE_OPTIONS", None)

        async def run_node(action, *, trust_cert=True):
            child_env = {**env, "POS_TEST_ACTION": action}
            if not trust_cert:
                child_env.pop("NODE_EXTRA_CA_CERTS", None)
            process = await asyncio.create_subprocess_exec(
                os.environ.get("POS_TEST_NODE_EXECUTABLE", "node"), "-e", NODE_LIVE_STATUS_RUNNER, env=child_env,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            )
            try:
                stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=20)
            except asyncio.TimeoutError:
                process.kill()
                await process.communicate()
                raise
            assert process.returncode == 0, (stdout + stderr).decode(errors="replace")

        try:
            for _ in range(100):
                if runner.started:
                    break
                await asyncio.sleep(0.05)
            assert runner.started
            connector = await registry.create(db, company_id="company", name="Test", created_by="admin")
            env.update(POS_TEST_ID=connector["id"], POS_TEST_ENROLLMENT=connector["enrollment_token"])
            await run_node("enroll")
            monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user, lambda: {
                "id": "admin", "active_company_id": "company", "role": "admin",
            })
            probe_path = f"/api/settings/pos-live-connectors/{connector['id']}/connection-probe"
            async with AsyncClient(transport=ASGITransport(app=server.app), base_url="https://test") as api:
                probe_result = await api.post(probe_path, headers={"Origin": "https://test"})
                assert probe_result.status_code == 200
                probe = probe_result.json()
            assert probe["state"] == "pending"
            await run_node("presence")
            assert (await db.pos_live_connectors.find_one({"_id": connector["id"]})).get("last_seen")
            async with AsyncClient(transport=ASGITransport(app=server.app), base_url="https://test") as api:
                assert (await api.get(probe_path)).json() == {**probe, "state": "received"}
                kiosk_path = f"/api/kiosk/pos-live-connectors/{connector['id']}/connection-probe"
                kiosk_token = server.create_token({"sub": "kiosk", "type": "kiosk", "company_id": "company"}, 60)
                other_token = server.create_token({"sub": "kiosk", "type": "kiosk", "company_id": "other"}, 60)
                kiosk_headers = {"Authorization": f"Bearer {kiosk_token}", "Origin": "https://test"}
                assert (await api.post(kiosk_path)).status_code == 401
                assert (await api.get(kiosk_path, headers={"Authorization": "Bearer invalid"})).status_code == 401
                assert (await api.post(kiosk_path, headers={
                    "Authorization": f"Bearer {other_token}", "Origin": "https://test",
                })).status_code == 503
                monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "0")
                assert (await api.post(kiosk_path, headers=kiosk_headers)).status_code == 503
                monkeypatch.setenv("ENABLE_POS_LIVE_CONNECTOR", "1")
                monkeypatch.setenv("POS_LIVE_CONNECTOR_COMPANY_ID", "other")
                assert (await api.post(kiosk_path, headers={
                    "Authorization": f"Bearer {other_token}", "Origin": "https://test",
                })).status_code == 409
                assert (await api.get(kiosk_path, headers={
                    "Authorization": f"Bearer {other_token}",
                })).status_code == 404
                monkeypatch.setenv("POS_LIVE_CONNECTOR_COMPANY_ID", "company")
                revoked = str(uuid.uuid4())
                await db.pos_live_connectors.insert_one({
                    "_id": revoked, "company_id": "company", "mode": "live", "status": "revoked",
                })
                assert (await api.post(
                    f"/api/kiosk/pos-live-connectors/{revoked}/connection-probe", headers=kiosk_headers,
                )).status_code == 409
                assert (await api.post(kiosk_path, headers={
                    **kiosk_headers, "Origin": "https://attacker.example",
                })).status_code == 403
                assert (await api.post(kiosk_path, headers={
                    "Cookie": f"kiosk_token={kiosk_token}",
                })).status_code == 403
                async with AsyncClient(transport=ASGITransport(app=server.app), base_url="http://test") as insecure:
                    assert (await insecure.post(kiosk_path, headers=kiosk_headers)).status_code == 400
                kiosk_probe = await api.post(kiosk_path, headers=kiosk_headers)
                assert kiosk_probe.status_code == 200 and kiosk_probe.headers["cache-control"] == "no-store"
                kiosk_test = kiosk_probe.json()
                assert kiosk_test["state"] == "pending" and kiosk_test["id"] != probe["id"]
                assert (await api.post(kiosk_path, headers=kiosk_headers)).status_code == 409
            await run_node("presence")
            async with AsyncClient(transport=ASGITransport(app=server.app), base_url="https://test") as api:
                kiosk_status = await api.get(kiosk_path, headers={"Authorization": f"Bearer {kiosk_token}"})
                assert kiosk_status.headers["cache-control"] == "no-store"
                assert kiosk_status.json() == {**kiosk_test, "state": "received"}
            assert await db.pos_terminal_operations.count_documents({}) == 0
            assert await db.payments.count_documents({}) == 0
            params = {"company_id": "company", "connector_id": connector["id"], "obligation_kind": "invoice",
                      "obligation_id": "invoice-1", "amount_cents": 1025, "currency": "SRD"}
            operation = await dispatch.reserve(db, **params)
            identity = {field: operation[field] for field in (
                "company_id", "connector_id", "obligation_kind", "obligation_id", "transaction_id",
            )}
            env["POS_TEST_TRANSACTION"] = identity["transaction_id"]
            await dispatch.dispatch(db, **identity)
            before = await db.pos_terminal_operations.find_one({"transaction_id": identity["transaction_id"]})
            await run_node("prepare-journal")
            await run_node("candidates-unavailable")
            monkeypatch.setenv("ENABLE_POS_LIVE_RECOVERY_CANDIDATES", "1")
            await run_node("inspect-local")
            await run_node("missing-local")
            await run_node("inspect")
            await run_node("missing-journal")
            await run_node("untrusted", trust_cert=False)
            monkeypatch.setenv("ENABLE_POS_LIVE_OPERATION_INSPECTION", "0")
            await run_node("disabled")
            monkeypatch.setenv("ENABLE_POS_LIVE_OPERATION_INSPECTION", "1")
            assert await db.pos_terminal_operations.find_one({"_id": before["_id"]}) == before
            monkeypatch.setenv("ENABLE_POS_LIVE_UNVERIFIED_REPORT", "1")
            await run_node("prepare-outcome")
            await run_node("report")
            reported = await db.pos_terminal_operations.find_one({"_id": before["_id"]})
            assert reported["state"] == "review"
            assert reported["terminal_report"] == "unverified_terminal_success"
            await run_node("report-after-restart")
            assert await db.pos_terminal_operations.find_one({"_id": before["_id"]}) == reported
            second = await dispatch.reserve(db, **{**params, "obligation_id": "invoice-2"})
            second_identity = {field: second[field] for field in (
                "company_id", "connector_id", "obligation_kind", "obligation_id", "transaction_id",
            )}
            await dispatch.dispatch(db, **second_identity)
            env.update(POS_TEST_OBLIGATION="invoice-2", POS_TEST_TRANSACTION=second_identity["transaction_id"])
            await run_node("prepare-journal")
            await run_node("prepare-outcome")
            await run_node("report-lost")
            lost_response = await db.pos_terminal_operations.find_one({"transaction_id": second_identity["transaction_id"]})
            assert lost_response["state"] == "review"
            assert lost_response["terminal_report"] == "unverified_terminal_success"
            await run_node("report-lost-after-restart")
            assert await db.pos_terminal_operations.find_one({"_id": lost_response["_id"]}) == lost_response
            third = await dispatch.reserve(db, **{**params, "obligation_id": "invoice-3"})
            third_identity = {field: third[field] for field in (
                "company_id", "connector_id", "obligation_kind", "obligation_id", "transaction_id",
            )}
            await dispatch.dispatch(db, **third_identity)
            env.update(POS_TEST_OBLIGATION="invoice-3", POS_TEST_TRANSACTION=third_identity["transaction_id"])
            await run_node("process-async")
            async_result = await db.pos_terminal_operations.find_one({"transaction_id": third_identity["transaction_id"]})
            assert async_result["state"] == "review"
            assert async_result["terminal_report"] == "unverified_terminal_success"
            assert await db.payments.count_documents({}) == 0
            fourth = await dispatch.reserve(db, **{**params, "obligation_id": "invoice-4"})
            fourth_identity = {field: fourth[field] for field in (
                "company_id", "connector_id", "obligation_kind", "obligation_id", "transaction_id",
            )}
            await dispatch.dispatch(db, **fourth_identity)
            env.update(POS_TEST_OBLIGATION="invoice-4", POS_TEST_TRANSACTION=fourth_identity["transaction_id"])
            await run_node("prepare-pending")
            await run_node("follow-pending")
            followed = await db.pos_terminal_operations.find_one({"transaction_id": fourth_identity["transaction_id"]})
            assert followed["state"] == "review"
            assert followed["terminal_report"] == "unverified_terminal_success"
            await run_node("follow-pending-restart")
            assert await db.pos_terminal_operations.find_one({"_id": followed["_id"]}) == followed
            assert await db.payments.count_documents({}) == 0
            fifth = await dispatch.reserve(db, **{**params, "obligation_id": "invoice-5"})
            fifth_identity = {field: fifth[field] for field in (
                "company_id", "connector_id", "obligation_kind", "obligation_id", "transaction_id",
            )}
            await dispatch.dispatch(db, **fifth_identity)
            env.update(POS_TEST_OBLIGATION="invoice-5", POS_TEST_TRANSACTION=fifth_identity["transaction_id"])
            await run_node("prepare-pending")
            await run_node("check-pending-ui")
            pending = await db.pos_terminal_operations.find_one({"transaction_id": fifth_identity["transaction_id"]})
            assert pending["state"] == "dispatched"
            assert pending["terminal_report"] == "unverified_terminal_pending"
            await run_node("report-follow-up")
            follow_up = await db.pos_terminal_operations.find_one({"transaction_id": fifth_identity["transaction_id"]})
            assert follow_up["state"] == "review"
            assert follow_up["terminal_report"] == "unverified_terminal_success"
            await run_node("report-follow-up-restart")
            assert await db.pos_terminal_operations.find_one({"_id": follow_up["_id"]}) == follow_up
            assert await db.payments.count_documents({}) == 0
            env.update(POS_TEST_OBLIGATION="invoice-1", POS_TEST_TRANSACTION=identity["transaction_id"])
            await registry.revoke(db, company_id="company", connector_id=connector["id"], revoked_by="admin")
            await run_node("revoked")
            await run_node("candidates-unavailable")
            assert await db.pos_terminal_operations.find_one({"_id": before["_id"]}) == reported
            assert await db.payments.count_documents({}) == 0

            for flag in ("ENABLE_POS_LIVE_KIOSK_AUTHORIZATION", "ENABLE_POS_LIVE_OPERATION_QUEUE",
                         "ENABLE_POS_LIVE_OPERATION_DISPATCH", "ENABLE_POS_LIVE_UNVERIFIED_REPORT"):
                monkeypatch.setenv(flag, "1")
            single_trial = os.environ.get("POS_TEST_SINGLE_TRIAL") == "1"
            for outcome in (("timeout", "partial") if single_trial else ("success", "timeout", "partial")):
                payment_cents = 100 if outcome == "partial" or single_trial else 1025
                tenant_id, invoice_id = f"kiosk-{outcome}", f"invoice-{outcome}"
                await db.tenants.insert_one({"id": tenant_id, "company_id": "company"})
                await db.invoices.insert_one({
                    "id": invoice_id, "company_id": "company", "tenant_id": tenant_id,
                    "amount_due": 10.25, "paid_amount": 0, "currency": "SRD", "status": "open",
                })
                new_connector = await registry.create(db, company_id="company", name="Proef", created_by="admin")
                env.update(
                    POS_TEST_ID=new_connector["id"], POS_TEST_ENROLLMENT=new_connector["enrollment_token"],
                    POS_TEST_CREDENTIAL_FILE=str(tmp_path / f"connector-{outcome}.bin"),
                    POS_TEST_JOURNAL=str(tmp_path / f"journal-{outcome}"),
                    POS_TEST_OBLIGATION=invoice_id,
                    POS_TEST_AMOUNT_CENTS=str(payment_cents),
                )
                if single_trial:
                    trial_directory = tmp_path / f"trial-{outcome}"
                    trial_directory.mkdir()
                    env.update(
                        POS_TEST_TRIAL_MODULE=str(desktop / "pos-single-trial.js"),
                        POS_TEST_TRIAL_DIRECTORY=str(trial_directory),
                    )
                await run_node("enroll")
                kiosk_path = f"/api/kiosk/pos-live-connectors/{new_connector['id']}"
                body = {"tenant_id": tenant_id, "invoice_id": invoice_id}
                monkeypatch.setenv("POS_LIVE_SINGLE_TRIAL_COMPANY_ID", "company")
                monkeypatch.setenv("POS_LIVE_SINGLE_TRIAL_CONNECTOR_ID", new_connector["id"])
                monkeypatch.setenv("POS_LIVE_SINGLE_TRIAL_INVOICE_ID", invoice_id)
                monkeypatch.delenv("ENABLE_POS_LIVE_SINGLE_TRIAL", raising=False)
                async with AsyncClient(transport=ASGITransport(app=server.app), base_url="https://test") as api:
                    snapshot = await api.post(f"{kiosk_path}/invoice-snapshot", json=body, headers=kiosk_headers)
                    assert snapshot.status_code == 200 and snapshot.json()["amount_cents"] == 1025
                    assert snapshot.json()["partial_authorization_available"] is False
                    partial = {
                        **body, "confirmation": "authorize_terminal_payment", "authorization_id": str(uuid.uuid4()),
                        "expected_amount_cents": 100, "expected_balance_cents": 1025, "expected_currency": "SRD",
                    }
                    denied = await api.post(f"{kiosk_path}/invoice-authorization", json=partial, headers=kiosk_headers)
                    assert denied.status_code == 403
                    monkeypatch.setenv("ENABLE_POS_LIVE_SINGLE_TRIAL", "1")
                    snapshot = await api.post(f"{kiosk_path}/invoice-snapshot", json=body, headers=kiosk_headers)
                    assert snapshot.json()["partial_authorization_available"] is True
                    assert snapshot.json()["trial_only"] is True
                    for field in ("POS_LIVE_SINGLE_TRIAL_COMPANY_ID", "POS_LIVE_SINGLE_TRIAL_CONNECTOR_ID",
                                  "POS_LIVE_SINGLE_TRIAL_INVOICE_ID"):
                        original = os.environ[field]
                        monkeypatch.setenv(field, "different")
                        unavailable = await api.post(f"{kiosk_path}/invoice-snapshot", json=body, headers=kiosk_headers)
                        assert unavailable.json()["authorization_available"] is False
                        denied = await api.post(f"{kiosk_path}/invoice-authorization", json=partial, headers=kiosk_headers)
                        assert denied.status_code == 403
                        monkeypatch.setenv(field, original)
                    for override in ({"expected_amount_cents": 200}, {"expected_amount_cents": 1025},
                                     {"expected_currency": "USD"},
                                     {"invoice_id": "different"}):
                        denied = await api.post(f"{kiosk_path}/invoice-authorization",
                                                json={**partial, **override}, headers=kiosk_headers)
                        assert denied.status_code == 403
                    dispatch_path = f"/api/pos-live-connectors/{new_connector['id']}/operations/dispatch"
                    denied_dispatch = await api.post(dispatch_path, headers={"Authorization": f"Bearer {'a' * 43}"},
                        json={"obligation_kind": "invoice", "obligation_id": "different",
                              "transaction_id": "other", "expected_amount_cents": 100, "expected_currency": "SRD"})
                    assert denied_dispatch.status_code == 403
                    for forged in ({**partial, "expected_balance_cents": 100},
                                   {key: value for key, value in partial.items() if key != "expected_balance_cents"}):
                        denied = await api.post(f"{kiosk_path}/invoice-authorization", json=forged, headers=kiosk_headers)
                        assert denied.status_code == 409
                    assert await db.pos_terminal_operations.count_documents({"obligation_id": invoice_id}) == 0
                    if outcome == "partial":
                        for amount, balance, expected_status in ((1026, 1025, 403), (100, 1024, 409)):
                            rejected = await api.post(f"{kiosk_path}/invoice-authorization", headers=kiosk_headers, json={
                                **body, "confirmation": "authorize_terminal_payment",
                                "authorization_id": str(uuid.uuid4()), "expected_amount_cents": amount,
                                "expected_balance_cents": balance, "expected_currency": "SRD",
                            })
                            assert rejected.status_code == expected_status
                            assert await db.pos_terminal_operations.count_documents({"obligation_id": invoice_id}) == 0
                            assert await db.payments.count_documents({"tenant_id": tenant_id}) == 0
                    if payment_cents == 1025:
                        monkeypatch.delenv("ENABLE_POS_LIVE_SINGLE_TRIAL")
                    authorized = await api.post(f"{kiosk_path}/invoice-authorization", headers=kiosk_headers, json={
                        **body, "confirmation": "authorize_terminal_payment", "authorization_id": str(uuid.uuid4()),
                        "expected_amount_cents": payment_cents, "expected_balance_cents": 1025, "expected_currency": "SRD",
                    })
                    assert authorized.status_code == 200, authorized.text
                    assert authorized.json()["state"] == "authorized_queued"
                    assert authorized.json()["amount_cents"] == payment_cents
                    env["POS_TEST_TRANSACTION"] = authorized.json()["transaction_id"]
                    status_body = {**body, "transaction_id": env["POS_TEST_TRANSACTION"]}
                    waiting = await api.post(f"{kiosk_path}/invoice-authorization-status",
                                             json=status_body, headers=kiosk_headers)
                    assert waiting.json()["status"] == "waiting"
                    await run_node(f"kiosk-{outcome}")
                    status = await api.post(f"{kiosk_path}/invoice-authorization-status",
                                            json=status_body, headers=kiosk_headers)
                    assert status.status_code == 200 and status.json()["status"] == "review"
                    if outcome in ("partial", "timeout"):
                        await run_node("kiosk-restart-blocked")
                    repeated = await api.post(f"{kiosk_path}/invoice-authorization", headers=kiosk_headers, json={
                        **body, "confirmation": "authorize_terminal_payment", "authorization_id": str(uuid.uuid4()),
                        "expected_amount_cents": payment_cents, "expected_balance_cents": 1025, "expected_currency": "SRD",
                    })
                    assert repeated.status_code == 409
                stored = await db.pos_terminal_operations.find_one({"transaction_id": env["POS_TEST_TRANSACTION"]})
                assert stored["state"] == "review"
                assert stored["terminal_report"] == ("review" if outcome == "timeout" else "unverified_terminal_success")
                assert stored["amount_cents"] == payment_cents
                assert stored["invoice_balance_cents"] == 1025
                assert (await db.invoices.find_one({"id": invoice_id}))["paid_amount"] == 0
                payments = await db.payments.find({"tenant_id": tenant_id}).to_list(None)
                assert len(payments) == (0 if outcome == "timeout" else 1)
                if payments:
                    assert payments[0]["status"] == "pending_approval"
                    assert payments[0]["amount"] == payment_cents / 100
                    assert payments[0]["invoice_ids"] == [invoice_id]
                if outcome == "partial":
                    if single_trial:
                        await db.tenants.insert_one({"id": "other-trial-tenant", "company_id": "company"})
                        await db.invoices.insert_one({
                            "id": "other-trial-invoice", "company_id": "company", "tenant_id": "other-trial-tenant",
                            "amount_due": 10.25, "paid_amount": 0, "currency": "SRD", "status": "open",
                        })
                        other = await dispatch.reserve_coordinated_invoice(
                            db, company_id="company", tenant_id="other-trial-tenant", invoice_id="other-trial-invoice",
                            connector_id=new_connector["id"], expected_amount_cents=100, expected_balance_cents=1025,
                            expected_currency="SRD", authorization_id=str(uuid.uuid4()),
                        )
                        await db.pos_terminal_operations.delete_one({"_id": stored["_id"]})
                        await run_node("kiosk-history-lost-blocked")
                        await db.pos_terminal_operations.insert_one(stored)
                        await db.pos_terminal_operations.delete_one({"transaction_id": other["transaction_id"]})
                    async with AsyncClient(transport=ASGITransport(app=server.app), base_url="https://test") as api:
                        approval_path = f"/api/payments/{payments[0]['id']}/approve"
                        missing_signature = await api.post(approval_path, json={"signature_data_url": ""})
                        assert missing_signature.status_code == 400
                        signature = {"signature_data_url": "data:image/png;base64,dGVzdA=="}
                        for field, altered in (("amount", 2), ("currency", "USD"),
                                               ("pos_terminal_operation_id", "other-transaction")):
                            await db.payments.update_one({"id": payments[0]["id"]}, {"$set": {field: altered}})
                            rejected = await api.post(approval_path, json=signature)
                            assert rejected.status_code == 409, (field, rejected.text)
                            assert (await db.payments.find_one({"id": payments[0]["id"]}))["status"] == "pending_approval"
                            assert (await db.invoices.find_one({"id": invoice_id}))["paid_amount"] == 0
                            await db.payments.update_one(
                                {"id": payments[0]["id"]}, {"$set": {field: payments[0][field]}},
                            )
                        await db.invoices.update_one({"id": invoice_id}, {"$set": {"paid_amount": 0.25}})
                        rejected = await api.post(approval_path, json=signature)
                        assert rejected.status_code == 409, rejected.text
                        assert (await db.payments.find_one({"id": payments[0]["id"]}))["status"] == "pending_approval"
                        await db.invoices.update_one({"id": invoice_id}, {"$set": {"paid_amount": 0}})

                        await db.pos_terminal_operations.delete_one({"_id": stored["_id"]})
                        rejected = await api.post(approval_path, json=signature)
                        assert rejected.status_code == 409, rejected.text
                        assert (await db.payments.find_one({"id": payments[0]["id"]}))["status"] == "pending_approval"
                        assert (await db.invoices.find_one({"id": invoice_id}))["paid_amount"] == 0
                        await db.pos_terminal_operations.insert_one(stored)

                        await db.pos_terminal_operations.insert_one({
                            "_id": "test-other-review", "company_id": "company", "tenant_id": tenant_id,
                            "obligation_id": "other-invoice", "state": "review",
                        })
                        rejected = await api.post(approval_path, json=signature)
                        assert rejected.status_code == 409, rejected.text
                        assert (await db.payments.find_one({"id": payments[0]["id"]}))["status"] == "pending_approval"
                        await db.pos_terminal_operations.delete_one({"_id": "test-other-review"})
                        approved = await api.post(approval_path, json={
                            "signature_data_url": "data:image/png;base64,dGVzdA==",
                        })
                        assert approved.status_code == 200, approved.text
                        assert approved.json()["status"] == "approved"
                        assert (await api.post(approval_path, json={
                            "signature_data_url": "data:image/png;base64,dGVzdA==",
                        })).status_code == 400
                        assert (await api.post(f"{kiosk_path}/invoice-authorization", headers=kiosk_headers, json={
                            **body, "confirmation": "authorize_terminal_payment", "authorization_id": str(uuid.uuid4()),
                            "expected_amount_cents": 100, "expected_balance_cents": 925, "expected_currency": "SRD",
                        })).status_code == 409
                    invoice = await db.invoices.find_one({"id": invoice_id})
                    assert invoice["paid_amount"] == 1
                    assert invoice["amount_due"] - invoice["paid_amount"] == 9.25
                    assert invoice["status"] != "paid"
                    assert (await db.pos_terminal_operations.find_one({"_id": stored["_id"]}))["state"] == "review"
                    await run_node("kiosk-restart-blocked")
            assert await db.payments.count_documents({}) == (1 if single_trial else 2)
        finally:
            runner.should_exit = True
            await asyncio.wait_for(task, timeout=10)
            listener.close()
            monkeypatch.delitem(server.app.dependency_overrides, server.get_current_user, raising=False)
            await client.drop_database(db_name)
            client.close()

    asyncio.run(scenario())
