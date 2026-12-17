const test = require('node:test');
const assert = require('node:assert/strict');
const { describeOrgInfoError, ACCESS_REVOKED_MESSAGE } = require('../src/services/xeroOrgInfoError');
const { transient } = require('../src/services/syncJobs');

test('a 403 from Xero means access was revoked, and the queue does not retry it', () => {
  for (const err of [{ response: { statusCode: 403 } }, { statusCode: 403, message: 'Forbidden' }]) {
    const result = describeOrgInfoError(err);
    assert.equal(result.accessRevoked, true);
    assert.equal(result.message, ACCESS_REVOKED_MESSAGE);
    assert.equal(transient(new Error(result.message)), false);
  }
  assert.doesNotMatch(ACCESS_REVOKED_MESSAGE, /temporar/i);
});

test('a 401 or a rejection without a message is still temporary and retried', () => {
  for (const err of [{ response: { statusCode: 401 } }, { body: { Detail: 'x' } }, undefined]) {
    const result = describeOrgInfoError(err);
    assert.equal(result.accessRevoked, false);
    assert.match(result.message, /^Failed to fetch org info: .*\(temporary, will retry\)$/);
    assert.equal(transient(new Error(result.message)), true);
  }
});

test('other failures keep the wording they had before', () => {
  assert.equal(describeOrgInfoError({ statusCode: 404, message: 'Not Found' }).message, 'Failed to fetch org info: Not Found');
  assert.equal(describeOrgInfoError(new Error('socket hang up')).message, 'Failed to fetch org info: socket hang up');
  // Same text as the old inline code for a 401 with no message.
  assert.equal(describeOrgInfoError({ response: { statusCode: 401 } }).message, 'Failed to fetch org info: HTTP 401 (temporary, will retry)');
});
