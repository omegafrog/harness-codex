import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { conflictShapeProblem, decideSweep, designConsistencySweep, normalizeQuoteText, parseSweepOutput, sweepReviseInstruction, verifyConflicts } from '../.harness/src/workflow/design-consistency-sweep.mjs';
import { tacticalSubmissionGate } from '../.harness/src/workflow/tactical-submission-gate.mjs';
import { recordTacticalContractSnapshot, tacticalContractSnapshot } from '../.harness/src/workflow/tactical-contract-review.mjs';
import { sessionOutputPath } from '../.harness/src/workflow/session-output.mjs';

const API = 'docs/implementation/set/api.md';
const DATA = 'docs/implementation/set/data.md';
const documents = { [API]: 'Order list uses the\n   cursor paging.\nStorage is Postgres.', [DATA]: 'Orders table has a cursor column.' };
const statement = (over = {}) => ({ path: API, owner_stage: 'tactical-api', ref: 'API 3', quote: 'Order list uses the cursor paging.', ...over });
const conflict = (over = {}) => ({ id: 'c1', kind: 'contradiction', statements: [statement()], recorded_decision: 'Use cursor paging everywhere.', user_decision_needed: false, options: [{ label: 'cursor', effect: 'keep' }], ...over });

test('whole-output parsing accepts only the exact conflicts object', () => {
  assert.deepEqual(parseSweepOutput('{"conflicts":[]}'), { ok: true, conflicts: [] });
  assert.equal(parseSweepOutput('{"conflicts":[],"extra":1}').reason, 'INVALID');
  assert.equal(parseSweepOutput('{"conflicts":{}}').reason, 'INVALID');
  assert.equal(parseSweepOutput('not json').reason, 'INVALID');
});

test('a conflict must have the exact shape and a known kind', () => {
  assert.equal(conflictShapeProblem(conflict()), null);
  assert.equal(conflictShapeProblem(conflict({ kind: 'opinion' })), 'MALFORMED');
  assert.equal(conflictShapeProblem(conflict({ statements: [] })), 'MALFORMED');
  assert.equal(conflictShapeProblem(conflict({ user_decision_needed: 'no' })), 'MALFORMED');
  assert.equal(conflictShapeProblem(conflict({ options: [{ label: 'a' }] })), 'MALFORMED');
});

test('a quote matches the document when only whitespace differs', () => {
  assert.equal(normalizeQuoteText('a \n\t b'), 'a b');
  const { conflicts, dropped } = verifyConflicts([conflict()], documents);
  assert.equal(conflicts.length, 1, 'the quote spans a newline and extra spaces in the document');
  assert.equal(dropped.length, 0);
});

test('a conflict whose quote is not in the document is dropped and counted', () => {
  const fabricated = conflict({ id: 'c2', statements: [statement({ quote: 'Order list uses offset paging.' })] });
  const { conflicts, dropped } = verifyConflicts([conflict(), fabricated], documents);
  assert.deepEqual(conflicts.map((c) => c.id), ['c1']);
  assert.deepEqual(dropped, [{ id: 'c2', reason: 'QUOTE_NOT_FOUND' }]);
});

test('an unknown owner stage, a path outside the design documents, and a missing document are each dropped', () => {
  const unknownOwner = conflict({ id: 'o', statements: [statement({ owner_stage: 'made-up-stage' })] });
  const escape = conflict({ id: 'p', statements: [statement({ path: 'docs/../secret.md' })] });
  const sourcePath = conflict({ id: 's', statements: [statement({ path: 'src/app.js' })] });
  const absent = conflict({ id: 'm', statements: [statement({ path: 'docs/implementation/set/ui-handoff.md', quote: 'x' })] });
  const { conflicts, dropped } = verifyConflicts([unknownOwner, escape, sourcePath, absent], documents);
  assert.equal(conflicts.length, 0);
  assert.deepEqual(dropped.map((d) => d.reason), ['UNKNOWN_OWNER_STAGE', 'PATH_NOT_DESIGN_DOCUMENT', 'PATH_NOT_DESIGN_DOCUMENT', 'DOCUMENT_MISSING']);
});

test('a second statement that fails drops the whole conflict', () => {
  const mixed = conflict({ id: 'x', statements: [statement(), statement({ path: DATA, owner_stage: 'tactical-data', quote: 'Orders table has a offset column.' })] });
  assert.deepEqual(verifyConflicts([mixed], documents).dropped, [{ id: 'x', reason: 'QUOTE_NOT_FOUND' }]);
});

test('decisions: no conflicts passes, recorded decisions revise, undecided or a second round asks the user', () => {
  assert.equal(decideSweep({ conflicts: [], rounds: 1 }).decision, 'pass');
  assert.equal(decideSweep({ conflicts: [conflict()], rounds: 1 }).decision, 'revise');
  assert.equal(decideSweep({ conflicts: [conflict({ recorded_decision: null, user_decision_needed: true })], rounds: 1 }).decision, 'user_decision');
  assert.equal(decideSweep({ conflicts: [conflict()], rounds: 2 }).decision, 'user_decision', 'round two with conflicts goes to the user');
});

async function fixture(conflicts, planSetId = 'set') {
  const root = await mkdtemp(join(tmpdir(), 'design-sweep-'));
  execFileSync('git', ['init', '-q', root]);
  await mkdir(join(root, 'docs/implementation/set'), { recursive: true });
  await writeFile(join(root, API), documents[API]);
  await writeFile(join(root, DATA), documents[DATA]);
  await writeFile(join(root, 'source.js'), 'one');
  const snapshot = await tacticalContractSnapshot({ root, planSetId, executionId: null });
  const path = sessionOutputPath(root, 'runtime/executions/data/subagents.jsonl');
  const base = { session_id: 'session', agent_id: 'fresh', agent_type: 'design_consistency_reviewer', contract_snapshot: snapshot };
  const events = [
    { ...base, event: 'SubagentStart' },
    { ...base, event: 'SubagentStop', provenance_verified: true, result: JSON.stringify({ conflicts }) },
  ];
  await writeFile(path, events.map(JSON.stringify).join('\n') + '\n');
  return { root, args: { root, planSetId, executionId: 'data', draft: false } };
}

test('the sweep reviewer is dispatched only documents that exist', async () => {
  const { tacticalContractReviewDocuments } = await import('../.harness/src/workflow/tactical-contract-review.mjs');
  const { root, args } = await fixture([]);
  try {
    assert.deepEqual(Object.keys(await tacticalContractReviewDocuments({ ...args, executionId: 'data' })), [API, DATA]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('an end-to-end sweep records one batched revision, then asks the user in round two, and resets on pass', async () => {
  const { root, args } = await fixture([conflict()]);
  try {
    const first = await designConsistencySweep(args);
    assert.equal(first.reason, 'REVISE');
    assert.equal(first.conflicts.length, 1);
    const second = await designConsistencySweep(args);
    assert.equal(second.reason, 'USER_DECISION_REQUIRED', 'round two still has a conflict');
    assert.equal(JSON.parse(await readFile(sessionOutputPath(root, 'runtime/orchestrator/design-sweep.json', { create: false }), 'utf8')).rounds, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a sweep whose every conflict is dropped passes and records the drop count', async () => {
  const fabricated = conflict({ id: 'bad', statements: [statement({ quote: 'Not in the document at all.' })] });
  const { root, args } = await fixture([fabricated]);
  try {
    const result = await designConsistencySweep(args);
    assert.equal(result.reason, 'PASS');
    assert.deepEqual(result.dropped, [{ id: 'bad', reason: 'QUOTE_NOT_FOUND' }]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a reviewer output that is not exactly the conflicts object is refused as INVALID', async () => {
  const { root, args } = await fixture([]);
  try {
    const path = sessionOutputPath(root, 'runtime/executions/data/subagents.jsonl');
    const stop = JSON.parse((await readFile(path, 'utf8')).split('\n')[1]);
    stop.result = JSON.stringify({ verdict: 'pass', findings: [] });
    const start = JSON.parse((await readFile(path, 'utf8')).split('\n')[0]);
    await writeFile(path, [start, stop].map(JSON.stringify).join('\n') + '\n');
    assert.equal((await designConsistencySweep(args)).reason, 'INVALID');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a stale sweep review names the changed source and stage documents', async () => {
  const { root, args } = await fixture([]);
  try {
    const snapshot = await recordTacticalContractSnapshot({ root, planSetId: 'set', executionId: 'data' });
    const base = { session_id: 'session', agent_id: 'fresh', agent_type: 'design_consistency_reviewer', contract_snapshot: snapshot };
    await writeFile(sessionOutputPath(root, 'runtime/executions/data/subagents.jsonl'), [{ ...base, event: 'SubagentStart' }, { ...base, event: 'SubagentStop', provenance_verified: true, result: JSON.stringify({ conflicts: [] }) }].map(JSON.stringify).join('\n') + '\n');
    await writeFile(join(root, API), 'changed');
    await writeFile(join(root, 'source.js'), 'two');
    const result = await designConsistencySweep(args);
    assert.equal(result.reason, 'STALE');
    assert.match(result.message, /Changed paths - source: source\.js; other stage documents: docs\/implementation\/set\/api\.md\./);
  } finally { await rm(root, { recursive: true, force: true }); }
});

const BRIEF = '.io/session-1/frontend-design.md';
const briefStatement = (over = {}) => ({ path: BRIEF, owner_stage: 'tactical-ui', ref: 'screen 2', quote: 'Shows the allowed document scope.', ...over });

test('a brief statement is kept only for an explicitly passed brief path and a verbatim quote', () => {
  const texts = { ...documents, [BRIEF]: 'Detail screen.\nShows the allowed   document scope.' };
  const run = (statements, briefPaths = [BRIEF]) => verifyConflicts([conflict({ statements })], texts, { briefPaths });
  assert.equal(run([briefStatement(), statement()]).conflicts.length, 1);
  assert.equal(run([briefStatement({ path: '.io/other/frontend-design.md' })], [BRIEF]).dropped[0].reason, 'PATH_NOT_DESIGN_DOCUMENT');
  assert.equal(run([briefStatement()], []).dropped[0].reason, 'PATH_NOT_DESIGN_DOCUMENT');
  assert.equal(run([briefStatement({ quote: 'Shows the public facts.' })]).dropped[0].reason, 'QUOTE_NOT_FOUND');
});

test('an end-to-end sweep reads the brief named by the execution input', async () => {
  const { writeExecutionInput } = await import('../.harness/src/workflow/execution-input.mjs');
  const { root, args } = await fixture([]);
  try {
    const session = join(root, '.io/session-1');
    await mkdir(session, { recursive: true });
    await writeFile(join(session, 'frontend-design.md'), 'Detail screen.\nShows the allowed document scope.');
    await writeExecutionInput(root, { skill: 'interface', execution_id: 'data', session_directory: session, input_refs: [{ kind: 'frontend_design_brief', base: 'session', path: 'frontend-design.md' }] }, 'set');
    const path = sessionOutputPath(root, 'runtime/executions/data/subagents.jsonl');
    const snapshot = await tacticalContractSnapshot({ root, planSetId: 'set', executionId: 'data' });
    const base = { session_id: 'session', agent_id: 'fresh', agent_type: 'design_consistency_reviewer', contract_snapshot: snapshot };
    const conflicts = [conflict({ statements: [{ ...briefStatement({ path: 'frontend-design.md' }) }, statement()] })];
    await writeFile(path, [{ ...base, event: 'SubagentStart' }, { ...base, event: 'SubagentStop', provenance_verified: true, result: JSON.stringify({ conflicts }) }].map(JSON.stringify).join('\n') + '\n');
    const result = await designConsistencySweep({ ...args, draft: true });
    assert.equal(result.reason, 'REVISE');
    assert.equal(result.conflicts.length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the revise instruction applies own-stage decisions itself and hands upstream owners the rest', () => {
  const of = (...owners) => [conflict({ statements: owners.map((owner_stage) => statement({ owner_stage })) })];
  assert.match(sweepReviseInstruction(of('tactical-ui', 'tactical-api')), /in one batch, then run fresh tactical_contract_reviewer/);
  assert.doesNotMatch(sweepReviseInstruction(of('tactical-ui', 'tactical-api')), /DEPENDENCY_INCOMPLETE/);
  assert.match(sweepReviseInstruction(of('tactical-api', 'tactical-design', 'domain-model')), /owner_stage set to domain-model,/);
  assert.match(sweepReviseInstruction(of('aggregate-design')), /owner_stage set to aggregate-design,/);
});

test('a submission is held while the consistency review is missing, running or stale, and passes with a current one', async () => {
  const f = await fixture([]);
  try {
    const gate = async () => (await tacticalSubmissionGate({ root: f.root, session: join(f.root, '.io'), planSetId: 'set', executionId: 'data', input: { skill: 'interface', context: { tactical_contract_review_required: true } }, raw: { status: 'completed', code: 'OK' }, phase: 'consistency' })).rejection;
    const base = { session_id: 'session', agent_id: 'fresh', agent_type: 'design_consistency_reviewer', contract_snapshot: await recordTacticalContractSnapshot({ root: f.root, planSetId: 'set', executionId: 'data' }) };
    const events = [{ ...base, event: 'SubagentStart' }, { ...base, event: 'SubagentStop', provenance_verified: true, result: '{"conflicts":[]}' }].map((event) => JSON.stringify(event));
    const log = sessionOutputPath(f.root, 'runtime/executions/data/subagents.jsonl');
    await writeFile(log, `${events.join('\n')}\n`);
    assert.equal(await gate(), null);
    await writeFile(log, `${events.filter((line) => JSON.parse(line).event === 'SubagentStart').join('\n')}\n`);
    assert.match((await gate()).instruction, /still running: wait/);
    await writeFile(log, '');
    assert.match((await gate()).instruction, /Start 1 fresh design_consistency_reviewer/);
    await writeFile(log, `${events.join('\n')}\n`);
    await writeFile(join(f.root, API), `${documents[API]} changed`);
    assert.equal((await gate()).errors[0].reason, 'STALE');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});
