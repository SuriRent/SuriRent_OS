'use strict';

const crypto = require('node:crypto');

function createSimulator({ clientId, secret, now = () => Math.floor(Date.now() / 1000), timeout = false }) {
  const transactions = new Map();
  const nonces = new Set();
  return {
    simulated: true,
    finish(transactionId) {
      const current = transactions.get(transactionId);
      if (!current || current.status !== 'PENDING') throw new Error('Geen wachtende proefbetaling gevonden.');
      transactions.set(transactionId, { ...current, status: 'SUCCESS',
        result: { transaction_id: transactionId, status: 'SUCCESS', rsp_code: '0',
          amount: current.amountCents } });
    },
    async request({ method, path, headers, body }) {
      const timestamp = Number(headers['X-Pos-Ts']);
      const nonce = headers['X-Pos-Nonce'];
      const hash = crypto.createHash('sha256').update(body, 'utf8').digest('hex');
      const canonical = [method, path, String(timestamp), nonce, hash].join('\n');
      const expected = crypto.createHmac('sha256', secret).update(canonical, 'utf8').digest();
      const provided = Buffer.from(headers['X-Pos-Sig'] || '', 'base64');
      if (headers['X-Pos-Client'] !== clientId || !Number.isSafeInteger(timestamp)
          || Math.abs(now() - timestamp) > 600 || !/^[a-f0-9]{32}$/.test(nonce)
          || nonces.has(nonce) || expected.length !== provided.length
          || !crypto.timingSafeEqual(expected, provided)) {
        return { statusCode: 401, body: { code: 'UNAUTHORIZED' } };
      }
      nonces.add(nonce);
      if (method === 'POST' && path === '/transaction') {
        let sale;
        try {
          sale = JSON.parse(body);
        } catch {
          return { statusCode: 400, body: { code: 'BAD_REQUEST' } };
        }
        if (sale.category !== 'sale' || !sale.transaction_id || typeof sale.amount !== 'number'
            || !Number.isFinite(sale.amount) || sale.amount <= 0 || !sale.currency) {
          return { statusCode: 400, body: { code: 'BAD_REQUEST' } };
        }
        if (transactions.has(sale.transaction_id)) {
          return { statusCode: 409, body: { code: 'DUPLICATE' } };
        }
        const result = {
          transaction_id: sale.transaction_id, status: 'SUCCESS', rsp_code: '0',
          amount: Math.round(sale.amount * 100),
        };
        transactions.set(sale.transaction_id, { transaction_id: sale.transaction_id,
          status: timeout ? 'PENDING' : 'SUCCESS',
          ...(timeout ? { amountCents: result.amount } : { result }) });
        return timeout ? { statusCode: 504, body: { code: 'TRANSACTION_TIMEOUT' } }
          : { statusCode: 200, body: result };
      }
      const match = method === 'GET' && /^\/transaction\/([A-Za-z0-9_-]+)\/status$/.exec(path);
      if (!match) return { statusCode: 404, body: { code: 'NOT_FOUND' } };
      const status = transactions.get(match[1]);
      return status ? { statusCode: 200, body: status } : { statusCode: 404, body: { code: 'NOT_FOUND' } };
    },
  };
}

module.exports = { createSimulator };
