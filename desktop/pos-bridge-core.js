const dns = require('node:dns').promises;
const net = require('node:net');

const VERSION = '1.0.0';

function isPrivateAddress(address) {
  if (net.isIPv4(address)) {
    const [a, b] = address.split('.').map(Number);
    if (a === 169 && b === 254) return false;
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (net.isIPv6(address)) {
    const lower = address.toLowerCase();
    if (lower.startsWith('fe80')) return false;
    return lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd');
  }
  return false;
}

async function isLocalTarget(baseUrl) {
  let url;
  try { url = new URL(baseUrl); } catch { return false; }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) return false;
  try {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const list = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
    return list.length > 0 && list.every((entry) => isPrivateAddress(entry.address));
  } catch {
    return false;
  }
}

async function runJob(job) {
  if (!(await isLocalTarget(job.base_url))) {
    return { job_id: job.id, error: 'Adres is geen lokaal netwerkadres; opdracht geweigerd.' };
  }
  if (typeof job.path !== 'string' || !job.path.startsWith('/') || job.path.includes('://')) {
    return { job_id: job.id, error: 'Ongeldig pad.' };
  }
  const url = new URL(job.base_url.replace(/\/+$/, '') + job.path);
  Object.entries(job.params || {}).forEach(([key, value]) => url.searchParams.set(key, String(value)));
  const method = String(job.method || 'GET').toUpperCase();
  try {
    const response = await fetch(url, {
      method,
      headers: job.headers || {},
      body: job.body && !['GET', 'HEAD'].includes(method) ? job.body : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout((Number(job.timeout) || 15) * 1000),
    });
    let payload = {};
    const raw = await response.text().catch(() => '');
    try { payload = JSON.parse(raw); } catch { payload = raw ? { raw: raw.slice(0, 300) } : {}; }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) payload = { data: payload };
    return { job_id: job.id, http_status: response.status, payload };
  } catch {
    return { job_id: job.id, error: 'Terminal niet bereikbaar of antwoord uitgebleven.' };
  }
}

class Bridge {
  constructor({ onStatus, onLog, hostname }) {
    this.onStatus = onStatus;
    this.onLog = onLog;
    this.hostname = hostname;
    this.running = false;
    this.controller = null;
  }

  start(server, key) {
    this.stop();
    this.running = true;
    this.server = server.replace(/\/+$/, '');
    this.key = key;
    this.loop();
  }

  stop() {
    this.running = false;
    if (this.controller) this.controller.abort();
    this.onStatus('stopped');
  }

  async post(path, body, timeoutMs) {
    this.controller = new AbortController();
    const timer = setTimeout(() => this.controller.abort(), timeoutMs);
    try {
      return await fetch(`${this.server}/api/pos/bridge/${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: this.controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async loop() {
    let backoff = 2000;
    this.onStatus('connecting');
    while (this.running) {
      try {
        const response = await this.post('poll', { version: VERSION, name: this.hostname }, 40000);
        if (response.status === 401) {
          this.onStatus('invalid-key');
          this.onLog('Bridge-sleutel is ongeldig. Maak een nieuwe aan in Instellingen > PIN-terminal.');
          await new Promise((resolve) => setTimeout(resolve, 15000));
          continue;
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        backoff = 2000;
        this.onStatus('online');
        const { job } = await response.json();
        if (!job) continue;
        const result = await runJob(job);
        this.onLog(`${job.method} ${job.path} -> ${result.http_status || result.error}`);
        if (result.http_status >= 400) {
          this.onLog(`  antwoord terminal: ${JSON.stringify(result.payload).slice(0, 300)}`);
        }
        await this.post('result', result, 20000);
      } catch (error) {
        if (!this.running) break;
        this.onStatus('offline');
        this.onLog(`Verbinding met webapp mislukt; opnieuw over ${backoff / 1000}s`);
        await new Promise((resolve) => setTimeout(resolve, backoff));
        backoff = Math.min(backoff * 2, 30000);
      }
    }
  }
}

module.exports = { Bridge, isLocalTarget, isPrivateAddress, runJob, VERSION };
