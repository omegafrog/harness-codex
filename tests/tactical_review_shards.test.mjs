import { checklistBlock } from '../.harness/src/workflow/stage-references.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { claimReviewShard, shardAssignment, unverifiedShards, tacticalReviewAssignment, reviewShardCount, reviewShardSlice, tacticalContractReview, tacticalContractSnapshot, tacticalContractFindings, tacticalReviewAssignmentText } from '../.harness/src/workflow/tactical-contract-review.mjs';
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

test('claims give distinct shards and a full set is denied instead of re-handing a shard', async () => {
  const session = await mkdtemp(join(tmpdir(), 'claims-'));
  try {
    const claim = (agentId) => claimReviewShard({ session, executionId: 'e', snapshot: 'snap', agentId, shardCount: 4 });
    const got = await Promise.all(['a', 'b', 'c', 'd'].map(claim));
    assert.deepEqual([...got].sort(), [1, 2, 3, 4]);
    const owner = Object.fromEntries(['a', 'b', 'c', 'd'].map((id, i) => [got[i], id]));
    await mkdir(join(session, 'runtime/executions/e'), { recursive: true });
    const stop = (k, at) => ({ event: 'SubagentStop', agent_type: 'tactical_contract_reviewer', agent_id: owner[k], contract_snapshot: 'snap', result: '{}', recorded_at: at });
    await writeFile(join(session, 'runtime/executions/e/subagents.jsonl'), [1, 2, 4].map((k) => JSON.stringify(stop(k, '2026-01-01'))).join('\n') + '\n');
    assert.equal(await claimReviewShard({ session, executionId: 'e', snapshot: 'snap', agentId: 'e', shardCount: 4, done: [1, 2, 4] }), null);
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
    assert.equal(missing.unfinished, true, 'a review with shards missing is unfinished, so a stage cannot return a gap from it');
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

test('unverified ids give INCOMPLETE, a narrowed re-claim gets only them, and the merged shard passes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'unverified-gate-'));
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
    const evidence = 'docs/specs/set/requirements.md';
    const entry = (id, result) => ({ id, result, evidence });
    const finding = { category: 'blocking', owner_stage: 'tactical-design', summary: 'real gap', evidence: 'e', rationale: 'r' };
    const run = (agent, { required, checked, verdict = 'pass', findings = [], narrowed = false }) => {
      const base = { agent_id: agent, session_id: 's', agent_type: 'tactical_contract_reviewer', contract_snapshot: hash };
      return [{ ...base, event: 'SubagentStart', scope_mode: 'full', checked_evidence: true, required_ids: required, requirement_ids: [], unchangeable_ids: [], shard: 1, shard_count: 1, ...(narrowed ? { narrowed: true } : {}) },
        { ...base, event: 'SubagentStop', provenance_verified: true, result: JSON.stringify({ verdict, findings, checked, traces: [] }) }];
    };
    const write = (events) => writeFile(path, events.map(JSON.stringify).join('\n') + '\n');
    const first = run('a1', { required: ['AS-1', 'AS-2'], checked: [entry('AS-1', 'ok'), entry('AS-2', 'unverified')] });
    await write(first);
    const incomplete = await tacticalContractReview(args);
    assert.equal(incomplete.reason, 'INCOMPLETE');
    assert.equal(incomplete.unfinished, true);
    assert.match(incomplete.message, /AS-2/);
    assert.doesNotMatch(incomplete.message, /AS-1/);
    // A revise finding does not hide the unfinished ids.
    const withGap = run('a1', { required: ['AS-1', 'AS-2'], checked: [entry('AS-1', 'gap'), entry('AS-2', 'unverified')], verdict: 'revise', findings: [finding] });
    await write(withGap);
    assert.equal((await tacticalContractReview(args)).reason, 'INCOMPLETE');
    // The narrowed re-claim is asked only for the unverified id.
    const pending = await unverifiedShards({ ...args, snapshot: hash });
    assert.deepEqual([...pending], [[1, { ids: ['AS-2'], attempt: 1 }]]);
    const assignment = await shardAssignment({ root, assignment: { required_ids: ['AS-1', 'AS-2'], requirement_ids: ['BIZ-1'], unchangeable_ids: [], scope: {} }, only: pending.get(1).ids });
    assert.deepEqual(assignment.required_ids, ['AS-2']);
    assert.deepEqual(assignment.requirement_ids, []);
    assert.equal(assignment.narrowed, true);
    assert.equal(assignment.locations, undefined);
    await write([...first, ...run('a2', { required: ['AS-2'], checked: [entry('AS-2', 'ok')], narrowed: true })]);
    assert.equal((await tacticalContractReview(args)).reason, 'PASS');
    await write([...withGap, ...run('a2', { required: ['AS-2'], checked: [entry('AS-2', 'ok')], narrowed: true })]);
    const revised = await tacticalContractReview(args);
    assert.equal(revised.reason, 'REVISE');
    assert.deepEqual(revised.findings.map((f) => f.summary), ['real gap']);
    // Three unverified attempts for the same id become a gap with a needs_verification finding.
    const stuck = [...first, ...run('a2', { required: ['AS-2'], checked: [entry('AS-2', 'unverified')], narrowed: true })];
    await write(stuck);
    assert.equal((await tacticalContractReview(args)).reason, 'INCOMPLETE');
    await write([...stuck, ...run('a3', { required: ['AS-2'], checked: [entry('AS-2', 'unverified')], narrowed: true })]);
    const capped = await tacticalContractReview(args);
    assert.equal(capped.reason, 'REVISE');
    assert.equal(capped.findings[0].category, 'needs_verification');
    assert.equal(capped.findings[0].owner_stage, 'interface');
    assert.match(capped.findings[0].summary, /AS-2/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a reopened execution gets a full review with the upstream gap as a previous finding', async () => {
  const root = await mkdtemp(join(tmpdir(), 'reopen-scope-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await mkdir(join(root, 'docs/specs/set'), { recursive: true });
    await writeFile(join(root, 'docs/specs/set/requirements.md'), 'req');
    await writeFile(join(root, 'docs/specs/set/tactical-design.md'), '# design');
    execFileSync('git', ['-C', root, 'add', '.']);
    await mkdir(join(root, '.io/runtime/executions/blocked'), { recursive: true });
    await writeFile(join(root, '.io/runtime/executions/blocked/result.json'), JSON.stringify({ dependency_gap: 'AS-9 has no provider' }));
    await writeExecutionInput(root, { execution_id: 'design', skill: 'tactical-design', input_refs: [{ base: 'session', path: 'runtime/executions/blocked/result.json', kind: 'dependency_gap_result' }], context: { plan_set_id: 'set', reopen: { reason: 'dependency_gap', owner_stage: 'tactical-design', blocked_stage: 'interface' } } }, 'set');
    const assignment = await tacticalReviewAssignment({ root, planSetId: 'set', executionId: 'design', mode: 'design', withFacts: false });
    assert.equal(assignment.scope.review_mode, 'full');
    assert.deepEqual(assignment.scope.previous_findings, [{ owner_stage: 'tactical-design', gap: 'AS-9 has no provider' }]);
    assert.ok(assignment.required_ids.includes('P1'));
    assert.deepEqual(assignment.unchangeable_ids, []);
    // A relaunch of the reopened stage keeps only the dependency_gap_result ref; it is still a reopen.
    await writeExecutionInput(root, { execution_id: 'design2', skill: 'tactical-design', input_refs: [{ base: 'session', path: 'runtime/executions/blocked/result.json', kind: 'dependency_gap_result' }], context: { plan_set_id: 'set' } }, 'set');
    const relaunch = await tacticalReviewAssignment({ root, planSetId: 'set', executionId: 'design2', mode: 'design', withFacts: false });
    assert.equal(relaunch.scope.review_mode, 'full');
    assert.ok(relaunch.required_ids.includes('P1'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a shard assignment lists the line ranges of its ids in the documents', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'review-locations-'));
  try {
    const file = join(dir, 'tactical-design.md');
    await writeFile(file, '# T\n## A\n| AS | x |\n|---|---|\n| AS-1 | y |\n## B\nother\n');
    const documents = { 'docs/specs/s/tactical-design.md': file };
    const assignment = await shardAssignment({ root: dir, assignment: { documents, required_ids: ['AS-1'], requirement_ids: [], unchangeable_ids: [], scope: {} } });
    assert.deepEqual(assignment.locations, [{ path: file, ranges: [{ from: 2, to: 5, heading: 'A', ids: ['AS-1'] }] }]);
    assert.match(tacticalReviewAssignmentText({ ...assignment, output_contract: '' }, 'p'), /Read only these line ranges[\s\S]*2-5/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a callee shard carries caller rows from other shards, capped, and C-CALL appears in text and checklist', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'review-callers-'));
  try {
    const file = join(dir, 'tactical-design.md');
    const callers = Array.from({ length: 12 }, (_, i) => `| AS-${20 + i} | RunStartApplicationService.start | passes searchDocumentIds to RulebookSearchEvaluationApplicationService.searchForEvaluation |`);
    await writeFile(file, ['# T', '| AS-14 | RulebookSearchEvaluationApplicationService.searchForEvaluation | allowedDocuments |', ...callers, ''].join('\n'));
    const ids = ['AS-14', ...callers.map((_, i) => `AS-${20 + i}`)];
    const a = await shardAssignment({ root: dir, assignment: { documents: { d: file }, required_ids: ids, requirement_ids: [], unchangeable_ids: [], scope: {} }, shard: 1, shardCount: 1 });
    assert.equal(a.caller_locations['AS-14'].length, 8);
    assert.deepEqual(a.caller_locations['AS-14'][0], { path: file, line: 3, caller_id: 'AS-20' });
    assert.equal(a.caller_locations['AS-20'], undefined);
    assert.match(tacticalReviewAssignmentText({ ...a, output_contract: '' }, 'p'), /caller_locations[\s\S]*C-CALL[\s\S]*AS-14: flow, state, failures; calls D1:3 AS-20/);
    assert.ok(checklistBlock(process.cwd(), 'tactical-design').some((l) => l.startsWith('- C-CALL:')));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a port row calling the bare distinctive method survives the cap over rows that only mention the id', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'review-bridge-'));
  try {
    const file = join(dir, 'tactical-design.md');
    const noise = Array.from({ length: 10 }, (_, i) => `| AS-${30 + i} | Other.thing | after AS-14 completes |`);
    await writeFile(file, ['# T', '| AS-14 | RulebookSearchEvaluationApplicationService.searchForEvaluation | allowedDocuments |', ...noise, '| SearchPort | searchForEvaluation(question, mode, searchDocumentIds) |', ''].join('\n'));
    const a = await shardAssignment({ root: dir, assignment: { documents: { d: file }, required_ids: ['AS-14'], requirement_ids: [], unchangeable_ids: [], scope: {} } });
    const list = a.caller_locations['AS-14'];
    assert.equal(list.length, 8);
    assert.deepEqual(list[0], { path: file, line: 13, caller_id: 'SearchPort' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
