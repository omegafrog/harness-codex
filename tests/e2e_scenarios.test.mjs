import test from 'node:test';
import assert from 'node:assert/strict';
import { validateE2EScenarios, scenarioRequirementCoverage, ownerTicketsForScenario, validateE2EResults } from '../.harness/src/workflow/e2e-scenarios.mjs';

const ids = ['BIZ-01', 'BIZ-02'];
const scenario = (over = {}) => ({ id: 'E2E-01', title: '검색', requirement_ids: ['BIZ-01'], actor: '사용자', preconditions: [], steps: [{ action: 'POST', target: '/ask' }],
  oracles: [{ id: 'O1', kind: 'deterministic', check: 'status', expect: '200' }], trials: 1, pass_rule: { invariants: 'all_trials', deterministic: 'all_trials' }, budget: { timeout_ms: 1000 }, ...over });
const doc = (scenarios = [scenario()], uncovered = [{ requirement_id: 'BIZ-02', reason: '화면 없음' }]) => ({ schema_version: 1, plan_set_id: 'p', environment: { profile_id: 'e2e', services: ['db'] }, scenarios, uncovered });
const rubric = { id: 'O2', kind: 'rubric', check: 'answer', expect: 'ok', rubric_items: [{ id: 'R1', question: '맞는가', from: 'AC-1' }], reference_facts: ['f'] };

test('valid document passes and coverage is complete', () => {
  assert.deepEqual(validateE2EScenarios(doc(), { requirementIds: ids, planSetId: 'p' }), { ok: true, errors: [] });
  assert.deepEqual(scenarioRequirementCoverage(doc(), ids), { covered: ['BIZ-01'], uncovered: ['BIZ-02'], missing: [] });
});
test('uncovered requirement without reason fails', () => {
  const r = validateE2EScenarios(doc([scenario()], []), { requirementIds: ids });
  assert.equal(r.ok, false); assert.match(r.errors.join('\n'), /BIZ-02/);
});
test('rubric needs items, rate, trials > 1 and a code oracle', () => {
  const bad = scenario({ oracles: [{ ...rubric, rubric_items: [] }] });
  assert.match(validateE2EScenarios(doc([bad]), { requirementIds: ['BIZ-01'] }).errors.join('\n'), /rubric_items/);
  const noRate = scenario({ oracles: [scenario().oracles[0], rubric], trials: 3 });
  assert.match(validateE2EScenarios(doc([noRate]), { requirementIds: ['BIZ-01'] }).errors.join('\n'), /rubric_min_rate/);
  const oneTrial = scenario({ oracles: [scenario().oracles[0], rubric], pass_rule: { invariants: 'all_trials', deterministic: 'all_trials', rubric_min_rate: 0.8 } });
  assert.match(validateE2EScenarios(doc([oneTrial]), { requirementIds: ['BIZ-01'] }).errors.join('\n'), /trials > 1/);
  const onlyRubric = scenario({ oracles: [rubric], trials: 3, pass_rule: { invariants: 'all_trials', deterministic: 'all_trials', rubric_min_rate: 0.8 } });
  assert.match(validateE2EScenarios(doc([onlyRubric]), { requirementIds: ['BIZ-01'] }).errors.join('\n'), /accompanied/);
  const ok = scenario({ oracles: [{ id: 'I1', kind: 'invariant', check: 'c', expect: 'e' }, rubric], trials: 3, pass_rule: { invariants: 'all_trials', deterministic: 'all_trials', rubric_min_rate: 0.8 } });
  assert.equal(validateE2EScenarios(doc([ok]), { requirementIds: ids }).ok, true);
});
test('owner tickets come from tickets.json and the ownership table', () => {
  const d = doc([scenario({ requirement_ids: ['BIZ-01', 'AC-3'] })]);
  const tickets = { tickets: [{ id: 'a', biz_ids: ['BIZ-01'] }, { id: 'e2e', biz_ids: [] }] };
  const plans = [{ id: 'b', body: '## 소유 규칙과 검증\n| AC-3 | x |\n\n## 다음\n' }, { id: 'c', body: '## 소유 규칙과 검증\n| AC-31 | x |\n' }];
  assert.deepEqual(ownerTicketsForScenario(d, 'E2E-01', plans, tickets).sort(), ['a', 'b']);
});
test('results shape is checked against the scenarios', () => {
  const d = doc([scenario({ oracles: [{ id: 'I1', kind: 'invariant', check: 'c', expect: 'e' }, rubric], trials: 2, pass_rule: { invariants: 'all_trials', deterministic: 'all_trials', rubric_min_rate: 1 } })]);
  const trial = (n) => ({ trial: n, oracles: [{ id: 'I1', kind: 'invariant', verdict: 'pass', evidence: 'ok' }, { id: 'O2', kind: 'rubric', verdict: 'needs_judgement', evidence: 'raw', output_ref: 'out/1.txt' }] });
  const results = { run_id: 'r', target_commit: 'c', scenarios: [{ id: 'E2E-01', trials: [trial(1), trial(2)] }] };
  assert.equal(validateE2EResults(results, d).ok, true);
  results.scenarios[0].trials.pop();
  assert.equal(validateE2EResults(results, d).ok, false);
});

test('tactical-code may change EXEC.md only for the e2e ticket', async () => {
  const { isStageDocumentTarget } = await import('../.harness/src/workflow/stage-documents.mjs');
  const exec = '.harness/agents/EXEC.md';
  assert.equal(isStageDocumentTarget('tactical-code', 'p', exec, { planIds: ['e2e'] }), true);
  assert.equal(isStageDocumentTarget('tactical-code', 'p', exec, { planIds: ['T-01', 'e2e'] }), true);
  assert.equal(isStageDocumentTarget('tactical-code', 'p', exec, { planIds: ['T-01'] }), false);
  assert.equal(isStageDocumentTarget('tactical-code', 'p', exec), false);
  assert.equal(isStageDocumentTarget('tactical-technology', 'p', exec), true);
});

test('tactical-code may change execution.json only for the e2e ticket', async () => {
  const { isStageDocumentTarget } = await import('../.harness/src/workflow/stage-documents.mjs');
  const path = '.harness/agents/execution.json';
  assert.equal(isStageDocumentTarget('tactical-code', 'p', path, { planIds: ['e2e'] }), true);
  assert.equal(isStageDocumentTarget('tactical-code', 'p', path, { planIds: ['T-01'] }), false);
});
