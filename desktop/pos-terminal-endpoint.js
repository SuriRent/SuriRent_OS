'use strict';

const net = require('node:net');

function isPrivateIPv4(address) {
  if (typeof address !== 'string' || net.isIP(address) !== 4) return false;
  const [a, b] = address.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function validTerminalEndpoint(endpoint) {
  if (typeof endpoint !== 'string') return false;
  const match = /^http:\/\/([0-9.]+):([0-9]+)$/.exec(endpoint);
  if (!match || !isPrivateIPv4(match[1])) return false;
  const port = Number(match[2]);
  return Number.isInteger(port) && port >= 1 && port <= 65535 && String(port) === match[2];
}

module.exports = { isPrivateIPv4, validTerminalEndpoint };
