import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { tacticalContractSnapshot, tacticalReviewAssignmentText, reviewerSendBack, unverifiedSendBack, unverifiedReadList, checkReview } from '../.harness/src/workflow/tactical-contract-review.mjs';
import { writeExecutionInput } from '../.harness/src/workflow/execution-input.mjs';

const assignment = {
  scope: {}, documents: { d: 'docs/d.md' }, required_ids: ['AS-13', 'AS-23'], requirement_ids: [], output_contract: 'X', unchangeable_ids: [],
  locations: [{ path: 'docs/d.md', ranges: [{ from: 10, to: 12, ids: ['AS-13'] }, { from: 30, to: 31, ids: ['AS-23'] }] }],
  caller_locations: { 'AS-13': [{ path: 'docs/d.md', line: 40, caller_id: 'AS-02' }] },
  symbol_facts: [{ id: 'AS-23', symbol: 'SomePort', found: ['src/a.py:3'] }],
};

test('an unverified AS entry needs no procedure records', () => {
  const start = { agent_id: 'f', session_id: 's', contract_snapshot: 'x', scope_mode: 'full', required_ids: ['AS-13'], requirement_ids: [], unchangeable_ids: [], checked_evidence: true, checked_paths: true, checked_procedures: 2, caller_labels: { 'AS-13': ['D1:40 AS-02'] }, symbol_found: {} };
  const stop = { session_id: 's', provenance_verified: true, result: JSON.stringify({ verdict: 'pass', findings: [], checked: [{ id: 'AS-13', result: 'unverified', paths: [], evidence: 'not reached' }], traces: [] }) };
  const out = checkReview({ start, stop, ledger: true, mode: 'interface' });
  assert.doesNotMatch(String(out.problem), /flow|state|failures|existing|calls/);
});

test('the send-back lists read locations for unverified ids, not format fields', () => {
  const text = unverifiedSendBack({ assignment, ids: ['AS-13', 'AS-23'] });
  assert.match(text, /AS-13: design rows docs\/d\.md:10-12; caller rows docs\/d\.md:40 \(AS-02\)/);
  assert.match(text, /AS-23: design rows docs\/d\.md:30-31; code src\/a\.py:3/);
  assert.doesNotMatch(text, /flow|records/);
  assert.equal(unverifiedReadList(assignment, ['AS-99'])[0].startsWith('AS-99:'), true);
});

test('reviewerSendBack reads the saved shard assignment for unverified ids', async () => {
  const root = await mkdtemp(join(tmpdir(), 'unverified-sb-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await mkdir(join(root, 'docs/specs/set'), { recursive: true });
    await writeFile(join(root, 'docs/specs/set/requirements.md'), 'req');
    execFileSync('git', ['-C', root, 'add', '.']);
    await writeExecutionInput(root, { execution_id: 'data', skill: 'interface', context: { plan_set_id: 'set', tactical_contract_review_required: true, tactical_contract_review_ledger: true } }, 'set');
    const hash = await tacticalContractSnapshot({ root, planSetId: 'set', executionId: 'data' });
    await mkdir(join(root, '.io/runtime/executions/data'), { recursive: true });
    await writeFile(join(root, '.io/runtime/executions/data/tactical-review-assignment-2.json'), JSON.stringify(assignment));
    const start = { event: 'SubagentStart', agent_id: 'f', session_id: 's', agent_type: 'tactical_contract_reviewer', contract_snapshot: hash, scope_mode: 'full', required_ids: ['AS-13'], requirement_ids: [], unchangeable_ids: [], checked_evidence: true, checked_paths: true, checked_procedures: 2, shard: 2, caller_labels: {}, symbol_found: {} };
    const stop = { event: 'SubagentStop', agent_id: 'f', session_id: 's', agent_type: 'tactical_contract_reviewer', contract_snapshot: hash, provenance_verified: true, result: JSON.stringify({ verdict: 'pass', findings: [], checked: [{ id: 'AS-13', result: 'unverified', paths: [], evidence: 'x' }], traces: [] }) };
    await writeFile(join(root, '.io/runtime/executions/data/subagents.jsonl'), `${JSON.stringify(start)}\n${JSON.stringify(stop)}\n`);
    const sb = await reviewerSendBack({ root, executionId: 'data', start, stop });
    assert.match(String(sb), /AS-13: design rows docs\/d\.md:10-12/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the assignment text puts assigned ids and their places before the scope', () => {
  const text = tacticalReviewAssignmentText({ ...assignment, scope: { mode: 'design', reopen_gap: 'GAP-TEXT' } }, 'p');
  assert.ok(text.indexOf('Your assigned ids') < text.indexOf('GAP-TEXT'));
  assert.match(text, /Your assigned ids \(judge every one[^)]*\): AS-13, AS-23\n/);
  assert.doesNotMatch(text, /design rows/);
});

test('unverifiedReadList makes paths relative, dedupes and caps each category', () => {
  const ranges = Array.from({ length: 6 }, (_, i) => ({ from: i + 1, to: i + 2, ids: ['AS-01'] }));
  const a = { locations: [{ path: '/w/tree/docs/d.md', ranges: [...ranges, ranges[0]] }], caller_locations: {}, symbol_facts: [] };
  const [line] = unverifiedReadList(a, ['AS-01']);
  assert.equal(line, 'AS-01: design rows docs/d.md:1-2, docs/d.md:2-3, docs/d.md:3-4, docs/d.md:4-5 (+2 more)');
});

