'use strict';

const FIELDS = ['reference_no', 'trace_no'];
const REFERENCE = /^[A-Za-z0-9_-]{1,32}$/;

function validValue(value) {
  return typeof value === 'string' && REFERENCE.test(value) && (value.match(/\d/g) || []).length < 13;
}

function terminalReferences(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined;
  const references = {};
  for (const field of FIELDS) {
    if (validValue(result[field])) references[field] = result[field];
  }
  return Object.keys(references).length ? references : undefined;
}

function validTerminalReferences(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length > 0 && Object.keys(value).every(key => FIELDS.includes(key) && validValue(value[key])));
}

module.exports = { terminalReferences, validTerminalReferences };
