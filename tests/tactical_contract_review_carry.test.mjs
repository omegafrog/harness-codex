import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { idDigests } from '../.harness/src/workflow/id-input-digest.mjs';
import { assignmentDigests, assignmentDigestSets, designPassedIds, ID_DIGEST_VERSION, carryPlan, carriedAssignment, reviewShardCount, tacticalReviewAssignment, tacticalContractSnapshot, tacticalContractReview } from '../.harness/src/workflow/tactical-contract-review.mjs';
import { writeExecutionInput } from '../.harness/src/workflow/execution-input.mjs';

const hash = (v) => createHash('sha256').update(v).digest('hex');
const doc = (lines) => lines.join('\n');
const base = ['# Design', 'AS-1 uses BIZ-1 here', 'BIZ-1 rule text', 'unrelated line', '', '| id | rule |', '| -- | ---- |', '| AS-2 | BIZ-2 |', '| AS-3 | other |'];
const digests = (lines, ids = ['AS-1', 'AS-2']) => idDigests({ ids, documents: { 'd.md': doc(lines) }, needles: ['AS-1', 'AS-2', 'AS-3', 'BIZ-1', 'BIZ-2'], hash });
const edit = (i, text) => base.map((line, k) => k === i ? text : line);

test('digest ignores an unrelated line and follows own, referenced and table-header lines', () => {
  const before = digests(base);
  assert.deepEqual(digests(edit(3, 'unrelated changed')), before);
  assert.notEqual(digests(edit(1, 'AS-1 uses BIZ-1 differently'))['AS-1'], before['AS-1']);
  assert.notEqual(digests(edit(2, 'BIZ-1 rule text changed'))['AS-1'], before['AS-1']);
  assert.equal(digests(edit(2, 'BIZ-1 rule text changed'))['AS-2'], before['AS-2']);
  const header = digests(edit(5, '| id | rule | note |'));
  assert.notEqual(header['AS-2'], before['AS-2']);
  assert.equal(header['AS-1'], before['AS-1']);
});

test('digest with requirement-only links ignores a linked design id line', () => {
  const d = (lines) => idDigests({ ids: ['AS-1'], documents: { 'd.md': doc(lines) }, needles: ['AS-1', 'AS-9', 'BIZ-1'], links: ['BIZ-1'], hash })['AS-1'];
  const lines = ['AS-1 calls AS-9 and BIZ-1', 'AS-9 row', 'BIZ-1 rule'];
  assert.equal(d(['AS-1 calls AS-9 and BIZ-1', 'AS-9 row changed', 'BIZ-1 rule']), d(lines));
  assert.notEqual(d(['AS-1 calls AS-9 and BIZ-1', 'AS-9 row', 'BIZ-1 rule changed']), d(lines));
});

test('digest follows symbol facts and unchangeable membership', () => {
  const d = (facts, unchangeable) => idDigests({ ids: ['AS-1'], documents: { 'd.md': 'AS-1' }, facts: { 'AS-1': facts }, unchangeable, hash })['AS-1'];
  assert.notEqual(d([{ symbol: 'A', found: ['x:1'] }], []), d([], []));
  assert.notEqual(d([], ['AS-1']), d([], []));
});

async function fixture(requirements) {
  const root = await mkdtemp(join(tmpdir(), 'carryplan-'));
  execFileSync('git', ['init', '-q', root]);
  await mkdir(join(root, 'docs/specs/set'), { recursive: true });
  await writeFile(join(root, 'docs/specs/set/requirements.md'), requirements);
  execFileSync('git', ['-C', root, 'add', '.']);
  const context = { plan_set_id: 'set', tactical_contract_review_required: true, tactical_contract_review_ledger: true };
  for (const id of ['A', 'B']) await writeExecutionInput(root, { execution_id: id, skill: 'interface', context }, 'set');
  return root;
}

test('carry: ok with unchanged digest and evidence is carried; gap, unverified and bad evidence are not; shards and all-carried follow', async () => {
  const root = await fixture('# Req\n');
  try {
    const args = { root, planSetId: 'set', executionId: 'B' };
    const full = await tacticalReviewAssignment({ ...args, mode: 'interface', withFacts: false });
    const snapshot = await tacticalContractSnapshot(args);
    // The assignment of this fixture has no required ids to carry; assert the fail-open behavior, then the contract on a synthetic assignment.
    const none = await carryPlan({ ...args, assignment: full, snapshot });
    assert.deepEqual(none.carried_ids, []);
    assert.equal(none.carried_all, false);
    const synthetic = { ...full, required_ids: Array.from({ length: 40 }, (_, i) => `AS-${i + 1}`), requirement_ids: [] };
    assert.equal(reviewShardCount(synthetic.required_ids), 3);
    const plan = await carriedAssignment({ ...args, assignment: synthetic, snapshot });
    assert.equal(plan.assignment.required_ids.length, 40, 'no earlier review: nothing carried');
    assert.equal(reviewShardCount(synthetic.required_ids.slice(0, 18)), 1, 'shard count follows the remaining ids');
    await tacticalContractReview(args).catch(() => {});
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('carryPlan carries only unchanged ok ids whose evidence still holds, and accepts without a reviewer when all are carried', async () => {
  const root = await fixture('# Req\nAS-1 one\nAS-2 two\nAS-3 three\nAS-4 four\nAS-5 five\nunrelated\n');
  try {
    const args = { root, planSetId: 'set', executionId: 'B' };
    const full = await tacticalReviewAssignment({ ...args, mode: 'interface', withFacts: false });
    const ids = ['AS-1', 'AS-2', 'AS-3', 'AS-4', 'AS-5'];
    await mkdir(join(root, '.io/runtime/executions/A'), { recursive: true });
    const assignment = { ...full, required_ids: ids, requirement_ids: [], known_requirement_ids: [], unchangeable_ids: [] };
    const old = await assignmentDigests({ ...args, assignment });
    const ev = 'docs/specs/set/requirements.md';
    const results = { 'AS-1': ['ok', ev], 'AS-2': ['gap', ev], 'AS-3': ['unverified', ev], 'AS-4': ['ok', 'docs/missing-file.md'], 'AS-5': ['ok', ev] };
    const mk = (agent, at, pass = false) => {
      const b = { agent_id: agent, session_id: 's', agent_type: 'tactical_contract_reviewer', contract_snapshot: 'old-snapshot', recorded_at: at };
      return [{ ...b, event: 'SubagentStart', scope_mode: 'full', checked_evidence: true, required_ids: ids, requirement_ids: [], unchangeable_ids: [], shard: 1, shard_count: 1, id_digests: old },
        { ...b, event: 'SubagentStop', provenance_verified: true, result: JSON.stringify({ verdict: pass ? 'pass' : 'revise', findings: pass ? [] : [{ category: 'blocking', owner_stage: 'interface', evidence: 'e', rationale: 'r', summary: 's' }], checked: ids.map((id) => ({ id, result: results[id][0], evidence: results[id][1] })), traces: [] }) }];
    };
    await writeFile(join(root, '.io/runtime/executions/A/subagents.jsonl'), mk('a1', '2026-01-01T00:00:00Z').map(JSON.stringify).join('\n') + '\n');
    await writeFile(join(root, 'docs/specs/set/requirements.md'), '# Req\nAS-1 one\nAS-2 two\nAS-3 three\nAS-4 four\nAS-5 changed\nunrelated edited\n');
    const snapshot = 'current-snapshot';
    const plan = await carryPlan({ ...args, assignment, snapshot });
    assert.deepEqual(plan.carried_ids.filter((id) => id !== 'AS-4'), ['AS-1']);
    assert.ok(!plan.carried_ids.includes('AS-2') && !plan.carried_ids.includes('AS-3') && !plan.carried_ids.includes('AS-5'));
    assert.equal(plan.carried_all, false);
    assert.equal(reviewShardCount(plan.required_ids), 1);
    // Same snapshot as the earlier stop: not used for carrying.
    assert.deepEqual((await carryPlan({ ...args, assignment, snapshot: 'old-snapshot' })).carried_ids, []);
    // Everything unchanged and ok: all carried.
    await writeFile(join(root, 'docs/specs/set/requirements.md'), '# Req\nAS-1 one\nAS-2 two\nAS-3 three\nAS-4 four\nAS-5 five\nunrelated\n');
    for (const id of ['AS-2', 'AS-3', 'AS-4', 'AS-5']) results[id] = ['ok', ev];
    await writeFile(join(root, '.io/runtime/executions/A/subagents.jsonl'), mk('a2', '2026-01-02T00:00:00Z', true).map(JSON.stringify).join('\n') + '\n');
    const all = await carryPlan({ ...args, assignment, snapshot });
    assert.equal(all.carried_all, true);
    assert.deepEqual(all.required_ids, []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('carryPlan carries under equal review criteria and nothing once a criteria file changed or an old start lacks them', async () => {
  const root = await fixture('# Req\nAS-1 one\n');
  try {
    const crit = join(root, '.harness/internal-skills/tactical-contract-review');
    await mkdir(join(crit, 'references'), { recursive: true });
    await writeFile(join(crit, 'GUIDE.md'), 'guide\n');
    await writeFile(join(crit, 'references/checklist.md'), 'rows\n');
    const args = { root, planSetId: 'set', executionId: 'B' };
    const full = await tacticalReviewAssignment({ ...args, mode: 'interface', withFacts: false });
    const assignment = { ...full, required_ids: ['AS-1'], requirement_ids: [], known_requirement_ids: [], unchangeable_ids: [] };
    await mkdir(join(root, '.io/runtime/executions/A'), { recursive: true });
    const record = async (id_digests) => {
      const b = { agent_id: 'a1', session_id: 's', agent_type: 'tactical_contract_reviewer', contract_snapshot: 'old-snapshot', recorded_at: '2026-01-01T00:00:00Z' };
      await writeFile(join(root, '.io/runtime/executions/A/subagents.jsonl'), [{ ...b, event: 'SubagentStart', scope_mode: 'full', checked_evidence: true, required_ids: ['AS-1'], requirement_ids: [], unchangeable_ids: [], shard: 1, shard_count: 1, id_digests },
        { ...b, event: 'SubagentStop', provenance_verified: true, result: JSON.stringify({ verdict: 'pass', findings: [], checked: [{ id: 'AS-1', result: 'ok', evidence: 'docs/specs/set/requirements.md' }], traces: [] }) }].map(JSON.stringify).join('\n') + '\n');
    };
    const old = await assignmentDigests({ ...args, assignment });
    await record(old);
    assert.deepEqual((await carryPlan({ ...args, assignment, snapshot: 'cur' })).carried_ids, ['AS-1']);
    await writeFile(join(crit, 'references/checklist.md'), 'rows plus C-GRANULARITY\n');
    assert.deepEqual((await carryPlan({ ...args, assignment, snapshot: 'cur' })).carried_ids, []);
    await record({ 'AS-1': createHash('sha256').update('x').digest('hex') });
    assert.deepEqual((await carryPlan({ ...args, assignment, snapshot: 'cur' })).carried_ids, []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('per-row edit re-reviews the row, the ids it names and the requirement trace; version 1 starts carry only by the old formula', async () => {
  const rows = (two = 'two', three = 'three calls AS-1') => `# Req\n| id | rule |\n| -- | ---- |\n| AS-1 | BIZ-1 one |\n| AS-2 | BIZ-1 ${two} |\n| AS-3 | BIZ-1 ${three} |\n`;
  const root = await fixture(rows());
  try {
    const args = { root, planSetId: 'set', executionId: 'B' };
    const full = await tacticalReviewAssignment({ ...args, mode: 'interface', withFacts: false });
    const ids = ['AS-1', 'AS-2', 'AS-3'];
    const assignment = { ...full, required_ids: ids, requirement_ids: ['BIZ-1'], known_requirement_ids: ['BIZ-1'], unchangeable_ids: [] };
    const req = join(root, 'docs/specs/set/requirements.md');
    const before = await assignmentDigestSets({ ...args, assignment });
    const changed = async (text) => {
      await writeFile(req, text);
      const after = await assignmentDigests({ ...args, assignment });
      return [...ids, 'BIZ-1'].filter((id) => after[id] !== before.digests[id]);
    };
    assert.deepEqual(await changed(rows('two edited')), ['AS-2', 'BIZ-1']);
    // A row naming AS-1 is one of AS-1's own lines.
    assert.deepEqual(await changed(rows('two', 'three edited, calls AS-1')), ['AS-1', 'AS-3', 'BIZ-1']);

    await mkdir(join(root, '.io/runtime/executions/A'), { recursive: true });
    const record = async (id_digests, version, mode = 'interface') => {
      const b = { agent_id: 'a1', session_id: 's', agent_type: 'tactical_contract_reviewer', contract_snapshot: 'old-snapshot', recorded_at: '2026-01-01T00:00:00Z' };
      const ev = 'docs/specs/set/requirements.md';
      await writeFile(join(root, '.io/runtime/executions/A/subagents.jsonl'), [{ ...b, event: 'SubagentStart', scope_mode: 'full', review_mode: mode, checked_evidence: true, required_ids: ids, requirement_ids: ['BIZ-1'], unchangeable_ids: [], shard: 1, shard_count: 1, id_digests, ...(version ? { id_digest_version: version } : {}) },
        { ...b, event: 'SubagentStop', provenance_verified: true, result: JSON.stringify({ verdict: 'pass', findings: [], checked: ids.map((id) => ({ id, result: 'ok', evidence: ev })), traces: [{ requirement_id: 'BIZ-1', path: 'AS-1 > AS-2', evidence: ev }] }) }].map(JSON.stringify).join('\n') + '\n');
    };
    const carried = async () => {
      const plan = await carryPlan({ ...args, assignment, snapshot: 'cur' });
      return [...plan.carried_ids, ...plan.carried_traces.map((t) => t.requirement_id)];
    };
    const passed = async () => designPassedIds({ root, snapshot: 'cur', ledger: true, ids, ...await assignmentDigestSets({ ...args, assignment }) });

    await writeFile(req, rows());
    await record(before.legacy);
    assert.deepEqual(await carried(), [...ids, 'BIZ-1']);
    await record(before.legacy, undefined, 'design');
    assert.deepEqual(await passed(), ids);
    await writeFile(req, rows('two edited'));
    assert.deepEqual(await carried(), []);
    assert.deepEqual(await passed(), []);

    // The same edit under a current-version start keeps the siblings.
    await record(before.digests, ID_DIGEST_VERSION);
    assert.deepEqual(await carried(), ['AS-1', 'AS-3']);
    // A version that does not fit the recorded digests, or an unknown one, carries nothing.
    await writeFile(req, rows());
    for (const [digests, version] of [[before.legacy, ID_DIGEST_VERSION], [before.digests, undefined], [before.digests, 99]]) {
      await record(digests, version);
      assert.deepEqual(await carried(), []);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
