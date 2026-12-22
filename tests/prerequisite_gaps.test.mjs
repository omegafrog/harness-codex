import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { declaredGaps, droppedGapRejection } from '../.harness/src/workflow/prerequisite-gaps.mjs';
import { stageExecutionPaths } from '../.harness/src/workflow/session-output.mjs';

const report = (gaps, ticket = 'catalog') => JSON.stringify({ event: 'SubagentStop', agent_type: 'ticket_implementer', agent_id: 'x', result: `Tests passed.\n\n\`${JSON.stringify({ ticket, prerequisite_gaps: gaps })}\`` });
const gap = { owner_ticket: 'index', gap: 'the failure reason is not stored' };

test('the newest declaration of a ticket counts, and text without one declares nothing', () => {
  assert.deepEqual(declaredGaps([report([gap]), 'broken'].join('\n')).get('catalog'), [gap]);
  assert.deepEqual(declaredGaps([report([gap]), report([])].join('\n')).get('catalog'), []);
  assert.equal(declaredGaps(JSON.stringify({ event: 'SubagentStop', agent_type: 'ticket_implementer', result: 'index lacks the failure reason' })).size, 0);
  assert.equal(declaredGaps(report([gap]).replace('ticket_implementer', 'code_researcher')).size, 0);
});

test('a result that leaves out a declared prerequisite gap is sent back until it names the owner, but not for ever', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'prerequisite-gaps-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = 'tactical-code-00000000-0000-4000-8000-000000000001';
  const { directory } = stageExecutionPaths(root, id, { create: false });
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'subagents.jsonl'), report([gap]));
  const judge = (result, planIds = ['catalog', 'search']) => droppedGapRejection({ root, input: { execution_id: id, context: { plan_ids: planIds } }, raw: { result } });
  const deferred = { ticket: 'catalog', dependency_gap: 'conflict' };
  assert.equal(await judge({ completed_plan_ids: ['search'], deferred_tickets: [{ ...deferred, owner_ticket: 'index' }] }), null);
  assert.equal(await judge({ owner_ticket: 'index' }), null);
  assert.equal(await judge({ other_dependency_gaps: [{ owner_ticket: 'index', gap: 'x' }] }), null);
  assert.equal(await judge({ completed_plan_ids: ['catalog'] }), null, 'the ticket was finished without it');
  assert.equal(await judge({ questions: [{ title: 'x' }] }), null, 'a question does not end the work');
  assert.equal(await judge({}, ['catalog', 'index']), null, 'the owner is in this batch');
  const first = await judge({ completed_plan_ids: ['search'], deferred_tickets: [deferred] });
  assert.equal(first.gate, 'prerequisite_gap_check');
  assert.match(first.message, /catalog needs index: the failure reason is not stored/);
  assert.equal((await judge({ completed_plan_ids: [] })).gate, 'prerequisite_gap_check');
  assert.equal(await judge({ completed_plan_ids: [] }), null, 'the third time the result is taken');
});

test('a deferred ticket must name its owner the way a blocked handback does, and two refusals end the loop', async (t) => {
  const { deferralOwnerRejection } = await import('../.harness/src/workflow/deferral-owners.mjs');
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'deferral-owner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'docs/plans/ps'), { recursive: true });
  await mkdir(join(root, 'docs/specs/ps'), { recursive: true });
  await writeFile(join(root, 'docs/plans/ps/a.md'), '# a\nUses TurnAnswerContract and INV-07.\n');
  await writeFile(join(root, 'docs/specs/ps/tactical-design.md'), '| INV-07 | enforced in TurnService |\n');
  await mkdir(join(root, '.io/runtime/executions/tactical-code-x'), { recursive: true });
  const input = { skill: 'tactical-code', execution_id: 'tactical-code-x', context: { plan_set_id: 'ps', plan_ids: ['a', 'b'] } };
  const raw = (entry) => ({ status: 'completed', code: 'OK', result: { completed_plan_ids: ['b'], deferred_tickets: [{ ticket: 'a', dependency_gap: 'the design has no contract', ...entry }] } });
  assert.equal(await deferralOwnerRejection({ root, input, raw: raw({ owner_stage: 'tactical-code', owner_ticket: 'c' }) }), null, 'an owner ticket goes to the handback review');
  assert.equal(await deferralOwnerRejection({ root, input, raw: raw({ owner_stage: 'tactical-design', missing_contracts: ['TurnAnswerContract'] }) }), null);
  const settled = await deferralOwnerRejection({ root, input, raw: raw({ owner_stage: 'tactical-design', missing_contracts: ['INV-07'] }) });
  assert.match(settled.message, /already settles INV-07/);
  const none = await deferralOwnerRejection({ root, input, raw: raw({}) });
  assert.equal(none.gate, 'deferral_owner_check');
  assert.match(none.message, /names no owner/);
  assert.equal(await deferralOwnerRejection({ root, input, raw: raw({}) }), null, 'after two refusals the result is taken');
  assert.equal(await deferralOwnerRejection({ root, input, raw: { ...raw({}), status: 'blocked' } }), null);
});
