const assert = require('node:assert/strict');
const http = require('node:http');
const { app, BrowserWindow, session } = require('electron');
const { NavigationRecovery, observeNavigationRequests } = require('../navigation-recovery');

const counts = new Map();
const server = http.createServer((req, res) => {
  const key = `${req.method} ${req.url}`;
  counts.set(key, (counts.get(key) || 0) + 1);
  if (req.url === '/sw.js') {
    res.setHeader('Content-Type', 'application/javascript');
    res.end(`
      let syntheticCount = 0;
      self.addEventListener('install', () => self.skipWaiting());
      self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
      self.addEventListener('fetch', event => {
        if (event.request.mode === 'navigate') {
          if (new URL(event.request.url).pathname === '/synthetic' && ++syntheticCount <= 2) {
            event.respondWith(Promise.resolve(new Response('Bad Gateway', {status: 502})));
          } else {
            event.respondWith(fetch(event.request));
          }
        }
      });
    `);
    return;
  }
  if (req.url === '/network' && counts.get(key) <= 2) {
    req.socket.destroy();
    return;
  }
  if ((req.url === '/direct' || req.url === '/controlled') && counts.get(key) <= 2 || req.url === '/post') {
    res.writeHead(502, { 'Content-Type': 'text/html' });
    res.end('Bad Gateway');
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>OK</title><p>OK</p>');
});

async function waitFor(condition, label) {
  const deadline = Date.now() + 5000;
  while (!await condition()) {
    if (Date.now() > deadline) throw new Error(`Timeout: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

app.whenReady().then(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const win = new BrowserWindow({ show: false });
  await win.loadURL('about:blank');
  let lastStatus;
  const recovery = new NavigationRecovery({
    isTrusted: (url) => new URL(url).origin === origin,
    reload: (url) => win.loadURL(url).catch((error) => console.error('Retry failed:', error.message)),
    setTimer: (fn) => setTimeout(fn, 200),
    clearTimer: clearTimeout,
  });
  await observeNavigationRequests(win.webContents, recovery);
  session.defaultSession.webRequest.onBeforeRequest({ urls: [`${origin}/*`] }, (details, callback) => {
    recovery.requestStarted(details, win.webContents.id);
    callback({});
  });
  win.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame) recovery.navigationStarted(details.url);
  });
  win.webContents.on('did-navigate', (_event, url, status) => {
    lastStatus = status;
    recovery.navigated(url, status);
  });
  win.webContents.on('did-fail-load', (_event, code, _description, url, isMainFrame) => {
    if (isMainFrame && code !== -3) recovery.networkFailed(url, code);
  });

  await win.loadURL(`${origin}/direct`);
  await waitFor(() => counts.get('GET /direct') === 3 && lastStatus === 200, 'direct recovery');
  lastStatus = null;
  await win.loadURL(`${origin}/network`).catch(() => {});
  await waitFor(() => counts.get('GET /network') >= 3 && lastStatus === 200, 'network recovery');
  await waitFor(() => !win.webContents.isLoading(), 'network load completion');
  await win.loadURL(`${origin}/setup`);
  await win.webContents.executeJavaScript(`navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready)`);
  await waitFor(() => win.webContents.executeJavaScript('Boolean(navigator.serviceWorker.controller)'), 'service worker');
  lastStatus = null;
  await win.loadURL(`${origin}/controlled`);
  await waitFor(() => counts.get('GET /controlled') === 3 && lastStatus === 200, 'service worker recovery');
  lastStatus = null;
  await win.loadURL(`${origin}/synthetic`);
  await waitFor(() => counts.get('GET /synthetic') === 1 && lastStatus === 200, 'synthetic response recovery');
  await win.webContents.executeJavaScript(`
    const form = document.createElement('form');
    form.method = 'POST'; form.action = '/post'; document.body.append(form); form.submit();
  `);
  await waitFor(() => lastStatus === 502 && counts.get('POST /post') === 1, 'POST response');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(counts.get('POST /post'), 1);
  assert.equal(counts.get('GET /post'), undefined);
  recovery.reset();
  win.destroy();
  await new Promise((resolve) => server.close(resolve));
  console.log('Electron navigation recovery smoke test passed.');
  app.quit();
}).catch((error) => {
  console.error(error);
  server.close();
  app.exit(1);
});
