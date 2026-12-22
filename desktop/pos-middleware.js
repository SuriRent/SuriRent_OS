'use strict';

const crypto = require('node:crypto');

const CURRENCIES = new Set(['SRD', 'EUR', 'USD']);
const TRANSACTION_ID = /^[A-Za-z0-9_-]{1,128}$/;

function assertTransactionId(transactionId) {
  if (typeof transactionId !== 'string' || !TRANSACTION_ID.test(transactionId)) {
    throw new Error('Ongeldig transactienummer.');
  }
}

function signedHeaders({ clientId, secret, method, path, body = '', timestamp, nonce }) {
  if (typeof clientId !== 'string' || !clientId || typeof secret !== 'string' || !secret) {
    throw new Error('De pinautomaat is niet gekoppeld.');
  }
  if (!['GET', 'POST'].includes(method) || !path.startsWith('/') || path.includes('?')) {
    throw new Error('Ongeldig verzoek aan de pinautomaat.');
  }
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0 || !/^[a-f0-9]{32}$/.test(nonce)) {
    throw new Error('Ongeldige ondertekening van het betaalverzoek.');
  }
  const bodyHash = crypto.createHash('sha256').update(body, 'utf8').digest('hex');
  const canonical = [method, path, String(timestamp), nonce, bodyHash].join('\n');
  const signature = crypto.createHmac('sha256', secret).update(canonical, 'utf8').digest('base64');
  return {
    'X-Pos-Client': clientId,
    'X-Pos-Ts': String(timestamp),
    'X-Pos-Nonce': nonce,
    'X-Pos-Sig': signature,
  };
}

function saleBody({ transactionId, amountCents, currency }) {
  assertTransactionId(transactionId);
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || !CURRENCIES.has(currency)) {
    throw new Error('Ongeldig bedrag of ongeldige valuta.');
  }
  const amount = `${Math.floor(amountCents / 100)}.${String(amountCents % 100).padStart(2, '0')}`;
  if (Math.round(Number(amount) * 100) !== amountCents) throw new Error('Het bedrag is te groot voor een veilig betaalverzoek.');
  return `{"transaction_id":${JSON.stringify(transactionId)},"category":"sale","amount":${amount},"currency":${JSON.stringify(currency)}}`;
}

function readStatus(payload, { transactionId, amountCents, currency }) {
  assertTransactionId(transactionId);
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || !CURRENCIES.has(currency)) {
    throw new Error('Ongeldig verwacht bedrag of ongeldige valuta.');
  }
  if (!payload || payload.transaction_id !== transactionId) return { state: 'review' };
  if (Object.hasOwn(payload, 'currency') && payload.currency !== currency) return { state: 'review' };
  if (payload.status === 'PENDING') return { state: 'pending' };
  if (payload.status !== 'SUCCESS') return { state: 'review' };
  const result = payload.result;
  if (!result || result.transaction_id !== transactionId || result.status !== 'SUCCESS'
      || result.rsp_code !== '0' || result.amount !== amountCents
      || (Object.hasOwn(result, 'currency') && result.currency !== currency)) {
    return { state: 'review' };
  }
  return { state: 'reported_success' };
}

function createSimulatorClient({ transport, clientId, secret, now = () => Math.floor(Date.now() / 1000),
                                  nonce = () => crypto.randomBytes(16).toString('hex') }) {
  if (!transport || transport.simulated !== true || typeof transport.request !== 'function') {
    throw new Error('Alleen een nagebootste pinautomaat is beschikbaar.');
  }
  async function send(method, path, body = '') {
    const headers = signedHeaders({ clientId, secret, method, path, body, timestamp: now(), nonce: nonce() });
    if (method === 'POST') headers['Content-Type'] = 'application/json';
    try {
      return await transport.request({ method, path, headers, body });
    } catch (error) {
      throw new Error('De pinautomaat is niet bereikbaar. Controleer de bestaande transactie; betaal niet opnieuw.', { cause: error });
    }
  }
  return {
    async startSale(payment) {
      const body = saleBody(payment);
      const response = await send('POST', '/transaction', body);
      if (response?.statusCode === 200) {
        return readStatus({ transaction_id: response.body?.transaction_id, status: response.body?.status,
          result: response.body }, payment);
      }
      if (response?.statusCode === 202 && response.body?.transaction_id === payment.transactionId
          && response.body?.status === 'PENDING') return { state: 'pending' };
      return { state: 'review' };
    },
    async status(payment) {
      assertTransactionId(payment.transactionId);
      const response = await send('GET', `/transaction/${payment.transactionId}/status`);
      if (response?.statusCode !== 200) return { state: 'review' };
      return readStatus(response.body, payment);
    },
  };
}

module.exports = { createSimulatorClient, readStatus, saleBody, signedHeaders };
