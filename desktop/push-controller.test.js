const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PushController, createIdentityMonitor, notificationContent } = require('./push-controller');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surirent-push-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'config.env');
  fs.writeFileSync(configPath, [
    'FIREBASE_API_KEY=test', 'FIREBASE_PROJECT_ID=test', 'FIREBASE_APP_ID=test',
    'FIREBASE_SENDER_ID=test', 'FIREBASE_VAPID_KEY=test',
  ].join('\n'));
  let user = { id: 'alice', company_id: 'company', role: 'admin' };
  const registrations = new Map();
  const requests = [];
  const notices = [];
  const receivers = [];
  let statusAvailable = true;
  const session = {
    async fetch(url, options) {
      const route = new URL(url).pathname.replace('/api', '');
      requests.push(route);
      let response = {};
      let status = 200;
      const body = options.body ? JSON.parse(options.body) : {};
      if (route === '/auth/me') {
        response = user;
        if (!user) status = 401;
      }
      else if (route === '/push/fcm/windows/status') {
        if (!statusAvailable) status = 404;
        response = { configured: true, registered: registrations.get(body.token) === user?.id };
      } else if (route === '/push/fcm/register') {
        registrations.set(body.token, user.id);
        response = { configured: true };
      } else if (route === '/push/fcm/unregister') {
        if (registrations.get(body.token) === user?.id) registrations.delete(body.token);
      } else if (route === '/push/fcm/windows/test') response = { sent: 1 };
      return { ok: status === 200, status, json: async () => response };
    },
  };
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(`encrypted:${value}`),
    decryptString: (value) => value.toString().slice('encrypted:'.length),
  };
  const receiverFactory = (config) => {
    const receiver = {
      persistentIds: config.persistentIds,
      whenReady: Promise.resolve(),
      onCredentialsChanged(fn) { this.credentialsChanged = fn; },
      onNotification(fn) { this.notification = fn; },
      async connect() {
        this.credentialsChanged({ newCredentials: config.credentials || { fcm: { token: `test-token-${receivers.length}` } } });
      },
      destroy() { this.destroyed = true; },
    };
    receivers.push(receiver);
    return receiver;
  };
  const controller = new PushController({
    session, safeStorage, userData: dir, configPath, receiverFactory,
    showNotification: (content) => notices.push(content),
  });
  return {
    controller, receivers, requests, notices, dir, registrations,
    setUser: (next) => { user = next; },
    setStatusAvailable: (next) => { statusAvailable = next; },
    revoke: () => registrations.clear(),
  };
}

test('activeert en bewaart de registratie; levert alleen aan de ingelogde gebruiker', async (t) => {
  const f = fixture(t);
  assert.deepEqual(await f.controller.enable(), { enabled: true });
  assert.equal(fs.existsSync(path.join(f.dir, 'push-credentials.bin')), true);
  const receiver = f.receivers[0];
  await f.controller.receive({ notification: { title: 'Titel', body: 'Tekst' }, data: { url: '/admin' } }, receiver, f.controller.generation);
  assert.deepEqual(f.notices, [{ title: 'Titel', body: 'Tekst', url: '/admin' }]);
  f.setUser({ id: 'bob', company_id: 'company', role: 'admin' });
  await f.controller.receive({ notification: { title: 'Privé', body: 'Bericht' } }, receiver, f.controller.generation);
  assert.equal(f.notices.length, 1);
  assert.equal(receiver.destroyed, true);
  assert.equal(fs.existsSync(path.join(f.dir, 'push-credentials.bin')), true);
  assert.deepEqual(await f.controller.status(), { enabled: false });
});

test('behoudt toestemming bij uitloggen en hervat na opnieuw aanmelden met hetzelfde account', async (t) => {
  const f = fixture(t);
  await f.controller.enable();
  const token = f.controller.state.credentials.fcm.token;
  for (const loginMethod of ['wachtwoord', 'persoonlijke PIN']) {
    f.controller.suspend();
    f.setUser(null);
    await f.controller.resume();
    assert.equal(f.controller.receiver, null, loginMethod);
    assert.equal(f.registrations.get(token), 'alice', loginMethod);
    assert.equal(fs.existsSync(path.join(f.dir, 'push-credentials.bin')), true, loginMethod);
    f.setUser({ id: 'alice', company_id: 'company', role: 'admin' });
    await f.controller.resume();
    assert.deepEqual(await f.controller.status(), { enabled: true }, loginMethod);
    await f.controller.receive({ title: 'Welkom', body: 'Melding' }, f.controller.receiver, f.controller.generation);
  }
  assert.equal(f.notices.length, 2);
  assert.equal(f.requests.filter((route) => route === '/push/fcm/register').length, 1);
});

test('herstelt na herstart en aanmelding; expliciet uitschakelen blijft uitgeschakeld', async (t) => {
  const f = fixture(t);
  await f.controller.enable();
  f.controller.suspend();
  const restored = new PushController({
    session: f.controller.session, safeStorage: f.controller.safeStorage, userData: f.dir,
    configPath: f.controller.configPath, receiverFactory: f.controller.receiverFactory,
    showNotification: () => {},
  });
  f.setUser(null);
  restored.load();
  await restored.resume();
  assert.ok(restored.state);
  f.setUser({ id: 'alice', company_id: 'company', role: 'admin' });
  await restored.resume();
  assert.deepEqual(await restored.status(), { enabled: true });
  await restored.disable();
  await restored.resume();
  assert.deepEqual(await restored.status(), { enabled: false });
  assert.equal(fs.existsSync(path.join(f.dir, 'push-credentials.bin')), false);
});

test('koppelt een ander account niet automatisch en hergebruikt geen oude token bij nieuwe toestemming', async (t) => {
  const f = fixture(t);
  await f.controller.enable();
  const oldReceiver = f.controller.receiver;
  const oldToken = f.controller.state.credentials.fcm.token;
  f.controller.suspend();
  f.setUser({ id: 'bob', company_id: 'company', role: 'admin' });
  await f.controller.resume();
  assert.deepEqual(await f.controller.status(), { enabled: false });
  await f.controller.receive({ title: 'Privé', body: 'Alice' }, oldReceiver, f.controller.generation);
  assert.equal(f.notices.length, 0);
  assert.equal(f.registrations.get(oldToken), 'alice');
  await f.controller.enable();
  const newToken = f.controller.state.credentials.fcm.token;
  assert.notEqual(newToken, oldToken);
  assert.equal(f.registrations.get(newToken), 'bob');
  assert.deepEqual(await f.controller.status(), { enabled: true });
});

test('hervat pas nadat alle gelijktijdige aanmeldverzoeken zijn afgerond', async () => {
  const calls = [];
  const push = { state: {}, suspend() { calls.push('pause'); }, async resume() { calls.push('resume'); } };
  const monitor = createIdentityMonitor(push);
  const password = { id: 1, method: 'POST', url: 'https://app.surirent.sr/api/auth/login' };
  const pin = { id: 2, method: 'POST', url: 'https://app.surirent.sr/api/auth/personal-pin/login' };
  monitor.before(password);
  monitor.before(pin);
  monitor.finished(password);
  assert.deepEqual(calls, ['pause', 'pause', 'pause']);
  monitor.finished(pin);
  assert.deepEqual(calls, ['pause', 'pause', 'pause', 'pause', 'resume']);
});

test('hervat opnieuw als een accountwisseling een lopend herstel onderbreekt', async (t) => {
  const f = fixture(t);
  await f.controller.enable();
  f.controller.suspend();
  const identity = f.controller.identity.bind(f.controller);
  let release;
  f.controller.identity = () => new Promise((resolve) => { release = resolve; });
  const oldResume = f.controller.resume();
  f.controller.suspend();
  f.controller.identity = identity;
  const newResume = f.controller.resume();
  release({ userId: 'alice', companyId: 'company' });
  await Promise.all([oldResume, newResume]);
  assert.ok(f.controller.receiver);
  assert.deepEqual(await f.controller.status(), { enabled: true });
});

test('een oude statuscontrole kan de bewaarde registratie niet verwijderen na uitloggen', async (t) => {
  const f = fixture(t);
  await f.controller.enable();
  let release;
  f.controller.registrationStatus = () => new Promise((resolve) => { release = resolve; });
  const pending = f.controller.status();
  f.controller.suspend();
  release('unregistered');
  assert.deepEqual(await pending, { enabled: false });
  assert.ok(f.controller.state);
  assert.equal(fs.existsSync(path.join(f.dir, 'push-credentials.bin')), true);
});

test('weigert activering zonder de nieuwe Windows-backend', async (t) => {
  const f = fixture(t);
  f.setStatusAvailable(false);
  await assert.rejects(f.controller.enable(), /server ondersteunt Windows-meldingen nog niet/);
  assert.equal(f.requests.includes('/push/fcm/register'), false);
  assert.equal(f.receivers[0].destroyed, true);
});

test('toont geen melding als uitloggen plaatsvindt tijdens de accountcontrole', async (t) => {
  const f = fixture(t);
  await f.controller.enable();
  let resolveIdentity;
  f.controller.identity = () => new Promise((resolve) => { resolveIdentity = resolve; });
  const pending = f.controller.receive(
    { notification: { title: 'Privé', body: 'Bericht' } }, f.receivers[0], f.controller.generation,
  );
  await f.controller.disable();
  resolveIdentity({ userId: 'alice', companyId: 'company' });
  await pending;
  assert.equal(f.notices.length, 0);
});

test('herstelt een bestaande registratie en stopt bij externe ontkoppeling', async (t) => {
  const f = fixture(t);
  await f.controller.enable();
  f.controller.stopReceiver();
  const restored = new PushController({
    session: f.controller.session, safeStorage: f.controller.safeStorage, userData: f.dir,
    configPath: f.controller.configPath, receiverFactory: f.controller.receiverFactory,
    showNotification: () => assert.fail('Ontkoppeld apparaat mag geen melding tonen'),
  });
  restored.load();
  await restored.resume();
  assert.equal(f.receivers.length, 2);
  f.revoke();
  await restored.receive({ notification: { title: 'Titel', body: 'Tekst' } }, f.receivers[1], restored.generation);
  assert.equal(f.receivers[1].destroyed, true);
  assert.equal(restored.state, null);
});

test('negeert onveilige bestemmingen in meldingen', () => {
  assert.equal(notificationContent({ title: 'A', body: 'B', data: { url: '//evil.example' } }).url, '/');
  assert.equal(notificationContent({ title: 'A', body: 'B', data: { url: '/\\evil.example' } }).url, '/');
  assert.equal(notificationContent({ title: 'A', body: 'B', data: { url: '/\n/evil.example' } }).url, '/');
  assert.equal(notificationContent({ title: 'A' }), null);
});
