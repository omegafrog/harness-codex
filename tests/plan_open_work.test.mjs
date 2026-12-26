import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { snapshotPlanSet } from '../.harness/src/workflow/plan-review.mjs';
import { recordPlanTicketReview, ticketInputs } from '../.harness/src/workflow/plan-ticket-review.mjs';
import { planSubmissionGate } from '../.harness/src/workflow/plan-submission-gate.mjs';
import { openPlanWorkNote } from '../.harness/src/workflow/plan-open-work.mjs';
import { snapshotStageDocuments } from '../.harness/src/workflow/stage-document-ownership.mjs';

const body = (extra = '') => `---\nstatus: planned\n---\n# a\n\n## 의존한 결정\n\n- \`node\` 사용\n\n## 의존성\n\n선행 ticket: 없음.\n\n## 완료 기준\n\n- \`done\`\n${extra}`;
const DESIGN = '| AS id | method |\n|---|---|\n| AS-01 | A.a() |\n| AS-02 | A.b() |\n';
const ticketsJson = (services) => JSON.stringify({ schema_version: 1, plan_set_id: 'set', tickets: [{ id: 'a', title: 't', biz_ids: ['BIZ-01'], depends_on: [], done_when: ['done'], application_services: services }, { id: 'e2e', title: 'e2e', biz_ids: [], depends_on: ['a'], done_when: ['done'], application_services: [] }] });
const SCENARIOS = JSON.stringify({ schema_version: 1, plan_set_id: 'set', environment: { profile_id: 'p', services: ['app'] }, scenarios: [{ id: 'E2E-01', title: 't', actor: 'user', requirement_ids: ['BIZ-01'], preconditions: [], steps: [{ action: 'open', target: 'page' }], trials: 1, budget: { timeout_ms: 1000 }, oracles: [{ id: 'O1', kind: 'deterministic', check: 'c', expect: 'e' }], pass_rule: { invariants: 'all_trials', deterministic: 'all_trials' } }], uncovered: [] });
const input = { skill: 'to-ticket', execution_id: 'exec1' };
const blocked = { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result: { owner_stage: 'tactical-design' } };
const setup = async (t, services = ['AS-01', 'AS-02']) => {
  const root = await mkdtemp(join(tmpdir(), 'plan-open-work-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]);
  for (const dir of ['docs/plans/set', 'docs/specs/set', '.codex', '.harness', '.io/runtime/executions/exec1']) await mkdir(join(root, dir), { recursive: true });
  await writeFile(join(root, 'docs/specs/set/requirements.md'), '# requirements\n');
  await writeFile(join(root, 'docs/specs/set/tactical-design.md'), DESIGN);
  await writeFile(join(root, 'docs/plans/set/plans.md'), ['# Plans', '', '| 계획 ID | 제목 | 의존성 |', '|---|---|---|', '| [a](a.md) | 요약 | 없음 |', '| [e2e](e2e.md) | 요약 | a |', '', '설명 문장.'].join('\n'));
  await writeFile(join(root, 'docs/plans/set/a.md'), body());
  await writeFile(join(root, 'docs/plans/set/tickets.json'), ticketsJson(services));
  await writeFile(join(root, 'docs/plans/set/e2e-scenarios.json'), SCENARIOS);
  await writeFile(join(root, 'docs/plans/set/e2e.md'), body().replace('# a', '# e2e').replace('선행 ticket: 없음.', '선행 ticket: a.'));
  snapshotStageDocuments(root, join(root, '.io/runtime/executions/exec1/document-baseline.json'));
  return root;
};
const review = async (root, verdict, description = 'wrong signature') => {
  const snapshot = await snapshotPlanSet({ root, planSetId: 'set', executionId: null });
  await recordPlanTicketReview({ root, planSetId: 'set', executionId: 'exec0', agentId: `r-${description}`, start: { tickets: ['a'], ticket_inputs: { a: ticketInputs(snapshot, 'a') } },
    resultText: JSON.stringify({ verdict, findings: verdict === 'pass' ? [] : [{ ticket: 'a', severity: 'major', description, evidence: 'row 3' }] }) });
};
const gate = async (root, raw = blocked) => (await planSubmissionGate({ root, planSetId: 'set', input, raw })).rejection;

test('a hand-back is refused while structure findings are open, also after an edit', async (t) => {
  const root = await setup(t, ['AS-01']);
  assert.match((await gate(root)).instruction, /TICKETS_AS_UNCOVERED[\s\S]*AS-02/);
  await writeFile(join(root, 'docs/plans/set/a.md'), body('\nedit\n'));
  assert.equal((await gate(root)).gate, 'plan_work_before_handback');
  await writeFile(join(root, 'docs/plans/set/tickets.json'), ticketsJson(['AS-01', 'AS-02']));
  assert.equal(await gate(root), null);
});

test('a hand-back with open ticket findings needs an edited plan document in this run', async (t) => {
  const root = await setup(t);
  assert.equal(await gate(root), null, 'nothing open');
  await review(root, 'revise');
  assert.match((await gate(root)).instruction, /wrong signature/);
  // a changed design makes the review pending; its findings are still open work
  await writeFile(join(root, 'docs/specs/set/tactical-design.md'), `${DESIGN}\nmore\n`);
  assert.match((await gate(root)).instruction, /wrong signature/);
  await writeFile(join(root, 'docs/plans/set/a.md'), body('\nedit\n'));
  assert.equal(await gate(root), null);
});

test('findings owned by a design stage and other blocked codes pass the gate', async (t) => {
  const root = await setup(t);
  await review(root, 'revise', '[BUILDABLE] owner_stage: tactical-api — missing endpoint');
  assert.equal(await gate(root), null);
  await review(root, 'revise', '[BUILDABLE] owner_stage: to-ticket — missing path');
  assert.ok(await gate(root));
  assert.equal(await gate(root, { status: 'blocked', code: 'ENVIRONMENT_UNAVAILABLE' }), null);
});

test('a refused give-up and the relaunch note both list the open work; a clean or absent plan adds none', async (t) => {
  const root = await setup(t, ['AS-01']);
  await review(root, 'revise');
  assert.match((await gate(root, { status: 'failed', code: 'EXECUTION_ERROR' })).instruction, /Open now:[\s\S]*AS-02[\s\S]*wrong signature/);
  assert.match(await openPlanWorkNote({ root, planSetId: 'set' }), /Start by editing[\s\S]*AS-02[\s\S]*wrong signature/);
  await writeFile(join(root, 'docs/plans/set/tickets.json'), ticketsJson(['AS-01', 'AS-02']));
  await review(root, 'pass');
  assert.equal(await openPlanWorkNote({ root, planSetId: 'set' }), '');
  assert.equal(await openPlanWorkNote({ root, planSetId: 'none' }), '');
});

test('an Application Service the design defines is not a gap to hand back; an undefined contract still is', async (t) => {
  const root = await setup(t);
  const { ticketOwnerErrors } = await import('../.harness/src/workflow/stage-reopen.mjs');
  const errors = (missing_contracts) => ticketOwnerErrors({ root, input: { skill: 'to-ticket', context: { plan_set_id: 'set' } }, raw: { ...blocked, result: { owner_stage: 'tactical-design', missing_contracts } } });
  assert.match((await errors(['AS-02']))[0].expected, /already defines AS-02[\s\S]*decided in tickets\.json/);
  await writeFile(join(root, 'docs/specs/set/tactical-design.md'), `${DESIGN}\nAS-01 calls VisitorPort.\n`);
  assert.equal(await errors(['VisitorPort']), null);
  // beside the rule it contradicts, or in a finding a reviewer gave to the design, the service names a real gap
  assert.equal(await errors(['AS-02', 'VisitorPort']), null);
  await review(root, 'revise', '[BUILDABLE] owner_stage: tactical-design; AS-02 step 1 refuses what step 4 records');
  assert.equal(await errors(['AS-02']), null);
  assert.match((await errors(['AS-01']))[0].expected, /already defines AS-01/);
  const note = await openPlanWorkNote({ root, planSetId: 'set' });
  assert.match(note, /only a design stage can settle what is left[\s\S]*Findings the reviewers gave to a design stage[\s\S]*AS-02 step 1/);
  assert.doesNotMatch(note, /Start by editing/);
});

test('a hand-back names every open finding a design stage owns, and an unknown owner stays with the plan', async (t) => {
  const root = await setup(t);
  await review(root, 'revise', 'EX-11 differs inside the design owner_stage: tactical-design');
  const handback = (missing_contracts, dependency_gap = 'gap') => ({ ...blocked, result: { owner_stage: 'tactical-design', missing_contracts, dependency_gap } });
  const refused = await gate(root, handback(['EX-1']));
  assert.equal(refused.gate, 'design_findings_left_out');
  assert.match(refused.instruction, /EX-11 differs/);
  assert.equal(await gate(root, handback(['EX-1', 'EX-11'])), null);
  assert.equal(await gate(root, handback(['EX-1'], 'EX-11 does not hold any more because the row was fixed')), null);
  await writeFile(join(root, 'docs/plans/set/a.md'), body('\nother\n'));
  await review(root, 'revise', 'test needs a later service owner_stage: implementation');
  snapshotStageDocuments(root, join(root, '.io/runtime/executions/exec1/document-baseline.json'));
  assert.equal((await gate(root, handback(['EX-1']))).gate, 'plan_work_before_handback');
});
