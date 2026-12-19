'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createDemo } = require('./pos-demo');

function createServer({ port }) {
  const demo = createDemo();
  const token = crypto.randomBytes(32).toString('hex');
  const origin = `http://127.0.0.1:${port}`;
  const page = fs.readFileSync(path.join(__dirname, 'pos-demo.html'), 'utf8')
    .replace('__DEMO_TOKEN__', token);
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'");
    if (req.headers.host !== `127.0.0.1:${port}`) {
      res.writeHead(403).end();
      return;
    }
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page);
      return;
    }
    if (req.method === 'GET' && req.url === '/state') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(demo.snapshot()));
      return;
    }
    if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['x-demo-token'] !== token) {
      res.writeHead(403).end();
      return;
    }
    try {
      let state;
      if (req.url === '/start') state = await demo.start();
      else if (req.url === '/start-timeout') state = await demo.start({ timeout: true });
      else if (req.url === '/finish') state = demo.finish();
      else if (req.url === '/check') state = await demo.check();
      else if (req.url === '/book') state = demo.book();
      else if (req.url === '/reset') state = demo.reset();
      else { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(state));
    } catch (error) {
      res.writeHead(409, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: error.message }));
    }
  });
  return server;
}

if (require.main === module) {
  const port = 13023;
  createServer({ port }).listen(port, '127.0.0.1', () => {
    console.log(`Lokale POS-proefweergave: http://127.0.0.1:${port}/`);
  });
}

module.exports = { createServer };
