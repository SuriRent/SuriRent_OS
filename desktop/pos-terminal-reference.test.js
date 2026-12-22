'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { terminalReferences, validTerminalReferences } = require('./pos-terminal-reference');

test('only retains bounded receipt references, never card data', () => {
  const refs = terminalReferences({
    reference_no: 'REF-12345', trace_no: '123456', masked_pan: '1234********5678',
    auth_code: 'secret', rsp_msg: 'message',
  });
  assert.deepEqual(refs, { reference_no: 'REF-12345', trace_no: '123456' });
  assert.equal(validTerminalReferences(refs), true);
  assert.equal(terminalReferences({ reference_no: '1234567890123456', trace_no: 'bad value' }), undefined);
  assert.equal(terminalReferences({ reference_no: '1234-5678-9012-3456' }), undefined);
  assert.equal(validTerminalReferences({ reference_no: 'valid', masked_pan: 'data' }), false);
  assert.equal(validTerminalReferences({ reference_no: '1234567890123456' }), false);
});
