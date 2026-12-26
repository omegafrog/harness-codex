import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { updateProject } from '../.harness/src/installer/update.mjs';
import { protectLocalInstallArtifacts } from '../.harness/src/installer/local-exclude.mjs';
import { runDoctor } from '../.harness/src/doctor/doctor.mjs';
import { RETIRED_ASSET_PATHS, RETIRED_SKILL_NAMES } from '../.harness/src/installer/legacy-assets.mjs';
import { loadNamedWorkflow } from '../.harness/src/workflow/loader.mjs';
import { PRE_SPEC_STAGES, TACTICAL_DESIGN_STAGES, TACTICAL_IMPLEMENTATION_STAGES, tacticalImplementationOrderViolation, WORKTREE_STAGE } from '../.harness/src/workflow/worktree-stages.mjs';
import { codexUserPrompt } from './support/codex-user-prompt.mjs';
import { consumerWorkflow, SETUP, sourceRoot } from './support/consumer-workflow.mjs';
import { fakeBrowser } from './support/fake-browser.mjs';

test('tactical implementation is ordered after completed tactical design and remains outside pre-spec restarts', async () => {
  assert.deepEqual(TACTICAL_IMPLEMENTATION_STAGES, ['interface', 'to-ticket', 'tactical-code']);
  assert.ok(TACTICAL_IMPLEMENTATION_STAGES.every((stage) => Object.values(WORKTREE_STAGE).includes(stage)));
  assert.ok(TACTICAL_IMPLEMENTATION_STAGES.every((stage) => !PRE_SPEC_STAGES.includes(stage)));
  assert.match(tacticalImplementationOrderViolation({}, 'interface'), /requires completed\/OK tactical design stage tactical-design/);
  // ADR-016 D3c: an old part id names the merged interface stage and is held by the same order guard.
  for (const old of ['tactical-technology', 'tactical-ui', 'tactical-api', 'tactical-data']) assert.match(tacticalImplementationOrderViolation({}, old), /requires completed\/OK tactical design stage tactical-design/);
  const designed = Object.fromEntries(TACTICAL_DESIGN_STAGES.map((stage) => [stage, { status: 'completed', code: 'OK', merged_duties: true }]));
  assert.equal(tacticalImplementationOrderViolation(designed, 'interface'), null);
  assert.match(tacticalImplementationOrderViolation(designed, 'tactical-code'), /cannot start before interface/);
  assert.match(tacticalImplementationOrderViolation(designed, 'to-ticket'), /cannot start before interface/);
  const data = { ...designed, interface: { status: 'completed', code: 'OK' } };
  assert.equal(tacticalImplementationOrderViolation(data, 'to-ticket'), null, 'the ticket split follows the settled decisions');
  assert.match(tacticalImplementationOrderViolation(data, 'tactical-code'), /cannot start before to-ticket/);
  const split = { ...data, 'to-ticket': { execution_id: 't-1', status: 'completed', code: 'OK' } };
  assert.match(tacticalImplementationOrderViolation(split, 'tactical-code'), /before the plan set is published/, 'no code before the plan set is published');
  const approved = { ...split, 'to-ticket': { ...split['to-ticket'], publication: { status: 'approved', to_ticket_execution_id: 't-1' } } };
  assert.match(tacticalImplementationOrderViolation(approved, 'tactical-code'), /before the plan set is published/);
  assert.equal(tacticalImplementationOrderViolation({ ...split, 'to-ticket': { ...split['to-ticket'], publication: { status: 'completed', to_ticket_execution_id: 't-1' } } }, 'tactical-code'), null);
  // A legacy completed tracker-publish entry migrates to to-ticket.publication and still opens tactical-code.
  assert.equal(tacticalImplementationOrderViolation({ ...split, 'tracker-publish': { status: 'completed', code: 'OK' } }, 'tactical-code'), null);
  assert.ok((await import('../.harness/src/workflow/stage-commit.mjs')).restartDocuments('tactical-code', 'demo').every((path) => !/^(src|test|app)\//.test(path)));

  const workflow = await loadNamedWorkflow('tactical-to-code', { root: sourceRoot });
  assert.deepEqual(workflow.stages.map(({ id }) => id), [...TACTICAL_IMPLEMENTATION_STAGES]);
  assert.ok(workflow.stages.every((stage, index) => stage.needs.length === (index ? 1 : 0)));
  assert.ok(workflow.stages.some(({ id }) => id === 'interface'), 'the flow has an explicit interface (UI applicability/handoff) applicability/handoff stage');
  // The ticket stages are the existing ones: the plan-and-publish scope declares the same roles and tiers, and neither
  // workflow asks for a Spec review.
  const planning = await loadNamedWorkflow('to-ticket', { root: sourceRoot });
  for (const id of ['to-ticket']) {
    const [a, b] = [workflow, planning].map((item) => item.stages.find((stage) => stage.id === id));
    assert.deepEqual([a.skill, a.role, a.model_tier], [b.skill, b.role, b.model_tier], `${id} is declared identically`);
  }
  for (const item of [workflow, planning]) assert.ok(!Object.values(item.hooks).flat().includes('spec_reviews'), `${item.id} needs no Spec review`);
  assert.ok(workflow.hooks.before_complete.includes('plan_review') && workflow.hooks.before_complete.includes('required_outcome'));
  assert.equal(workflow.stages.some(({ skill }) => skill === 'frontend-design'), false, 'frontend design stays its own workflow');
  const guide = await readFile(join(sourceRoot, '.codex/skills/orchestrator/references/workflow-map.md'), 'utf8');
  assert.match(guide, /별도 `tactical-to-code` workflow/);
  assert.match(guide, /`frontend-design-brief` stage/);
});

test('installed decisions are committed alone and the ticket stages wait for them', async (t) => {
  const flow = await consumerWorkflow(t, 'server-only maintenance; UI와 API를 제외하고 저장할 상태가 없다');
  const statePath = join(flow.workspace, '.io/runtime/orchestrator/state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  for (const stage of TACTICAL_DESIGN_STAGES) state.stages[stage] = { status: 'completed', code: 'OK', merged_duties: true, result_ref: `runtime/executions/${stage}/result.json` };
  state.current_stage = 'workflow-compose';
  await writeFile(statePath, JSON.stringify(state, null, 2) + '\n');

  // ADR-016 D3c: technology, UI applicability, API and data decisions are one interface stage.
  const files = {
    [`docs/implementation/${flow.planSetId}/technology.md`]: '기존 Node runtime과 package scripts를 유지한다.\n',
    [`docs/implementation/${flow.planSetId}/api.md`]: '사용자 요청에서 API를 제외했으므로 추가 API 계약은 없다.\n',
    [`docs/implementation/${flow.planSetId}/data.md`]: '이 요청은 저장 상태가 없다.\n',
    '.harness/agents/EXEC.md': '검증 명령: npm test\n',
  };
  const begun = await flow.beginStage('interface');
  const schema = JSON.parse(await readFile(begun.started.schema_path, 'utf8'));
  assert.ok(schema.properties.result.required.includes('summary'));
  assert.equal(Object.hasOwn(schema.properties, 'summary'), false);
  await flow.submitStage(begun, { files, summary: '인터페이스 결정 완료' });
  const output = JSON.parse(await readFile(begun.started.output_path, 'utf8'));
  await writeFile(join(begun.started.output_path, '..', 'result.json'), JSON.stringify(output));
  delete output.result.summary;
  await writeFile(begun.started.output_path, JSON.stringify(output));
  const rejected = flow.finishStage(begun);
  assert.equal(rejected.status, 1);
  assert.ok(JSON.parse(rejected.stdout).errors.some(({ path, rule }) => path === '$.result.summary' && rule === 'required'));
  output.result.summary = '인터페이스 결정 완료';
  await writeFile(begun.started.output_path, JSON.stringify(output));
  await flow.passDesignReviews(begun.prepared.input.execution_id);
  const finished = flow.finishStage(begun);
  assert.equal(finished.status, 0, finished.stderr || finished.stdout);
  assert.equal(JSON.parse(await readFile(join(begun.started.output_path, '..', 'result.json'), 'utf8')).summary, '인터페이스 결정 완료');
  const technologyCommit = flow.treeGit('show', '--name-only', '--format=', 'HEAD').trim().split('\n');
  assert.ok(technologyCommit.includes('.harness/agents/EXEC.md'), 'the interface stage commits optional execution guidance alongside its own decision');

  // The decisions alone do not start code: the ticket split and the user-approved publication come first. The ticket-by-ticket
  // run of tactical-code (profile, binding, one commit per ticket) is covered by tactical_ticket_flow.test.mjs.
  const prepare = (...args) => spawnSync(process.execPath, [join(flow.workspace, '.harness/scripts/harness-prepare-input.mjs'), '--verbose', ...args], { cwd: flow.workspace, encoding: 'utf8' });
  assert.match(prepare('--stage-id', 'tactical-code', '--plan', 'any-ticket').stderr, /tactical-code cannot start before to-ticket/);
  assert.match(prepare('--stage-id', 'tracker-publish', '--publication-approved', 'true', '--approval-answer', '발행하세요').stderr, /tracker-publish has been removed/);
  const finalState = JSON.parse(await readFile(statePath, 'utf8'));
  for (const stage of ['frontend-design-brief', 'frontend-implementation', 'frontend-visual-review']) assert.equal(finalState.stages[stage], undefined);
  assert.equal(flow.treeGit('status', '--porcelain', '--untracked-files=all').trim(), '');
});
