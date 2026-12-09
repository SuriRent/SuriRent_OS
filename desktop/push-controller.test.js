const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PushController, notificationContent } = require('./push-controller');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surirent-push-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'config.env');
  fs.writeFileSync(configPath, [
    'FIREBASE_API_KEY=test', 'FIREBASE_PROJECT_ID=test', 'FIREBASE_APP_ID=test',
    'FIREBASE_SENDER_ID=test', 'FIREBASE_VAPID_KEY=test',
  ].join('\n'));
  let user = { id: 'alice', company_id: 'company', role: 'admin' };
  let registered = false;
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
      if (route === '/auth/me') response = user;
      else if (route === '/push/fcm/windows/status') {
        if (!statusAvailable) status = 404;
        response = { configured: true, registered };
      } else if (route === '/push/fcm/register') {
        registered = true;
        response = { configured: true };
      } else if (route === '/push/fcm/unregister') {
        registered = false;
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
        this.credentialsChanged({ newCredentials: config.credentials || { fcm: { token: 'test-token' } } });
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
    controller, receivers, requests, notices, dir,
    setUser: (next) => { user = next; },
    setStatusAvailable: (next) => { statusAvailable = next; },
    revoke: () => { registered = false; },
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
  assert.equal(fs.existsSync(path.join(f.dir, 'push-credentials.bin')), false);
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
