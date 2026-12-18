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
