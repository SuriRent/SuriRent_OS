'use strict';

const fs = require('node:fs');

const MAX_BYTES = 64 * 1024;
const EVENTS = new Set(['started', 'stopped', 'failed', 'recovered', 'timer_delayed']);
const STAGES = new Set(['identity', 'cloud', 'response']);
const NETWORK_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT',
  'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'EHOSTDOWN', 'EPIPE', 'ECONNABORTED',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID',
]);

function failureDetails(error) {
  const details = {};
  const pending = [error];
  const seen = new Set();
  while (pending.length && seen.size < 16) {
    const cause = pending.shift();
    if (!cause || typeof cause !== 'object' || seen.has(cause)) continue;
    seen.add(cause);
    if (!details.http_status && Number.isInteger(cause.cloudStatus)
        && cause.cloudStatus >= 100 && cause.cloudStatus <= 599) details.http_status = cause.cloudStatus;
    if (cause.name === 'TimeoutError' || cause.name === 'AbortError') {
      details.reason = 'timeout';
    } else if (!details.reason && NETWORK_CODES.has(cause.code)) {
      details.reason = cause.code;
    }
    if (cause.cause) pending.push(cause.cause);
    if (Array.isArray(cause.errors)) pending.push(...cause.errors.slice(0, 16));
  }
  if (!details.reason && !details.http_status) details.reason = 'unknown';
  return details;
}

function createCloudDiagnostics(filePath) {
  return entry => {
    if (!EVENTS.has(entry?.event)) throw new Error('Ongeldige clouddiagnose.');
    const record = { time: new Date().toISOString(), event: entry.event };
    if (entry.event === 'failed') {
      record.stage = STAGES.has(entry.stage) ? entry.stage : 'unknown';
      record.retryable = entry.error?.code === 'POS_CLOUD_TEMPORARY';
      Object.assign(record, failureDetails(entry.error));
    }
    if (entry.event === 'timer_delayed' && Number.isFinite(entry.delayMs)) {
      record.delay_ms = Math.min(Math.max(0, Math.round(entry.delayMs)), 86400000);
    }
    const line = `${JSON.stringify(record)}\n`;
    let size = 0;
    try { size = fs.statSync(filePath).size; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (size + Buffer.byteLength(line) > MAX_BYTES) {
      fs.rmSync(`${filePath}.1`, { force: true });
      fs.renameSync(filePath, `${filePath}.1`);
    }
    fs.appendFileSync(filePath, line, { encoding: 'utf8', mode: 0o600 });
  };
}

module.exports = { createCloudDiagnostics };
