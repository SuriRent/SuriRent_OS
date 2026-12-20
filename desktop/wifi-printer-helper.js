const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { APP_ORIGIN } = require('./navigation');

const PORT = 39871;
const MAX_BODY = 128 * 1024;
const MAX_DOCUMENT_BODY = 32 * 1024 * 1024;
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);

function receiptHtml(lines, width) {
  const rows = lines.map((line) => {
    const align = ['left', 'center', 'right'].includes(line.align) ? line.align : 'left';
    const size = { small: 12, normal: 13, medium: 15, large: 19 }[line.size] || 13;
    return `<div style="text-align:${align};font-size:${size}px;font-weight:${line.bold ? 700 : 400}">${escapeHtml(line.text || '\u00a0')}</div>`;
  }).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>html,body{margin:0;padding:0;width:${width}mm;color:#000;font-family:monospace;white-space:pre-wrap;overflow-wrap:anywhere} @page{margin:0}</style></head><body>${rows}</body></html>`;
}

function documentHtml() {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><style>@page{size:A4;margin:0}html,body{margin:0}img{display:block;width:210mm;height:297mm;object-fit:contain;break-after:page}img:last-child{break-after:auto}</style></head><body></body></html>`;
}

function documentPagesScript(pages) {
  return `Promise.all(${JSON.stringify(pages)}.map(src => new Promise((resolve, reject) => { const image = new Image(); image.onload = resolve; image.onerror = reject; image.src = src; document.body.appendChild(image); }))).then(() => true)`;
}

function loadToken(userData, safeStorage) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows-versleuteling is niet beschikbaar voor de printerhulp.');
  const file = path.join(userData, 'printer-helper-token');
  if (fs.existsSync(file)) return safeStorage.decryptString(fs.readFileSync(file));
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, safeStorage.encryptString(token), { flag: 'wx' });
  return token;
}

function createWifiPrinterHelper({ BrowserWindow, dialog, getMainWindow, showMainWindow, userData, safeStorage }) {
  const token = loadToken(userData, safeStorage);
  let pairing = false;
  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    const host = req.headers.host;
    if (origin !== APP_ORIGIN || host !== `127.0.0.1:${PORT}`) {
      res.writeHead(403).end();
      return;
    }
    res.setHeader('Access-Control-Allow-Origin', APP_ORIGIN);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Allow-Private-Network': 'true',
        'Access-Control-Max-Age': '600',
      }).end();
      return;
    }
    const send = (status, data) => {
      if (!res.writableEnded) res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    };
    if (req.method === 'POST' && req.url === '/pair') {
      if (pairing) return send(409, { error: 'Een koppelverzoek is al geopend.' });
      pairing = true;
      try {
        showMainWindow();
        const main = getMainWindow();
        if (!main || main.isDestroyed()) throw new Error('Het SuriRent-venster is niet beschikbaar.');
        const result = await dialog.showMessageBox(main, {
          type: 'question', title: 'SuriRent printerhulp',
          message: 'Deze browser toegang geven tot printers op deze computer?',
          detail: 'Hiermee kan SuriRent bonnen automatisch naar een gekozen Windows-printer sturen.',
          buttons: ['Toestaan', 'Weigeren'], defaultId: 1, cancelId: 1,
        });
        return result.response === 0 ? send(200, { token }) : send(403, { error: 'Toegang geweigerd.' });
      } catch (error) {
        console.error('Printerhulp koppelen mislukt:', error);
        return send(500, { error: 'Printerhulp koppelen mislukt.' });
      } finally {
        pairing = false;
      }
    }
    const actual = Buffer.from(req.headers.authorization || '');
    const expected = Buffer.from(`Bearer ${token}`);
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
      return send(401, { error: 'Koppel deze browser opnieuw met de printerhulp.' });
    }
    if (req.method === 'GET' && req.url === '/printers') {
      try {
        const main = getMainWindow();
        if (!main || main.isDestroyed()) throw new Error('Het SuriRent-venster is niet beschikbaar.');
        const printers = await main.webContents.getPrintersAsync();
        return send(200, { printers: printers.map(({ name, displayName, status }) => ({ name, displayName, status })) });
      } catch (error) {
        console.error('Windows-printers ophalen mislukt:', error);
        return send(500, { error: 'Windows-printers ophalen mislukt.' });
      }
    }
    const documentPrint = req.url === '/print-document';
    if (req.method !== 'POST' || (req.url !== '/print' && !documentPrint)) return send(404, { error: 'Onbekende opdracht.' });
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
      return send(415, { error: 'Ongeldige afdrukgegevens.' });
    }
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > (documentPrint ? MAX_DOCUMENT_BODY : MAX_BODY)) return send(413, { error: 'De afdruk is te groot.' });
        chunks.push(chunk);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { return send(400, { error: 'Ongeldige afdrukgegevens.' }); }
      if (!body || typeof body !== 'object' || typeof body.printer !== 'string' || !body.printer
          || (documentPrint
            ? !Array.isArray(body.pages) || !body.pages.length || body.pages.length > 30
              || body.pages.some((page) => typeof page !== 'string' || !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(page))
            : ![58, 80].includes(body.width) || !Array.isArray(body.lines) || !body.lines.length || body.lines.length > 500
              || body.lines.some((line) => !line || typeof line.text !== 'string' || line.text.length > 2000))) {
        return send(400, { error: documentPrint ? 'Het document of de geselecteerde printer is ongeldig.' : 'De bon of geselecteerde printer is ongeldig.' });
      }
      const main = getMainWindow();
      if (!main || main.isDestroyed()) throw new Error('Het SuriRent-venster is niet beschikbaar.');
      const printers = await main.webContents.getPrintersAsync();
      if (!printers.some((printer) => printer.name === body.printer)) return send(404, { error: 'De gekozen Windows-printer is niet gevonden.' });
      const window = new BrowserWindow({
        show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true },
      });
      try {
        let pageSize;
        if (documentPrint) {
          await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(documentHtml())}`);
          await window.webContents.executeJavaScript(documentPagesScript(body.pages));
          pageSize = 'A4';
        } else {
          await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(receiptHtml(body.lines, body.width))}`);
          const height = await window.webContents.executeJavaScript('document.documentElement.scrollHeight');
          const pageHeight = Math.max(20000, Math.ceil(height * 25400 / 96) + 2000);
          pageSize = { width: body.width * 1000, height: pageHeight };
        }
        await new Promise((resolve, reject) => {
          window.webContents.print({
            silent: true, deviceName: body.printer, printBackground: true,
            margins: { marginType: 'none' }, pageSize,
          }, (success, reason) => success ? resolve() : reject(new Error(reason || 'Afdrukken mislukt.')));
        });
      } finally {
        if (!window.isDestroyed()) window.destroy();
      }
      return send(200, { accepted: true });
    } catch (error) {
      console.error('Windows-afdrukken mislukt:', error);
      return send(500, { error: documentPrint ? 'Het document kon niet naar de Windows-printer worden gestuurd.' : 'De bon kon niet naar de Windows-printer worden gestuurd.' });
    }
  });
  return server;
}

module.exports = { createWifiPrinterHelper, PORT, receiptHtml, documentHtml, documentPagesScript };
