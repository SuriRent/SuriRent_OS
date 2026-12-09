const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, session } = require('electron');
const { PushController, createIdentityMonitor } = require('../push-controller');

const registrations = new Map();
const server = http.createServer((req, res) => {
  const user = /(?:^|;\s*)user=([^;]+)/.exec(req.headers.cookie || '')?.[1];
  if (req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><title>Login test</title>');
    return;
  }
  if (req.url === '/api/auth/login' || req.url === '/api/auth/personal-pin/login') {
    res.setHeader('Set-Cookie', 'user=alice; Path=/; HttpOnly; SameSite=Lax');
  } else if (req.url === '/api/auth/logout') {
    res.setHeader('Set-Cookie', 'user=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax');
  } else if (!user) {
    res.writeHead(401);
    res.end('{}');
    return;
  }
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    const data = body ? JSON.parse(body) : {};
    let result = {};
    if (req.url === '/api/auth/me') result = { id: user, company_id: 'company', role: 'admin' };
    if (req.url === '/api/push/fcm/windows/status') result = { configured: true, registered: registrations.get(data.token) === user };
    if (req.url === '/api/push/fcm/register') {
      registrations.set(data.token, user);
      result = { configured: true };
    }
    if (req.url === '/api/push/fcm/unregister') registrations.delete(data.token);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  });
});

async function waitFor(condition, label) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timeout: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

app.whenReady().then(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surirent-login-smoke-'));
  const configPath = path.join(dir, 'config.env');
  fs.writeFileSync(configPath, ['FIREBASE_API_KEY', 'FIREBASE_PROJECT_ID', 'FIREBASE_APP_ID', 'FIREBASE_SENDER_ID', 'FIREBASE_VAPID_KEY'].map((key) => `${key}=test`).join('\n'));
  const ses = session.fromPartition(`push-smoke-${Date.now()}`);
  const win = new BrowserWindow({ show: false, webPreferences: { session: ses } });
  const notices = [];
  const controller = new PushController({
    session: ses, userData: dir, configPath,
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (value) => Buffer.from(value),
      decryptString: (value) => value.toString(),
    },
    receiverFactory: (config) => ({
      persistentIds: config.persistentIds,
      whenReady: Promise.resolve(),
      onCredentialsChanged(fn) { this.changed = fn; },
      onNotification() {},
      async connect() { this.changed({ newCredentials: config.credentials || { fcm: { token: 'test-token' } } }); },
      destroy() {},
    }),
    showNotification: (content) => notices.push(content),
  });
  controller.request = async (route, body) => {
    const response = await ses.fetch(`${origin}/api${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      credentials: 'include',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    return response.json();
  };
  const monitor = createIdentityMonitor(controller);
  ses.webRequest.onBeforeRequest({ urls: [`${origin}/api/*`] }, (details, callback) => {
    monitor.before(details);
    callback({});
  });
  ses.webRequest.onCompleted({ urls: [`${origin}/api/*`] }, monitor.finished);
  ses.webRequest.onErrorOccurred({ urls: [`${origin}/api/*`] }, monitor.finished);
  await win.loadURL(origin);
  const post = (route) => win.webContents.executeJavaScript(`fetch(${JSON.stringify(`/api/auth/${route}`)}, {method:'POST'}).then(r => r.status)`);
  assert.equal(await post('login'), 200);
  await controller.enable();
  for (const route of ['login', 'personal-pin/login']) {
    assert.equal(await post('logout'), 200);
    await waitFor(() => !controller.receiver, 'logout suspension');
    assert.ok(controller.state);
    assert.equal(await post(route), 200);
    await waitFor(() => Boolean(controller.receiver), `${route} restoration`);
    assert.deepEqual(await controller.status(), { enabled: true });
    await controller.receive({ title: 'Test', body: 'Melding' }, controller.receiver, controller.generation);
  }
  assert.equal(notices.length, 2);
  await controller.disable();
  win.destroy();
  await new Promise((resolve) => server.close(resolve));
  fs.unlinkSync(configPath);
  fs.rmdirSync(dir);
  console.log('Electron push logout and login smoke test passed.');
  app.quit();
}).catch((error) => {
  console.error(error);
  server.close();
  app.exit(1);
});
