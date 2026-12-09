// Optional real Web Push smoke test: uses a throwaway local site and VAPID key.
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'surirent-push-test-'));
  const keyfile = path.join(tmp, 'vapid.pem');
  const keys = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  fs.writeFileSync(keyfile, keys.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const jwk = keys.publicKey.export({ format: 'jwk' });
  const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url');
  let received = false;
  const worker = "self.addEventListener('push',e=>e.waitUntil(Promise.all([fetch('/received',{method:'POST',body:'test'}),self.registration.showNotification('SuriRent testmelding',{body:'Test van Windows-meldingen'})])));";
  const server = http.createServer((request, response) => {
    if (request.url === '/sw.js') {
      response.writeHead(200, { 'Content-Type': 'text/javascript' });
      response.end(worker);
    } else if (request.url === '/received') {
      received = true;
      response.writeHead(204);
      response.end();
    } else {
      response.writeHead(200, { 'Content-Type': 'text/html' });
      response.end('<!doctype html><title>SuriRent push-test</title><script>navigator.serviceWorker.register("/sw.js")</script>');
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(19337, '127.0.0.1', resolve);
  });
  const edgePath = process.env.SURIRENT_TEST_EDGE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const profile = path.join(tmp, 'profile');
  const edge = spawn(edgePath, ['--remote-debugging-port=19338', `--user-data-dir=${profile}`, '--no-first-run',
    '--no-default-browser-check', '--app=http://127.0.0.1:19337/'], { stdio: 'ignore' });
  let ws;
  try {
    let target;
    for (let i = 0; i < 60; i++) {
      try {
        const pages = await (await fetch('http://127.0.0.1:19338/json')).json();
        target = pages.find((page) => page.type === 'page' && page.url.startsWith('http://127.0.0.1:19337/'));
        if (target) break;
      } catch (error) {
        if (error.cause?.code !== 'ECONNREFUSED') throw error;
      }
      await delay(500);
    }
    if (!target) throw new Error('Testvenster kon niet worden geopend.');
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    let id = 0;
    const send = (method, params) => new Promise((resolve, reject) => {
      const requestId = ++id;
      const listener = (event) => {
        const message = JSON.parse(event.data);
        if (message.id !== requestId) return;
        ws.removeEventListener('message', listener);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
      };
      ws.addEventListener('message', listener);
      ws.send(JSON.stringify({ id: requestId, method, params }));
    });
    await send('Browser.grantPermissions', { origin: 'http://127.0.0.1:19337', permissions: ['notifications'] });
    await delay(1500);
    const expression = `(async()=>{const reg=await navigator.serviceWorker.ready;const raw=atob('${publicKey}'.replace(/-/g,'+').replace(/_/g,'/'));const sub=await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:Uint8Array.from(raw,c=>c.charCodeAt(0))});return JSON.stringify(sub.toJSON())})()`;
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails || !result.result.value) throw new Error('Testabonnement kon niet worden aangemaakt.');

    const python = [
      'import json,sys',
      'from pywebpush import webpush,WebPushException',
      'try:',
      " r=webpush(subscription_info=json.loads(sys.stdin.read()),data='SuriRent test',vapid_private_key=sys.argv[1],vapid_claims={'sub':'mailto:test@example.com'},ttl=86400,headers={'Urgency':'high'},timeout=20)",
      " print('HTTP',r.status_code)",
      'except WebPushException as e:',
      " print('WebPush HTTP',e.response.status_code if e.response is not None else 'network error')",
      ' sys.exit(1)',
    ].join('\n');
    async function sendTest() {
      received = false;
      const sent = spawnSync('python', ['-c', python, keyfile], { input: result.result.value, encoding: 'utf8', timeout: 30000 });
      console.log('Verzending:', sent.stdout.trim());
      if (sent.status !== 0) throw new Error(`Testmelding kon niet worden verstuurd: ${sent.stderr || sent.error || 'providerfout'}`);
      for (let i = 0; i < 40 && !received; i++) await delay(500);
      if (!received) throw new Error('Edge ontving de testmelding niet binnen 20 seconden.');
    }
    await sendTest();
    console.log('Testmelding ontvangen door Edge-serviceworker.');
    if (process.argv.includes('--after-close')) {
      ws.send(JSON.stringify({ id: ++id, method: 'Page.close', params: {} }));
      await delay(3000);
      await sendTest();
      console.log('Testmelding ook na het sluiten van het appvenster ontvangen.');
      return;
    }
    await send('Runtime.evaluate', {
      expression: 'navigator.serviceWorker.ready.then(r=>r.pushManager.getSubscription()).then(s=>s && s.unsubscribe())',
      awaitPromise: true,
    });
    try { await send('Browser.close', {}); } catch (error) { console.error('Testbrowser sluiten:', error.message); }
  } finally {
    if (ws) ws.close();
    server.close();
    fs.unlinkSync(keyfile);
    if (edge.exitCode === null) edge.kill();
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
