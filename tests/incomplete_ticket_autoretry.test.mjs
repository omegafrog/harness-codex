import test from 'node:test';
import assert from 'node:assert/strict';
import { incompleteRetryDecision, normalizeIncompleteRecord } from '../.harness/src/workflow/incomplete-retry.mjs';

test('first incomplete result retries automatically', () => {
  assert.equal(incompleteRetryDecision({ record: undefined, head: 'a' }), true);
});
test('retries again when HEAD moved since the last retry', () => {
  assert.equal(incompleteRetryDecision({ record: { execution_id: 'e', head: 'a', count: 1 }, head: 'b' }), true);
  assert.equal(incompleteRetryDecision({ record: { execution_id: 'e', head: 'b', count: 2 }, head: 'c' }), true);
});
test('asks the user when HEAD is unchanged or unknown after a retry', () => {
  assert.equal(incompleteRetryDecision({ record: { head: 'a', count: 1 }, head: 'a' }), false);
  assert.equal(incompleteRetryDecision({ record: { head: 'a', count: 1 }, head: null }), false);
});
test('asks the user once three retries were used', () => {
  assert.equal(incompleteRetryDecision({ record: { head: 'a', count: 3 }, head: 'z' }), false);
});
test('legacy string record counts as one retry with unknown head', () => {
  assert.deepEqual(normalizeIncompleteRecord('exec-1'), { execution_id: 'exec-1', head: null, count: 1 });
  assert.equal(incompleteRetryDecision({ record: 'exec-1', head: 'z' }), false);
});
