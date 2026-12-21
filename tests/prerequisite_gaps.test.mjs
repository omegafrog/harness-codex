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
