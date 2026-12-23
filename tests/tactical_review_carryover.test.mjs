import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { claimReviewShard, carriedReviewerEvents, completeShards, unverifiedShards, tacticalContractReview, tacticalContractSnapshot } from '../.harness/src/workflow/tactical-contract-review.mjs';
import { writeExecutionInput } from '../.harness/src/workflow/execution-input.mjs';

test('reviewer results for the same snapshot carry over to a later execution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'carry-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await mkdir(join(root, 'docs/specs/set'), { recursive: true });
    await writeFile(join(root, 'docs/specs/set/requirements.md'), 'req');
    execFileSync('git', ['-C', root, 'add', '.']);
    const context = { plan_set_id: 'set', tactical_contract_review_required: true, tactical_contract_review_ledger: true };
    for (const id of ['A', 'B']) await writeExecutionInput(root, { execution_id: id, skill: 'interface', context }, 'set');
    const args = { root, planSetId: 'set', executionId: 'B' };
    const hash = await tacticalContractSnapshot(args);
    const dir = (id) => join(root, '.io/runtime/executions', id);
    const evidence = 'docs/specs/set/requirements.md';
    const run = (agent, snapshot, shard, id, result, { narrowed = false, at = '2026-01-01T00:00:00Z' } = {}) => {
      const base = { agent_id: agent, session_id: 's', agent_type: 'tactical_contract_reviewer', contract_snapshot: snapshot, recorded_at: at };
      return [{ ...base, event: 'SubagentStart', scope_mode: 'full', checked_evidence: true, required_ids: [id], requirement_ids: [], unchangeable_ids: [], shard, shard_count: 5, ...(narrowed ? { narrowed: true } : {}) },
        { ...base, event: 'SubagentStop', provenance_verified: true, result: JSON.stringify({ verdict: 'pass', findings: [], checked: [{ id, result, evidence }], traces: [] }) }];
    };
    const write = (id, events) => writeFile(join(dir(id), 'subagents.jsonl'), events.map(JSON.stringify).join('\n') + '\n');
    await mkdir(join(dir('A'), 'review-shards', hash), { recursive: true });
    await mkdir(join(dir('B'), 'review-shards', hash), { recursive: true });
    await write('A', [1, 2, 3, 4].flatMap((k) => run(`a${k}`, hash, k, `AS-${k}`, 'ok')).concat(run('a5', hash, 5, 'P1', 'unverified')));
    await write('B', []);
    assert.equal((await carriedReviewerEvents({ ...args, snapshot: hash })).length, 10);
    assert.equal((await carriedReviewerEvents({ ...args, executionId: 'A', snapshot: hash })).length, 0, 'the current execution is excluded');
    assert.deepEqual([...await completeShards({ ...args, snapshot: hash })], [1, 2, 3, 4]);
    assert.deepEqual([...await unverifiedShards({ ...args, snapshot: hash })], [[5, { ids: ['P1'], attempt: 1 }]]);
    const gate = await tacticalContractReview(args);
    assert.equal(gate.unfinished, true);
    assert.notEqual(gate.reason, 'MISSING');
    assert.match(gate.message, /shard 5\/5: P1/);
    // An ok whose evidence names no existing file is reported with its evidence as the cause.
    const ghost = run('g5', hash, 5, 'P1', 'ok', { narrowed: true, at: '2026-01-02T00:00:00Z' });
    ghost[1].result = JSON.stringify({ verdict: 'pass', findings: [], checked: [{ id: 'P1', result: 'ok', evidence: 'GhostPort.java handles it' }], traces: [] });
    await write('B', ghost);
    const unproven = await tacticalContractReview(args);
    assert.equal(unproven.reason, 'INCOMPLETE');
    assert.match(unproven.message, /marked ok but the evidence names no existing repository file path: P1: "GhostPort\.java handles it"/);
    await write('B', run('b5', hash, 5, 'P1', 'ok', { narrowed: true, at: '2026-01-02T00:00:00Z' }));
    assert.equal((await tacticalContractReview(args)).reason, 'PASS');
    // A result for a different snapshot is ignored.
    await write('A', run('x1', 'other', 1, 'AS-1', 'ok'));
    assert.equal((await carriedReviewerEvents({ ...args, snapshot: hash })).length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('claimReviewShard never re-hands a settled shard, allows one second opinion, and denies when nothing is claimable', async () => {
  const session = await mkdtemp(join(tmpdir(), 'done-'));
  try {
    const claim = (agentId, extra = {}) => claimReviewShard({ session, executionId: 'e', snapshot: 's', agentId, shardCount: 5, done: new Set([1, 2, 3, 4]), ...extra });
    assert.equal(await claim('a'), 5);
    assert.equal(await claim('b'), null);
    assert.equal(await claim('c', { second: [2] }), 2);
    assert.equal(await claim('d', { second: [2] }), null);
  } finally { await rm(session, { recursive: true, force: true }); }
});
