import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { recordDesignRuleReview, startDesignRuleReview } from '../.harness/src/workflow/design-rule-check.mjs';
import { requirementsDecidedErrors, ticketOwnerErrors } from '../.harness/src/workflow/stage-reopen.mjs';
import { REQUIREMENTS_FINGERPRINT_VERSION } from '../.harness/src/workflow/requirements-approval-carry.mjs';

const REQUIREMENTS = '- EX-11 [SC-06] a failed search makes the whole question unavailable\n- INV-01 only an admin runs it\n';
const DESIGN = '| rule | place |\n|---|---|\n| EX-11 only that question and condition is unavailable | Run.mark |\n| INV-01 admin only | Run.start |\n';
const RPATH = 'docs/specs/set/requirements.md';
const DPATH = 'docs/specs/set/tactical-design.md';
const setup = async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'req-decided-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]);
  for (const dir of ['docs/specs/set', '.codex', '.harness', '.io/runtime/executions/e1']) await mkdir(join(root, dir), { recursive: true });
  await writeFile(join(root, RPATH), REQUIREMENTS);
  await writeFile(join(root, DPATH), DESIGN);
  return root;
};
const review = async (root, conflicts) => {
  const started = await startDesignRuleReview({ root, session: join(root, '.io'), planSetId: 'set', executionId: 'e1', agentId: 'a' });
  const rules = Object.entries(started.fields.rule_statements).map(([id, keys]) => ({ id, says: Object.fromEntries(keys.map((key) => [key, 'noted'])), differs: [], verdict: conflicts.some((item) => item.id === id) ? 'conflict' : 'same' }));
  await recordDesignRuleReview({ root, planSetId: 'set', executionId: 'e1', agentId: 'a', start: started.fields, resultText: JSON.stringify({ rules, conflicts }) });
};
const R = { path: RPATH, ref: 'R', quote: 'a failed search makes the whole question unavailable' };
const D = { path: DPATH, ref: 'D3', quote: 'only that question and condition is unavailable' };
const conflict = (...statements) => ({ id: 'EX-11', kind: 'contradiction', statements, recorded_decision: null, user_decision_needed: false });
const input = { skill: 'tactical-design', execution_id: 'e1', context: { plan_set_id: 'set' } };
const handback = (gap, owner = 'requirements') => ({ status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result: { owner_stage: owner, dependency_gap: gap, summary: 's' } });

test('a conflict between a requirement statement and design rows only is refused with the requirement and the design rows', async (t) => {
  const root = await setup(t);
  await review(root, [conflict(R, D)]);
  const errors = await requirementsDecidedErrors({ root, input, raw: handback('EX-11 is unclear'), state: {} });
  assert.match(errors[0].expected, /EX-11: requirements say "a failed search makes the whole question unavailable"; fix design rows D3/);
  assert.equal(errors[0].path, '$.result.owner_stage');
  assert.deepEqual(await ticketOwnerErrors({ root, input, raw: handback('EX-11 is unclear') }), errors);
});

test('a requirements-fix owner is judged like requirements', async (t) => {
  const root = await setup(t);
  await review(root, [conflict(R, D)]);
  assert.ok(await requirementsDecidedErrors({ root, input, raw: handback('EX-11', 'requirements-fix'), state: {} }));
});

test('an R/R conflict, a rule with no conflict and no cited id are handed back as before', async (t) => {
  const root = await setup(t);
  await review(root, [conflict(R, { ...R, ref: 'R2', quote: 'only an admin runs it' })]);
  assert.equal(await requirementsDecidedErrors({ root, input, raw: handback('EX-11'), state: {} }), null);
  assert.equal(await requirementsDecidedErrors({ root, input, raw: handback('INV-01'), state: {} }), null);
  assert.equal(await requirementsDecidedErrors({ root, input, raw: handback('nothing cited'), state: {} }), null);
  assert.equal(await requirementsDecidedErrors({ root, input, raw: handback('EX-11 and INV-01'), state: {} }), null);
});

test('a design-only conflict (no requirement statement) is handed back as before', async (t) => {
  const root = await setup(t);
  await review(root, [conflict(D, { ...D, ref: 'D4', quote: 'admin only' })]);
  assert.equal(await requirementsDecidedErrors({ root, input, raw: handback('EX-11'), state: {} }), null);
});

test('a repeated handback after a requirements rerun that changed nothing quotes its summary', async (t) => {
  const root = await setup(t);
  await writeFile(join(root, '.io/req-result.json'), JSON.stringify({ result: { summary: 'the design must wire the call' } }));
  const state = {
    requirements_approval_carried: { from_execution: 'r0', to_execution: 'r1', basis: 'content_unchanged', fingerprint_version: REQUIREMENTS_FINGERPRINT_VERSION },
    stages: { requirements: { execution_id: 'r1', result_ref: 'req-result.json', result_session_directory: join(root, '.io') } },
    reopen_counts: { 'tactical-design>requirements': { count: 1, executions: ['old'], gaps: ['EX-11'], gap_ids: [['EX-11']] } },
  };
  const errors = await requirementsDecidedErrors({ root, input, raw: handback('EX-11 again'), state });
  assert.match(errors[0].expected, /EX-11 already went to requirements[\s\S]*the design must wire the call/);
  assert.equal(await requirementsDecidedErrors({ root, input, raw: handback('EX-12 new'), state }), null);
  assert.equal(await requirementsDecidedErrors({ root, input, raw: handback('EX-11'), state: { ...state, requirements_approval_carried: undefined } }), null);
});

test('other stages and other owners are untouched', async (t) => {
  const root = await setup(t);
  await review(root, [conflict(R, D)]);
  assert.equal(await requirementsDecidedErrors({ root, input: { ...input, skill: 'requirements' }, raw: handback('EX-11'), state: {} }), null);
  assert.equal(await requirementsDecidedErrors({ root, input, raw: handback('EX-11', 'tactical-design'), state: {} }), null);
  assert.equal(await requirementsDecidedErrors({ root, input, raw: { ...handback('EX-11'), status: 'completed', code: 'OK' }, state: {} }), null);
});
