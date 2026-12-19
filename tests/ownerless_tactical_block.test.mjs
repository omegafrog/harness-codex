import test from 'node:test';
import assert from 'node:assert/strict';
import { ticketOwnerErrors } from '../.harness/src/workflow/stage-reopen.mjs';

const input = { skill: 'tactical-code', context: { plan_set_id: 'set', plan_ids: ['a', 'b'] } };
const block = (result) => ({ status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result });

test('a tactical-code block naming no owner stage and no gap is sent back as the assignment\'s own work', async () => {
  const errors = await ticketOwnerErrors({ root: '/nonexistent', input, raw: block({ owner_stage: null, dependency_gap: null }) });
  assert.match(errors[0].expected, /this stage's own work: implement and verify it now/);
});

test('a tactical-code block naming an external dependency gap is left alone', async () => {
  assert.equal(await ticketOwnerErrors({ root: '/nonexistent', input, raw: block({ owner_stage: null, dependency_gap: 'the payment sandbox is down' }) }), null);
});

const failed = (result) => ({ status: 'failed', code: 'EXECUTION_ERROR', result });

test('a failed tactical-code result implementing no ticket is sent back as the assignment\'s own work', async () => {
  const errors = await ticketOwnerErrors({ root: '/nonexistent', input, raw: failed({ commit_request: null, completed_plan_ids: [] }) });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].rule, 'dependency');
  assert.match(errors[0].expected, /implements no ticket of this assignment is not accepted/);
  assert.match(errors[0].expected, /implement and verify it now/);
});

test('a failed tactical-code result with a commit_request or completed plan ids is left alone', async () => {
  assert.equal(await ticketOwnerErrors({ root: '/nonexistent', input, raw: failed({ commit_request: { message: 'm', paths: ['a'] }, completed_plan_ids: [] }) }), null);
  assert.equal(await ticketOwnerErrors({ root: '/nonexistent', input, raw: failed({ commit_request: null, completed_plan_ids: ['a'] }) }), null);
});

test('a failed result of another skill is left alone', async () => {
  assert.equal(await ticketOwnerErrors({ root: '/nonexistent', input: { ...input, skill: 'tactical-api' }, raw: failed({ commit_request: null, completed_plan_ids: [] }) }), null);
});
