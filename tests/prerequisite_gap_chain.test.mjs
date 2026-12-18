import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { SETUP } from './support/consumer-workflow.mjs';
import { ticketOwnerErrors } from '../.harness/src/workflow/stage-reopen.mjs';
import { redirectToIncompletePrerequisite } from '../.harness/src/workflow/tactical-tickets.mjs';

const LAUNCHER = /prerequisite ticket ([A-Za-z0-9._-]+) is completed but its code lacks \d+ of \d+ promised symbols \(([^)]*)\)/;
const pendingFile = (root) => join(root, '.io/runtime/orchestrator/pending-ticket-gaps.json');
function seed(root, entries) {
  mkdirSync(join(root, '.io/runtime/orchestrator'), { recursive: true });
  writeFileSync(pendingFile(root), JSON.stringify({ 'ps/dep': entries }));
}

test('redirect consumes pending gaps one by one, then returns', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gapchain-'));
  seed(root, [{ owner_ticket: 'a', gap: 'needs foo(x)\nand bar' }, { owner_ticket: 'b', gap: 'baz' }]);
  const ticket = { depends_on: ['a', 'b'] };
  const call = () => redirectToIncompletePrerequisite({ root, planSetId: 'ps', planId: 'dep', ticket });
  await assert.rejects(call, (e) => { const m = LAUNCHER.exec(e.message); assert.equal(m[1], 'a'); assert.ok(!/[()\n]/.test(m[2])); return true; });
  await assert.rejects(call, (e) => LAUNCHER.exec(e.message)?.[1] === 'b');
  await call();
  assert.equal(existsSync(pendingFile(root)) ? Object.keys(JSON.parse(readFileSync(pendingFile(root), 'utf8'))).length : 0, 0);
});

test('ticketOwnerErrors is null for a non-blocked result', async () => {
  assert.equal(await ticketOwnerErrors({ root: tmpdir(), input: { skill: 'other' }, raw: {} }), null);
});

test('ticketOwnerErrors checks other_dependency_gaps owners', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gapown-'));
  mkdirSync(join(root, 'docs/plans/ps'), { recursive: true });
  mkdirSync(join(root, '.harness'), { recursive: true });
  writeFileSync(join(root, '.harness/harness.yaml'), `${SETUP}`);
  writeFileSync(join(root, 'docs/plans/ps/plans.md'), '# plans\n');
  for (const id of ['dep', 'a']) writeFileSync(join(root, 'docs/plans/ps', `${id}.md`), `---\nstatus: planned\n---\n# ${id}\n`);
  const input = { skill: 'tactical-code', context: { plan_set_id: 'ps', plan_id: 'dep' } };
  const raw = { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result: { owner_stage: 'tactical-code', owner_ticket: 'a', other_dependency_gaps: [{ owner_ticket: 'dep', gap: 'x' }, { owner_ticket: 'a', gap: 'y' }, { owner_ticket: 'zzz', gap: 'z' }] } };
  const errors = await ticketOwnerErrors({ root, input, raw });
  assert.ok(errors.some((e) => e.path === '$.result.other_dependency_gaps[0].owner_ticket'));
  assert.ok(errors.some((e) => e.path === '$.result.other_dependency_gaps[2].owner_ticket'));
  assert.ok(errors.some((e) => e.path === '$.result.other_dependency_gaps[1].owner_ticket'));
});

test('a block handing ticket ordering to to-ticket is refused while every prerequisite ticket is completed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gaporder-'));
  mkdirSync(join(root, 'docs/plans/ps'), { recursive: true });
  mkdirSync(join(root, '.harness'), { recursive: true });
  writeFileSync(join(root, '.harness/harness.yaml'), `${SETUP}`);
  writeFileSync(join(root, 'docs/plans/ps/plans.md'), '# plans\n');
  writeFileSync(join(root, 'docs/plans/ps/a.md'), '---\nstatus: completed\n---\n# a\n');
  writeFileSync(join(root, 'docs/plans/ps/dep.md'), '---\nstatus: planned\ndepends_on: [a]\n---\n# dep\n');
  const input = { skill: 'tactical-code', context: { plan_set_id: 'ps', plan_id: 'dep' } };
  const raw = { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result: { owner_stage: 'to-ticket', dependency_gap: 'a is missing' } };
  const errors = await ticketOwnerErrors({ root, input, raw });
  assert.equal(errors?.[0]?.path, '$.result.owner_stage');
});

function provideRoot(provides) {
  const root = mkdtempSync(join(tmpdir(), 'gapprov-'));
  mkdirSync(join(root, 'docs/plans/ps'), { recursive: true });
  mkdirSync(join(root, '.harness'), { recursive: true });
  writeFileSync(join(root, '.harness/harness.yaml'), `${SETUP}`);
  writeFileSync(join(root, 'docs/plans/ps/plans.md'), '# plans\n');
  for (const id of ['a', 'b']) writeFileSync(join(root, 'docs/plans/ps', `${id}.md`), '---\nstatus: completed\n---\n# t\n');
  writeFileSync(join(root, 'docs/plans/ps/dep.md'), '---\nstatus: planned\ndepends_on: [a]\n---\n# dep\n');
  const t = (id, depends_on, p) => ({ id, title: id, biz_ids: ['BIZ-01'], depends_on, done_when: ['x'], ...(p ? { provides: p } : {}) });
  writeFileSync(join(root, 'docs/plans/ps/tickets.json'), JSON.stringify({ schema_version: 1, plan_set_id: 'ps', tickets: [t('b', [], provides.b), t('a', ['b'], provides.a), t('dep', ['a'], provides.dep)] }));
  return root;
}
const blockedRaw = (names, owner = 'a') => ({ status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result: { owner_stage: 'tactical-code', owner_ticket: owner, missing_contracts: names, other_dependency_gaps: [] } });
const input = { skill: 'tactical-code', context: { plan_set_id: 'ps', plan_id: 'dep' } };

test('missing_contracts naming the blocked ticket own provides is refused', async () => {
  const root = provideRoot({ a: ['Other'], dep: ['Repo'] });
  const errors = await ticketOwnerErrors({ root, input, raw: blockedRaw(['`Repo.save`']) });
  assert.equal(errors[0].path, '$.result.missing_contracts[0]');
  assert.match(errors[0].expected, /itself/);
});

test('missing_contracts the owner does not provide names the real provider or the design', async () => {
  const root = provideRoot({ a: ['Other'], b: ['Lower'], dep: [] });
  const viaB = await ticketOwnerErrors({ root, input, raw: blockedRaw(['Lower']) });
  assert.match(viaB[0].expected, /b provides it/);
  const none = await ticketOwnerErrors({ root, input, raw: blockedRaw(['Ghost']) });
  assert.match(none[0].expected, /design stage/);
  assert.equal(await ticketOwnerErrors({ root, input, raw: blockedRaw(['Other.run']) }), null);
});

test('missing_contracts must be a non-empty string array; legacy sets without provides fall back to ticket documents', async () => {
  const root = provideRoot({});
  writeFileSync(join(root, 'docs/plans/ps/a.md'), '---\nstatus: completed\n---\n# t\nAnything\n');
  assert.equal((await ticketOwnerErrors({ root, input, raw: blockedRaw([]) }))[0].path, '$.result.missing_contracts');
  assert.equal(await ticketOwnerErrors({ root, input, raw: blockedRaw(['Anything']) }), null);
});

function legacyRoot(docs) {
  const root = mkdtempSync(join(tmpdir(), 'gapleg-'));
  mkdirSync(join(root, 'docs/plans/ps'), { recursive: true });
  mkdirSync(join(root, '.harness'), { recursive: true });
  writeFileSync(join(root, '.harness/harness.yaml'), `${SETUP}`);
  writeFileSync(join(root, 'docs/plans/ps/plans.md'), '# plans\n');
  for (const id of ['a', 'b']) writeFileSync(join(root, 'docs/plans/ps', `${id}.md`), `---\nstatus: completed\n---\n# t\n${docs[id] || ''}\n`);
  writeFileSync(join(root, 'docs/plans/ps/dep.md'), `---\nstatus: planned\ndepends_on: [a]\n---\n# dep\n${docs.dep || ''}\n`);
  const t = (id, depends_on) => ({ id, title: id, biz_ids: ['BIZ-01'], depends_on, done_when: ['x'] });
  writeFileSync(join(root, 'docs/plans/ps/tickets.json'), JSON.stringify({ schema_version: 1, plan_set_id: 'ps', tickets: [t('b', []), t('a', ['b']), t('dep', ['a'])] }));
  return root;
}

test('legacy tickets.json: a contract only in the blocked ticket document is refused, others name the real owner or design', async () => {
  const root = legacyRoot({ dep: 'implement `RetryPort` and Repo.save', b: 'Lower here' });
  const own = await ticketOwnerErrors({ root, input, raw: blockedRaw(['RetryPort']) });
  assert.match(own[0].expected, /assigns RetryPort/);
  assert.match((await ticketOwnerErrors({ root, input, raw: blockedRaw(['`Repo.save`']) }))[0].expected, /assigns/);
  assert.match((await ticketOwnerErrors({ root, input, raw: blockedRaw(['Lower']) }))[0].expected, /name b as owner_ticket/);
  assert.match((await ticketOwnerErrors({ root, input, raw: blockedRaw(['Ghost']) }))[0].expected, /design stage/);
  assert.equal(await ticketOwnerErrors({ root: legacyRoot({ a: 'has Ghost' }), input, raw: blockedRaw(['Ghost']) }), null);
});

function handbackSetup(docs, names) {
  const root = legacyRoot(docs);
  execFileSync('git', ['init', '-q'], { cwd: root });
  const session = join(root, '.io');
  mkdirSync(join(session, 'runtime/executions/e1'), { recursive: true });
  writeFileSync(join(session, 'runtime/executions/e1/result.json'), JSON.stringify({ owner_stage: 'tactical-code', owner_ticket: 'a', missing_contracts: names }));
  const rerun = { skill: 'tactical-code', session_directory: session, input_refs: [{ base: 'session', path: 'runtime/executions/e1/result.json', kind: 'dependency_gap_result' }],
    context: { plan_set_id: 'ps', plan_id: 'a', required_commit: 'a', reopen: { blocked_plan_id: 'dep', blocked_execution_id: 'e1' } } };
  return { root, rerun };
}

test('required_commit rerun without a commit is accepted when the owner does not own the contracts; blocked ticket gets the feedback', async () => {
  const { misattributedHandback, recordMisattributedFeedback, takeOwnerGaps } = await import('../.harness/src/workflow/stage-reopen.mjs');
  const { root, rerun } = handbackSetup({ dep: 'RetryPort' }, ['RetryPort']);
  const mis = await misattributedHandback({ root, input: rerun });
  assert.equal(mis.blockedId, 'dep');
  assert.match(mis.feedback, /does not own RetryPort/);
  assert.match(mis.feedback, /assigned by dep/);
  await recordMisattributedFeedback({ root, planSetId: 'ps', blockedId: 'dep', feedback: mis.feedback });
  assert.match((await takeOwnerGaps({ root, planSetId: 'ps', ids: ['dep'] })).dep[0], /implement it in dep/);
});

test('required_commit rerun without a commit is still rejected when the owner owns the contract', async () => {
  const { misattributedHandback } = await import('../.harness/src/workflow/stage-reopen.mjs');
  const { root, rerun } = handbackSetup({ a: 'RetryPort lives here', dep: 'RetryPort' }, ['RetryPort']);
  assert.equal(await misattributedHandback({ root, input: rerun }), null);
});

const designRaw = (names, stage = 'interface') => ({ status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result: { owner_stage: stage, dependency_gap: 'design lacks it', missing_contracts: names } });

test('a design-stage handback needs cited missing_contracts evidence', async () => {
  const root = provideRoot({ b: ['Lower'], dep: ['Mine'] });
  writeFileSync(join(root, 'docs/plans/ps/dep.md'), '---\nstatus: planned\ndepends_on: [a]\n---\n# dep\nINV-03 applies; AS-16; Lower; Mine\n');
  assert.equal((await ticketOwnerErrors({ root, input, raw: designRaw([]) }))[0].path, '$.result.missing_contracts');
  assert.equal((await ticketOwnerErrors({ root, input, raw: designRaw(undefined) }))[0].missing, true);
  assert.match((await ticketOwnerErrors({ root, input, raw: designRaw(['Invented-9']) }))[0].expected, /does not appear/);
  assert.match((await ticketOwnerErrors({ root, input, raw: designRaw(['Mine']) }))[0].expected, /builds it/);
  assert.match((await ticketOwnerErrors({ root, input, raw: designRaw(['Lower']) }))[0].expected, /b provides Lower.*owner_ticket b/);
  assert.equal(await ticketOwnerErrors({ root, input, raw: designRaw(['`INV-03`', 'AS-16']) }), null);
  assert.equal(await ticketOwnerErrors({ root, input, raw: designRaw(['INV-03'], 'tactical-design') }), null);
});

test('a design-stage handback on a legacy tickets.json only skips the provides part', async () => {
  const root = legacyRoot({ dep: 'cites INV-03' });
  assert.equal(await ticketOwnerErrors({ root, input, raw: designRaw(['INV-03']) }), null);
  assert.equal((await ticketOwnerErrors({ root, input, raw: designRaw(['INV-04']) }))[0].path, '$.result.missing_contracts[0]');
});

test('to-ticket design hand-back needs missing_contracts present in design docs and not a design follow-up', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tthand-'));
  mkdirSync(join(root, 'docs/implementation/ps'), { recursive: true });
  writeFileSync(join(root, 'docs/implementation/ps/api.md'), '# api\n`/api/v1/rag/evaluation/*` admin path\nPORT-X\n');
  const followup = { stage_id: 'tactical-api', owner_stage: 'tactical-api', summary: '[C-ACTOR] controller location for /api/v1/rag/evaluation/* not specified', evidence: 'api.md' };
  const input = { skill: 'to-ticket', context: { plan_set_id: 'ps', design_followups: [followup] } };
  const run = (missing_contracts) => ticketOwnerErrors({ root, input, raw: { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result: { owner_stage: 'tactical-api', dependency_gap: 'x', ...(missing_contracts ? { missing_contracts } : {}) } } });
  assert.equal((await run([]))[0].rule, 'required');
  assert.equal((await run())[0].rule, 'required');
  assert.match((await run(['/api/v1/rag/evaluation/*']))[0].expected, /accepted nonblocking design follow-up \(tactical-api\/tactical-api\)/);
  assert.match((await run(['NOPE-1']))[0].expected, /does not appear in the design documents/);
  assert.equal(await run(['PORT-X']), null);
});
