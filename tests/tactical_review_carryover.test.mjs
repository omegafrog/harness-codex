import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { claimReviewShard } from '../.harness/src/workflow/tactical-contract-review.mjs';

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

test('claimReviewShard denies a further reviewer when every bundle has a live reviewer or a settled result, and re-hands a bundle whose reviewer stopped without a valid result', async () => {
  const session = await mkdtemp(join(tmpdir(), 'bundles-'));
  try {
    const claim = (agentId, done = new Set([1])) => claimReviewShard({ session, executionId: 'e', snapshot: 's', agentId, shardCount: 3, done, second: [], prefer: [] });
    assert.equal(await claim('a'), 2);
    assert.equal(await claim('b'), 3);
    assert.equal(await claim('c'), null, 'bundle 1 is settled and 2 and 3 have live reviewers: no duplicate bundle');
    await mkdir(join(session, 'runtime/executions/e'), { recursive: true });
    await writeFile(join(session, 'runtime/executions/e/subagents.jsonl'), `${JSON.stringify({ event: 'SubagentStop', agent_type: 'tactical_contract_reviewer', agent_id: 'a' })}\n`);
    assert.equal(await claim('d'), 2, 'the bundle whose reviewer stopped without a valid result is handed out again');
    assert.equal(await claim('e'), null);
  } finally { await rm(session, { recursive: true, force: true }); }
});
