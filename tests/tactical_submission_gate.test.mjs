import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { reusableDecisions } from '../.harness/src/workflow/invariant-decision-assignment.mjs';
import { tacticalSubmissionGate, tacticalReviewRequired, CODEX_REVIEW_INSTRUCTION } from '../.harness/src/workflow/tactical-submission-gate.mjs';
import { writeExecutionInput } from '../.harness/src/workflow/execution-input.mjs';

test('complete decisions of an earlier execution with the same input hash are reused; incomplete or other-hash ones are not', async () => {
  const root = await mkdtemp(join(tmpdir(), 'reuse-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    const dir = (id) => join(root, '.io/runtime/executions', id);
    for (const id of ['old', 'half', 'now']) await mkdir(dir(id), { recursive: true });
    const ev = (agent, shard, hash, stop, at) => stop
      ? { event: 'SubagentStop', agent_type: 'invariant_boundary_decider', agent_id: agent, decision_complete: true, recorded_at: at, result: JSON.stringify({ decisions: [{ id: `D${shard}` }], gaps: [] }) }
      : { event: 'SubagentStart', agent_type: 'invariant_boundary_decider', agent_id: agent, decision_shard: shard, decision_shard_count: 2, decision_input_hash: hash, recorded_at: at };
    const lines = (events) => events.map(JSON.stringify).join('\n') + '\n';
    await writeFile(join(dir('old'), 'subagents.jsonl'), lines([ev('a1', 1, 'H', false, '1'), ev('a2', 2, 'H', false, '1'), ev('a1', 1, 'H', true, '2'), ev('a2', 2, 'H', true, '2')]));
    await writeFile(join(dir('half'), 'subagents.jsonl'), lines([ev('b1', 1, 'H', false, '3'), ev('b2', 2, 'H', false, '3'), ev('b1', 1, 'H', true, '4')]));
    const found = await reusableDecisions({ root, executionId: 'now', inputHash: 'H' });
    assert.equal(found.execution_id, 'old');
    assert.deepEqual(found.decisions.map((d) => d.id), ['D1', 'D2']);
    assert.equal(await reusableDecisions({ root, executionId: 'now', inputHash: 'other' }), null);
    assert.equal(await reusableDecisions({ root, executionId: 'old', inputHash: 'H' }), null);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the submission gate rejects a completed submission without a passing review, but never a blocked ENVIRONMENT_UNAVAILABLE', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gate-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await mkdir(join(root, 'docs/specs/set'), { recursive: true });
    await writeFile(join(root, 'docs/specs/set/requirements.md'), 'req');
    execFileSync('git', ['-C', root, 'add', '.']);
    const input = { execution_id: 'td', skill: 'tactical-design', context: { plan_set_id: 'set', tactical_design_review_required: true } };
    await writeExecutionInput(root, input, 'set');
    assert.equal(tacticalReviewRequired(input), true);
    assert.equal(tacticalReviewRequired({ skill: 'interface', context: {} }), false);
    const args = { root, session: join(root, '.io'), planSetId: 'set', executionId: 'td', input };
    const done = await tacticalSubmissionGate({ ...args, raw: { status: 'completed', code: 'OK' }, phase: 'review' });
    assert.equal(done.rejection.gate, 'tactical_design_review');
    assert.equal(done.rejection.errors[0].code, 'TACTICAL_DESIGN_REVIEW_REQUIRED');
    for (const phase of ['early', 'review']) assert.equal((await tacticalSubmissionGate({ ...args, raw: { status: 'blocked', code: 'ENVIRONMENT_UNAVAILABLE' }, phase })).rejection, null);
    assert.match(CODEX_REVIEW_INSTRUCTION, /REVIEW_REQUIRED/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
