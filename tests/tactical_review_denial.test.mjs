import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, utimes, readdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { claimReviewShard, shardSettlement, allShardsSettled, liveReviewerEvents, tacticalContractReview, tacticalContractSnapshot } from '../.harness/src/workflow/tactical-contract-review.mjs';
import { writeExecutionInput } from '../.harness/src/workflow/execution-input.mjs';

async function setup(shardCount) {
  const root = await mkdtemp(join(tmpdir(), 'deny-'));
  execFileSync('git', ['init', '-q', root]);
  await mkdir(join(root, 'docs/specs/set'), { recursive: true });
  await writeFile(join(root, 'docs/specs/set/requirements.md'), 'req');
  execFileSync('git', ['-C', root, 'add', '.']);
  await writeExecutionInput(root, { execution_id: 'B', skill: 'interface', context: { plan_set_id: 'set', tactical_contract_review_required: true, tactical_contract_review_ledger: true } }, 'set');
  const args = { root, planSetId: 'set', executionId: 'B' };
  const snapshot = await tacticalContractSnapshot(args);
  const dir = join(root, '.io/runtime/executions/B');
  await mkdir(dir, { recursive: true });
  const evidence = 'docs/specs/set/requirements.md';
  const run = (agent, shard, verdict, at) => {
    const base = { agent_id: agent, session_id: 's', agent_type: 'tactical_contract_reviewer', contract_snapshot: snapshot, recorded_at: at };
    const id = `AS-${shard}`;
    return [{ ...base, event: 'SubagentStart', scope_mode: 'full', checked_evidence: true, required_ids: [id], requirement_ids: [], unchangeable_ids: [], shard, shard_count: shardCount },
      { ...base, event: 'SubagentStop', provenance_verified: true, result: JSON.stringify({ verdict, findings: verdict === 'pass' ? [] : [{ owner_stage: 'interface', category: 'blocking', summary: 's', rationale: 'r', evidence: 'e' }], checked: [{ id, result: verdict === 'pass' ? 'ok' : 'gap', evidence }], traces: [] }) }];
  };
  const write = (events) => writeFile(join(dir, 'subagents.jsonl'), events.map(JSON.stringify).join('\n') + '\n');
  return { root, args, snapshot, run, write };
}

test('shardSettlement: pass settles, one revise allows a second opinion, two full stops settle', async () => {
  const { root, args, snapshot, run, write } = await setup(3);
  try {
    await write([...run('a', 1, 'pass', '2026-01-01T00:00:01Z'), ...run('b', 2, 'revise', '2026-01-01T00:00:02Z')]);
    let r = await shardSettlement({ ...args, snapshot });
    assert.deepEqual([[...r.settled], [...r.second]], [[1], [2]]);
    await write([...run('a', 1, 'pass', '2026-01-01T00:00:01Z'), ...run('b', 2, 'revise', '2026-01-01T00:00:02Z'), ...run('c', 2, 'revise', '2026-01-01T00:00:03Z')]);
    r = await shardSettlement({ ...args, snapshot });
    assert.deepEqual([[...r.settled].sort(), [...r.second]], [[1, 2], []]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a denied start and its stop, or a stop without a start, are ignored and do not overwrite shard 1', async () => {
  const { root, args, snapshot, run, write } = await setup(1);
  try {
    const base = { agent_type: 'tactical_contract_reviewer', session_id: 's', contract_snapshot: snapshot, recorded_at: '2026-01-01T00:00:09Z' };
    const events = [...run('a', 1, 'pass', '2026-01-01T00:00:01Z'),
      { ...base, event: 'SubagentStart', agent_id: 'd', denied: true }, { ...base, event: 'SubagentStop', agent_id: 'd', provenance_verified: true, result: '{"verdict":"incomplete","findings":[]}' },
      { ...base, event: 'SubagentStop', agent_id: 'orphan', provenance_verified: true, result: '{"verdict":"incomplete","findings":[]}' }];
    assert.equal(liveReviewerEvents(events).length, 2);
    await write(events);
    assert.deepEqual([...(await shardSettlement({ ...args, snapshot })).settled], [1]);
    const review = await tacticalContractReview(args);
    assert.notEqual(review.reason, 'INVALID', review.message);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('shardCount 1 with a settled result is denied by allShardsSettled', async () => {
  const { root, args, snapshot, run, write } = await setup(1);
  try {
    await write(run('a', 1, 'pass', '2026-01-01T00:00:01Z'));
    const { settled } = await shardSettlement({ ...args, snapshot });
    assert.equal(allShardsSettled({ settled, shardCount: 1, pending: new Map() }), true);
    assert.equal(allShardsSettled({ settled: new Set(), shardCount: 1, pending: new Map() }), false);
    assert.equal(allShardsSettled({ settled, shardCount: 1, pending: new Map([[1, {}]]) }), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a crashed claim is reclaimed once its claimers stopped or the claim is stale, never while live', async () => {
  const session = await mkdtemp(join(tmpdir(), 'reclaim-'));
  try {
    await mkdir(join(session, 'runtime/executions/e'), { recursive: true });
    const claim = (agentId) => claimReviewShard({ session, executionId: 'e', snapshot: 's', agentId, shardCount: 2 });
    assert.equal(await claim('a'), 1);
    assert.equal(await claim('b'), 2);
    assert.equal(await claim('x'), null);
    const stop = (id) => JSON.stringify({ event: 'SubagentStop', agent_type: 'tactical_contract_reviewer', agent_id: id, contract_snapshot: 's' });
    await writeFile(join(session, 'runtime/executions/e/subagents.jsonl'), `${stop('a')}\n`);
    assert.equal(await claim('c'), 1);
    assert.equal(await claim('d'), null);
    const dir = join(session, 'runtime/executions/e/review-shards/s');
    const old = new Date(Date.now() - 20 * 60 * 1000);
    for (const name of (await readdir(dir)).filter((n) => n.startsWith('2.'))) await utimes(join(dir, name), old, old);
    assert.equal(await claim('f'), 2);
    assert.equal(await claim('g'), null);
  } finally { await rm(session, { recursive: true, force: true }); }
});
