const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createWifiPrinterHelper, PORT, receiptHtml } = require('./wifi-printer-helper');

async function fixture(t, { approval = 0, printSuccess = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surirent-printer-test-'));
  const jobs = [];
  const main = { isDestroyed: () => false, webContents: { getPrintersAsync: async () => [{ name: 'Printer', displayName: 'Printer' }] } };
  class BrowserWindow {
    constructor() {
      this.webContents = {
        executeJavaScript: async () => 96,
        print: (options, callback) => { jobs.push(options); callback(printSuccess, 'Printerfout'); },
      };
    }
    async loadURL(url) { this.url = url; }
    isDestroyed() { return false; }
    destroy() {}
  }
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value),
    decryptString: (value) => value.toString(),
  };
  const server = createWifiPrinterHelper({
    BrowserWindow, dialog: { showMessageBox: async () => ({ response: approval }) },
    getMainWindow: () => main, showMainWindow: () => {}, userData: dir, safeStorage,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    resolve();
  })));
  const request = (method, endpoint, body, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: server.address().port, method, path: endpoint,
      headers: { Host: `127.0.0.1:${PORT}`, Origin: 'https://app.surirent.sr', ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (data) => chunks.push(data));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
  return { request, jobs };
}

test('weigert andere websites en ongekoppelde browsers', async (t) => {
  const { request } = await fixture(t);
  assert.equal((await request('GET', '/printers', null, { Origin: 'https://other.example' })).status, 403);
  assert.equal((await request('GET', '/printers', null, { Host: 'attacker.example' })).status, 403);
  assert.equal((await request('GET', '/printers')).status, 401);
});

test('koppelt met toestemming en verstuurt een bon alleen naar de gekozen Windows-printer', async (t) => {
  const { request, jobs } = await fixture(t);
  const pair = await request('POST', '/pair');
  const auth = { Authorization: `Bearer ${JSON.parse(pair.body).token}` };
  assert.equal(pair.status, 200);
  assert.equal((await request('GET', '/printers', null, auth)).status, 200);
  const body = JSON.stringify({ printer: 'Printer', width: 58, lines: [{ text: 'Bon' }] });
  assert.equal((await request('POST', '/print', body, { ...auth, 'Content-Type': 'application/json' })).status, 200);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].deviceName, 'Printer');
  assert.equal(jobs[0].silent, true);
  const missing = JSON.stringify({ printer: 'Other', width: 58, lines: [{ text: 'Bon' }] });
  assert.equal((await request('POST', '/print', missing, { ...auth, 'Content-Type': 'application/json' })).status, 404);
  assert.equal(jobs.length, 1);
});

test('behandelt bontekst als tekst en niet als HTML', () => {
  assert.match(receiptHtml([{ text: '<img src=x onerror=alert(1)>' }], 58), /&lt;img/);
});

test('weigert koppeling zonder toestemming en beantwoordt PNA-preflight', async (t) => {
  const { request } = await fixture(t, { approval: 1 });
  const preflight = await request('OPTIONS', '/pair', null, { 'Access-Control-Request-Private-Network': 'true' });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['access-control-allow-private-network'], 'true');
  assert.equal((await request('POST', '/pair')).status, 403);
  assert.equal((await request('GET', '/printers')).status, 401);
});

test('weigert ongeldige invoer en meldt een printerfout', async (t) => {
  const { request, jobs } = await fixture(t, { printSuccess: false });
  const pair = await request('POST', '/pair');
  const auth = { Authorization: `Bearer ${JSON.parse(pair.body).token}`, 'Content-Type': 'application/json' };
  assert.equal((await request('POST', '/print', 'null', auth)).status, 400);
  assert.equal((await request('POST', '/print', '{', auth)).status, 400);
  assert.equal((await request('POST', '/print', JSON.stringify({ printer: 'Printer', width: 58, lines: [{ text: 'Bon' }] }), auth)).status, 500);
  assert.equal(jobs.length, 1);
});

test('stuurt alle documentpagina’s naar de gekozen printer op A4', async (t) => {
  const { request, jobs } = await fixture(t);
  const pair = await request('POST', '/pair');
  const auth = { Authorization: `Bearer ${JSON.parse(pair.body).token}`, 'Content-Type': 'application/json' };
  const body = JSON.stringify({ printer: 'Printer', pages: ['data:image/png;base64,aGVsbG8=', 'data:image/png;base64,d29ybGQ='] });
  assert.equal((await request('POST', '/print-document', body, auth)).status, 200);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].deviceName, 'Printer');
  assert.equal(jobs[0].pageSize, 'A4');
  assert.equal(jobs[0].silent, true);
  const invalid = JSON.stringify({ printer: 'Printer', pages: ['data:text/html;base64,aGVsbG8='] });
  assert.equal((await request('POST', '/print-document', invalid, auth)).status, 400);
  assert.equal(jobs.length, 1);
});
