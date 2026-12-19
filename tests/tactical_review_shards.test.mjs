import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { claimReviewShard, reviewShardCount, reviewShardSlice, tacticalContractReview, tacticalContractSnapshot, tacticalContractFindings, tacticalReviewAssignmentText } from '../.harness/src/workflow/tactical-contract-review.mjs';
import { writeExecutionInput } from '../.harness/src/workflow/execution-input.mjs';

test('72 ids split into 4 balanced contiguous shards and BIZ ids round-robin', () => {
  const required_ids = Array.from({ length: 72 }, (_, i) => `AS-${i}`);
  const requirement_ids = ['BIZ-1', 'BIZ-2', 'BIZ-3', 'BIZ-4', 'BIZ-5'];
  assert.equal(reviewShardCount(required_ids), 4);
  assert.equal(reviewShardCount([]), 1);
  const slices = [1, 2, 3, 4].map((k) => reviewShardSlice({ required_ids, requirement_ids }, k, 4));
  assert.deepEqual(slices.map((s) => s.required_ids.length), [18, 18, 18, 18]);
  assert.deepEqual(slices.flatMap((s) => s.required_ids), required_ids);
  assert.deepEqual(slices.map((s) => s.requirement_ids), [['BIZ-1', 'BIZ-5'], ['BIZ-2'], ['BIZ-3'], ['BIZ-4']]);
  assert.deepEqual(reviewShardSlice({ required_ids: ['a', 'b', 'c'], requirement_ids: [] }, 3, 3).requirement_ids, []);
  assert.match(tacticalReviewAssignmentText({ scope: {}, documents: [], required_ids: [], shard: 2, shard_count: 4, output_contract: 'X' }, 'p'), /shard 2 of 4/);
});

test('claims give distinct shards and a full set falls back to a shard without a stop', async () => {
  const session = await mkdtemp(join(tmpdir(), 'claims-'));
  try {
    const claim = (agentId) => claimReviewShard({ session, executionId: 'e', snapshot: 'snap', agentId, shardCount: 4 });
    const got = await Promise.all(['a', 'b', 'c', 'd'].map(claim));
    assert.deepEqual([...got].sort(), [1, 2, 3, 4]);
    const owner = Object.fromEntries(['a', 'b', 'c', 'd'].map((id, i) => [got[i], id]));
    await mkdir(join(session, 'runtime/executions/e'), { recursive: true });
    const stop = (k, at) => ({ event: 'SubagentStop', agent_type: 'tactical_contract_reviewer', agent_id: owner[k], contract_snapshot: 'snap', result: '{}', recorded_at: at });
    await writeFile(join(session, 'runtime/executions/e/subagents.jsonl'), [1, 2, 4].map((k) => JSON.stringify(stop(k, '2026-01-01'))).join('\n') + '\n');
    assert.equal(await claim('e'), 3);
    assert.equal(await claimReviewShard({ session, executionId: 'e', snapshot: 'snap', agentId: 'z', shardCount: 1 }), 1);
  } finally { await rm(session, { recursive: true, force: true }); }
});

test('the gate needs every shard, merges verdicts and findings, and keeps legacy single stops', async () => {
  const root = await mkdtemp(join(tmpdir(), 'shard-gate-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await mkdir(join(root, 'docs/specs/set'), { recursive: true });
    await writeFile(join(root, 'docs/specs/set/requirements.md'), 'req');
    execFileSync('git', ['-C', root, 'add', '.']);
    await writeExecutionInput(root, { execution_id: 'data', skill: 'interface', context: { plan_set_id: 'set', tactical_contract_review_required: true, tactical_contract_review_ledger: true } }, 'set');
    const args = { root, planSetId: 'set', executionId: 'data' };
    const hash = await tacticalContractSnapshot(args);
    const path = join(root, '.io/runtime/executions/data/subagents.jsonl');
    await mkdir(join(root, '.io/runtime/executions/data'), { recursive: true });
    const finding = { category: 'blocking', owner_stage: 'tactical-design', summary: 'gap', evidence: 'e', rationale: 'r' };
    const lines = (shards, count, revise = []) => shards.flatMap((k) => {
      const id = `ag${k}`, ids = [`AS-${k}`];
      const result = revise.includes(k) ? { verdict: 'revise', findings: [{ ...finding, summary: `gap ${k}` }], checked: [{ id: ids[0], result: 'gap' }], traces: [] } : { verdict: 'pass', findings: [], checked: [{ id: ids[0], result: 'ok' }], traces: [] };
      const base = { agent_id: id, session_id: 's', agent_type: 'tactical_contract_reviewer', contract_snapshot: hash };
      return [{ ...base, event: 'SubagentStart', scope_mode: 'full', required_ids: ids, requirement_ids: [], unchangeable_ids: [], shard: k, shard_count: count }, { ...base, event: 'SubagentStop', provenance_verified: true, result: JSON.stringify(result) }];
    });
    const write = (events) => writeFile(path, events.map(JSON.stringify).join('\n') + '\n');
    await write(lines([1, 3], 4));
    const missing = await tacticalContractReview(args);
    assert.equal(missing.reason, 'MISSING');
    assert.match(missing.message, /shards 2, 4 of 4/);
    await write(lines([1, 2, 3, 4], 4));
    assert.equal((await tacticalContractReview(args)).reason, 'PASS');
    await write(lines([1, 2, 3, 4], 4, [2, 4]));
    const revised = await tacticalContractReview(args);
    assert.equal(revised.reason, 'REVISE');
    assert.deepEqual(revised.findings.map((f) => f.summary), ['gap 2', 'gap 4']);
    assert.deepEqual((await tacticalContractFindings({ root, executionId: 'data' })).map((f) => f.summary), ['gap 2', 'gap 4']);
    const legacy = lines([1], 1).map(({ shard: _s, shard_count: _c, ...rest }) => rest);
    await write(legacy);
    assert.equal((await tacticalContractReview(args)).reason, 'PASS');
  } finally { await rm(root, { recursive: true, force: true }); }
});
