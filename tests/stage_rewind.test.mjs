import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PRE_SPEC_STAGES, canonicalStageId, legacyMergedStages, REWIND_STAGES, TACTICAL_DESIGN_STAGES, isCurrentStage, nextRequiredPreSpecStage, preSpecOrderViolation, tacticalImplementationOrderViolation } from '../.harness/src/workflow/worktree-stages.mjs';
import { dependencyOwnerErrors, markUserRevisionDownstream, resolveReopen } from '../.harness/src/workflow/stage-reopen.mjs';
import { consumerWorkflow, SETUP, sourceRoot } from './support/consumer-workflow.mjs';
import { updateProject } from '../.harness/src/installer/update.mjs';
import { runDoctor } from '../.harness/src/doctor/doctor.mjs';

const REQUEST = '커뮤니티 로그아웃과 현재 세션 조회 기능을 구현한다';
const done = { status: 'completed', code: 'OK', merged_duties: true, result_ref: 'runtime/executions/x/result.json' };
const stale = (owner, blocked, order) => ({ owner_stage: owner, blocked_stage: blocked, reopened_for: 'blocked-1', rerun_order: order, marked_at: '2026-01-01T00:00:00.000Z' });

test('a stale result is not current and the order guards re-run stale stages in order', () => {
  assert.equal(isCurrentStage(done), true);
  assert.equal(isCurrentStage({ ...done, stale: stale('requirements', 'tactical-design', []) }), false);
  assert.equal(isCurrentStage({ status: 'blocked', code: 'DEPENDENCY_INCOMPLETE' }), false);
  assert.deepEqual(REWIND_STAGES.slice(-3), ['tactical-design', 'interface', 'to-ticket']);

  // Pre-spec: discover was reopened for tactical-design; requirements completed before.
  const mark = stale('discover', 'tactical-design', ['discover', 'requirements', 'tactical-design']);
  const stages = Object.fromEntries(PRE_SPEC_STAGES.map((id) => [id, { ...done }]));
  stages.requirements = { ...done, stale: mark };
  stages['tactical-design'] = { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result_ref: 'r', stale: mark };
  // A stage that already recorded a result normally resumes freely; a stale one does not.
  assert.equal(nextRequiredPreSpecStage(stages, 'requirements'), null, 'the first stale stage follows a current one');
  assert.match(preSpecOrderViolation(stages, 'tactical-design'), /tactical-design cannot start before requirements: requirements is stale, because discover was reopened for tactical-design\. Re-run the stale stages in order/);
  assert.equal(nextRequiredPreSpecStage(stages, 'tactical-design'), 'requirements');
  stages.requirements = { ...done };
  assert.equal(nextRequiredPreSpecStage(stages, 'tactical-design'), null);

  // Legacy state: the old tactical parts collapse into tactical-design, and every old owner id maps to it.
  for (const id of ['domain-model', 'aggregate-design', 'application-service', 'context-boundary', 'domain-service', 'integration-design']) assert.equal(canonicalStageId(id), 'tactical-design', id);
  const ok = { status: 'completed', code: 'OK' };
  const before = Object.fromEntries(['discover', 'requirements', 'domain-model', 'aggregate-design', 'application-service', 'context-boundary'].map((id) => [id, { ...ok }]));
  // Parts that completed before domain-service and integration-design were merged leave tactical-design to run again.
  const migrated = legacyMergedStages(before)['tactical-design'];
  assert.equal(migrated.stale.reopened_for, 'merged-domain-service');
  assert.equal(isCurrentStage(migrated), false);
  const withService = legacyMergedStages({ ...before, 'domain-service': { ...ok }, 'integration-design': { ...ok } })['tactical-design'];
  assert.equal(isCurrentStage(withService), true);
  assert.equal(preSpecOrderViolation({ ...before, 'domain-service': { ...ok }, 'integration-design': { ...ok } }, 'tactical-design'), null);

  // Tactical implementation: tickets cannot start on a stale upstream.
  const flow = { ...Object.fromEntries(PRE_SPEC_STAGES.map((id) => [id, { ...done }])), interface: { ...done, stale: stale('tactical-design', 'to-ticket', ['tactical-design', 'interface', 'to-ticket']) } };
  assert.match(tacticalImplementationOrderViolation(flow, 'to-ticket'), /to-ticket cannot start before interface: its result is stale because tactical-design was reopened for to-ticket/);
  assert.match(tacticalImplementationOrderViolation({ ...flow, 'to-ticket': { ...done } }, 'tactical-code'), /tactical-code cannot start before interface/);
  flow.interface = { ...done };
  assert.equal(tacticalImplementationOrderViolation(flow, 'to-ticket'), null);
});

test('a blocked dependency result must name an earlier owner and the gap', () => {
  const check = (skill, result, status = 'blocked', code = 'DEPENDENCY_INCOMPLETE') => dependencyOwnerErrors({ skill, raw: { status, code, result } });
  assert.deepEqual(check('interface', { owner_stage: 'tactical-design', dependency_gap: '로그아웃 operation이 없다' }), null);
  assert.equal(check('interface', { owner_stage: null, dependency_gap: null })[0].path, '$.result.owner_stage');
  assert.equal(check('interface', { dependency_gap: 'x' })[0].missing, true);
  assert.equal(check('interface', { owner_stage: 'interface', dependency_gap: 'x' })[0].path, '$.result.owner_stage', 'a stage cannot own its own gap');
  assert.equal(check('interface', { owner_stage: 'to-ticket', dependency_gap: 'x' })[0].path, '$.result.owner_stage', 'a later stage cannot own it');
  assert.deepEqual(check('to-ticket', { owner_stage: 'interface', dependency_gap: 'The user decision is not recorded in api.md.' }), null, 'to-ticket can return a design gap to its earlier owner');
  assert.equal(check('to-ticket', { owner_stage: 'to-ticket', dependency_gap: 'x' })[0].path, '$.result.owner_stage', 'to-ticket cannot own an upstream dependency gap');
  assert.equal(check('tactical-design', { owner_stage: 'requirements', dependency_gap: '' })[0].path, '$.result.dependency_gap');
  assert.equal(check('interface', { owner_stage: 'frontend-design-brief', dependency_gap: 'frontend_design_brief artifact is missing' }), null, 'interface hands off to the frontend design brief by name');
  assert.equal(check('interface', { owner_stage: null, dependency_gap: null })[0].path, '$.result.owner_stage', 'the handoff never leaves owner_stage null');
  assert.match(check('interface', { owner_stage: null })[0].expected, /frontend-design-brief/);
  assert.equal(check('implement-wrapper', { owner_stage: null }), null);
  assert.equal(check('to-ticket', {}, 'completed', 'OK'), null);
  assert.equal(check('to-ticket', {}, 'blocked', 'INPUT_MISSING'), null);
  assert.equal(check('interface', {}, 'blocked', 'INPUT_MISSING'), null);
});

test('implementation-stage design gap reopens its owner and revalidates published tickets', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const state = { current_stage: 'tactical-code', stages: {} };
  for (const stage of ['interface', 'to-ticket']) state.stages[stage] = { ...done };
  // ADR-016 D3c: the published plan set is recorded on to-ticket; marking it stale makes publication redo after the rerun.
  state.stages['to-ticket'].publication = { status: 'completed', to_ticket_execution_id: done.execution_id, published_issues: [] };
  state.stages['tactical-code'] = { execution_id: 'blocked-code', status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result_ref: 'runtime/executions/blocked-code/result.json' };
  const path = join(workspace, '.io/runtime/executions/blocked-code/result.json');
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify({ owner_stage: 'interface', dependency_gap: 'The vector storage contract is missing.' }));
  const result = await resolveReopen({ root: workspace, session: join(workspace, '.io'), state, ownerStage: 'interface', blockedExecutionId: 'blocked-code' });
  assert.deepEqual(result.mark, ['to-ticket', 'tactical-code']);
  assert.deepEqual(result.stale.rerun_order, ['interface', ...result.mark]);
  assert.match(result.feedback, /vector storage contract/);
  assert.equal(dependencyOwnerErrors({ skill: 'tactical-code', raw: { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result: { owner_stage: 'interface', dependency_gap: 'missing contract' } } }), null);
});

test('a later stage finished before the blocked stage reran is outdated: the reopen reruns it instead of refusing', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const executionId = 'design-gap';
  const state = { current_stage: 'tactical-design', stages: {
    requirements: { ...done },
    'tactical-design': { execution_id: executionId, status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', started_at: '2026-01-02T00:00:00.000Z', result_ref: `runtime/executions/${executionId}/result.json` },
    interface: { ...done, finished_at: '2026-01-01T00:00:00.000Z' },
  } };
  const directory = join(workspace, '.io/runtime/executions', executionId);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'result.json'), JSON.stringify({ owner_stage: 'requirements', dependency_gap: 'EX-1 and AC-2 disagree.' }));
  const reopen = () => resolveReopen({ root: workspace, session: join(workspace, '.io'), state, ownerStage: 'requirements', blockedExecutionId: executionId });
  const result = await reopen();
  assert.deepEqual(result.mark, ['tactical-design', 'interface']);
  assert.deepEqual(result.stale.rerun_order, ['requirements', 'tactical-design', 'interface']);
  state.stages.interface.finished_at = '2026-01-03T00:00:00.000Z';
  await assert.rejects(reopen(), (error) => /interface has already started/.test(error.message));
});

test('a user revision of tactical design marks every finished later stage stale and keeps existing marks', () => {
  const earlier = stale('interface', 'tactical-code', ['interface', 'to-ticket', 'tactical-code']);
  const state = { stages: { 'tactical-design': { ...done }, interface: { ...done }, 'to-ticket': { ...done, stale: earlier } } };
  markUserRevisionDownstream(state, 'tactical-design', 'design-revision', '2026-01-02T00:00:00.000Z');
  assert.equal(state.stages.interface.stale.reason, 'user_revision');
  assert.equal(state.stages.interface.stale.reopened_for, 'design-revision');
  assert.deepEqual(state.stages.interface.stale.rerun_order, ['tactical-design', 'interface']);
  assert.equal(state.stages['to-ticket'].stale, earlier);
  assert.equal(state.stages['tactical-design'].stale, undefined);
});

test('a stale blocked implementation does not prevent its interface from reopening tactical design', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const executionId = 'interface-gap';
  const state = { current_stage: 'interface', stages: {
    'tactical-design': { ...done },
    interface: { execution_id: executionId, status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result_ref: `runtime/executions/${executionId}/result.json` },
    'tactical-code': { execution_id: 'code-gap', status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', stale: stale('interface', 'tactical-code', ['interface', 'to-ticket', 'tactical-code']) },
  } };
  const directory = join(workspace, '.io/runtime/executions', executionId);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'result.json'), JSON.stringify({ owner_stage: 'tactical-design', dependency_gap: 'Missing integration boundary.' }));
  const reopen = () => resolveReopen({ root: workspace, session: join(workspace, '.io'), state, ownerStage: 'tactical-design', blockedExecutionId: executionId });
  const result = await reopen();
  assert.equal(result.owner_stage, 'tactical-design');
  assert.deepEqual(result.mark, ['interface']);
  assert.ok(state.stages['tactical-code'].stale, 'the implementation history remains stale');
  delete state.stages['tactical-code'].stale;
  await assert.rejects(reopen(), (error) => /tactical-code has already started/.test(error.message));
  state.stages['tactical-code'].status = 'running';
  await assert.rejects(reopen(), (error) => /tactical-code is still running/.test(error.message));
});

test('installed consumer: to-ticket can reopen a prior design owner when decomposition exposes a post-freeze gap', async (t) => {
  const flow = await consumerWorkflow(t, REQUEST);
  const { workspace } = flow;
  await writeFile(join(workspace, '.harness/harness.yaml'), SETUP);
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  for (const stage of REWIND_STAGES.slice(0, REWIND_STAGES.indexOf('to-ticket'))) {
    state.stages[stage] = { status: 'completed', code: 'OK', merged_duties: true, result_ref: `runtime/executions/${stage}/result.json` };
  }
  const executionId = 'ticket-design-gap';
  const resultPath = join(workspace, `.io/runtime/executions/${executionId}/result.json`);
  await mkdir(join(resultPath, '..'), { recursive: true });
  await writeFile(resultPath, JSON.stringify({
    status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', owner_stage: 'interface',
    dependency_gap: 'api.md lacks GET /data-bundles and GeoJSON rectangle-intersection behavior confirmed by the user.',
  }));
  state.current_stage = 'to-ticket';
  state.stages['to-ticket'] = { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', execution_id: executionId, result_ref: `runtime/executions/${executionId}/result.json` };
  await writeFile(statePath, JSON.stringify(state, null, 2) + '\n');

  const reopened = await resolveReopen({ root: workspace, session: join(workspace, '.io'), state, ownerStage: 'interface', blockedExecutionId: executionId });
  assert.equal(reopened.owner_stage, 'interface');
  assert.equal(reopened.blocked_stage, 'to-ticket');
  assert.deepEqual(reopened.mark, ['to-ticket'], 'the blocked ticket stage must be revalidated');
  assert.deepEqual(reopened.stale.rerun_order, ['interface', 'to-ticket']);
  assert.match(reopened.feedback, /api\.md lacks GET \/data-bundles/);
});

test('installed consumer: a stage blocked by ENVIRONMENT_UNAVAILABLE is retried with --feedback; refusals on other paths point to that relaunch', async (t) => {
  const flow = await consumerWorkflow(t, REQUEST);
  const { workspace, beginStage, submitStage, invoke } = flow;
  await writeFile(join(workspace, '.harness/harness.yaml'), SETUP);
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const state = async () => JSON.parse(await readFile(statePath, 'utf8'));
  const prepare = (...args) => spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-prepare-input.mjs'), '--verbose', ...args], { cwd: workspace, encoding: 'utf8' });
  const refused = (result) => { assert.notEqual(result.status, 0, result.stdout); return JSON.parse(result.stderr.trim().split('\n').pop()); };
  const seeded = await state();
  for (const stage of [...PRE_SPEC_STAGES.slice(0, PRE_SPEC_STAGES.indexOf('tactical-design'))]) seeded.stages[stage] = { status: 'completed', code: 'OK', merged_duties: true, execution_id: `seeded-${stage}`, finished_at: new Date(0).toISOString(), result_ref: `runtime/executions/${stage}/result.json` };
  await writeFile(statePath, JSON.stringify(seeded, null, 2) + '\n');

  const first = await beginStage('tactical-design');
  await submitStage(first, { status: 'blocked', code: 'ENVIRONMENT_UNAVAILABLE', summary: 'workspace preflight: tracker_status_unresolved', expectCommit: false });
  const blocked = invoke(workspace, 'harness-native-stage.mjs', ['finish', ...first.base]);
  assert.equal(blocked.code, 'ENVIRONMENT_UNAVAILABLE');
  assert.match(blocked.next, /launch --stage-id tactical-design --feedback /);
  assert.doesNotMatch(blocked.next, /Report the unblock condition/);
  assert.equal((await state()).stages['tactical-design'].code, 'ENVIRONMENT_UNAVAILABLE');

  const relaunchNext = 'launch --stage-id tactical-design --feedback';
  const attempts = [
    prepare('--stage-id', 'tactical-design', '--user-revision', 'true', '--feedback', 'x'),
    prepare('--stage-id', 'tactical-design', '--restart-requirements', 'true'),
    prepare('--stage-id', 'tactical-technology'),
    prepare('--stage-id', 'to-ticket', '--user-revision', 'true', '--feedback', 'scope narrowed'),
    prepare('--stage-id', 'to-ticket', '--restart', 'true'),
    prepare('--stage-id', 'tactical-api', '--user-revision', 'true', '--feedback', 'scope narrowed'),
  ].map(refused);
  for (const error of attempts) {
    assert.equal(error.user_decision, undefined, JSON.stringify(error));
    assert.equal(error.next.length, 1, JSON.stringify(error));
    assert.ok(error.next[0].includes(relaunchNext), `${error.code}: ${error.next[0]}`);
    assert.doesNotMatch(error.next[0], /--user-revision|--restart/);
  }
  assert.ok(attempts.some((error) => error.code === 'STAGE_ORDER'), JSON.stringify(attempts.map((error) => error.code)));

  // The relaunch is accepted, carries the user's instruction, and the stage runs again.
  const instruction = '로그아웃과 현재 세션 조회는 범위에서 제외한다';
  const relaunched = await beginStage('tactical-design', { extraArgs: ['--feedback', instruction] });
  assert.equal(relaunched.prepared.input.context.previous_result_note !== undefined, true);
  const feedback = JSON.parse(await readFile(join(workspace, `.io/runtime/executions/${relaunched.prepared.input.execution_id}/feedback.json`), 'utf8')).feedback;
  assert.ok(feedback.includes(instruction));
  assert.equal((await state()).stages['tactical-design'].status, 'running');
});

test('the merged domain-service stage is retired by the installer and its owner id maps to tactical-design', async () => {
  const { RETIRED_SKILL_NAMES, LEGACY_ASSETS } = await import('../.harness/src/installer/legacy-assets.mjs');
  assert.ok(RETIRED_SKILL_NAMES.has('domain-service'));
  assert.ok(LEGACY_ASSETS.some((asset) => asset.path === '.harness/internal-skills/domain-service/GUIDE.md' && asset.action === 'retire'));
  assert.equal(existsSync(join(sourceRoot, '.harness/internal-skills/domain-service/GUIDE.md')), false);
  assert.equal(canonicalStageId('domain-service'), 'tactical-design');
  assert.equal(TACTICAL_DESIGN_STAGES.includes('domain-service'), false);
});
