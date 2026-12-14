import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PRE_SPEC_STAGES, canonicalStageId, legacyMergedStages, REWIND_STAGES, TACTICAL_DESIGN_STAGES, isCurrentStage, nextRequiredPreSpecStage, preSpecOrderViolation, tacticalImplementationOrderViolation } from '../.harness/src/workflow/worktree-stages.mjs';
import { dependencyOwnerErrors, resolveReopen } from '../.harness/src/workflow/stage-reopen.mjs';
import { consumerWorkflow, SETUP, sourceRoot } from './support/consumer-workflow.mjs';
import { tacticalDesignFixture, throughRequirements } from './support/domain-model-fixture.mjs';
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

test('installed consumer: a blocked design decision stage reopens its owner forward and re-runs the stale stages in order', async (t) => {
  const flow = await consumerWorkflow(t, REQUEST);
  const { workspace, planSetId, treeGit, runStage, passDesignReviews, beginStage, submitStage, finishStage, invoke, tree } = flow;
  await writeFile(join(workspace, '.harness/harness.yaml'), SETUP);
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const state = async () => JSON.parse(await readFile(statePath, 'utf8'));
  const prepare = (...args) => spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-prepare-input.mjs'), '--verbose', ...args], { cwd: workspace, encoding: 'utf8' });
  const refused = (result, pattern) => { assert.notEqual(result.status, 0, result.stdout); assert.match(result.stderr, pattern, result.stderr); return JSON.parse(result.stderr.trim().split('\n').pop()); };
  // The tactical design flow is already done (the fixture stands in for its six stages); the decisions run for real.
  const seeded = await state();
  for (const stage of TACTICAL_DESIGN_STAGES) seeded.stages[stage] = { status: 'completed', code: 'OK', merged_duties: true, execution_id: `seeded-${stage}`, finished_at: new Date(0).toISOString(), result_ref: `runtime/executions/${stage}/result.json` };
  await writeFile(statePath, JSON.stringify(seeded, null, 2) + '\n');
  const designPath = `docs/specs/${planSetId}/tactical-design.md`;
  await mkdir(join(workspace, designPath, '..'), { recursive: true });
  await writeFile(join(workspace, designPath), '# 전술 설계\n\n## 4. Application Service\n\n| use case | 설명 |\n|---|---|\n| 로그인 | 세션을 연다 |\n');
  treeGit('add', 'docs'); treeGit('commit', '-qm', 'tactical design fixture');
  const impl = `docs/implementation/${planSetId}`;
  const api = `${impl}/api.md`, data = `${impl}/data.md`;
  const contract = await beginStage('interface');
  await submitStage(contract, { files: { [api]: '`POST /login`\n`POST /logout`\n`GET /session`\n', [data]: '`sessions` table\n' }, summary: 'API·데이터 계약' });
  await passDesignReviews(contract.prepared.input.execution_id);
  assert.equal(invoke(workspace, 'harness-native-stage.mjs', ['finish', ...contract.base]).status, 'completed');

  // to-ticket finds that logout and the session query have no interface operation.
  const ticket = await beginStage('to-ticket');
  const blockedId = ticket.prepared.input.execution_id;
  const gap = '로그아웃과 현재 세션 조회 API에 대응하는 operation·호출·transaction 경계가 application-service 설계에 없다';
  await submitStage(ticket, { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', summary: '설계 빈틈', resultExtra: { owner_stage: null, dependency_gap: null } });
  const missingOwner = finishStage(ticket);
  assert.equal(missingOwner.status, 1, missingOwner.stdout);
  assert.deepEqual(JSON.parse(missingOwner.stdout).errors.map((error) => error.path), ['$.result.owner_stage'], 'a block without its owner is returned to the subagent');
  await submitStage(ticket, { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', summary: '설계 빈틈', resultExtra: { owner_stage: 'interface', dependency_gap: gap } });
  const blocked = invoke(workspace, 'harness-native-stage.mjs', ['finish', ...ticket.base]);
  assert.equal(blocked.code, 'DEPENDENCY_INCOMPLETE');
  assert.equal(blocked.result.owner_stage, 'interface');
  assert.match(blocked.next, new RegExp(`launch --stage-id interface --reopen-for ${blockedId}`));
  assert.match(blocked.next, /Do not ask the user/);
  assert.equal((await state()).stages['to-ticket'].stale, undefined, 'nothing is marked until the owner is reopened');

  // Refusals, each with an actionable explanation; none records anything.
  assert.match(refused(prepare('--stage-id', 'tactical-design', '--reopen-for', blockedId), /names interface as the owner, not tactical-design/).next[0], new RegExp(`--stage-id interface --reopen-for ${blockedId}`));
  refused(prepare('--stage-id', 'interface', '--reopen-for', blockedId, '--feedback', 'x'), /must be requested with --stage-id only/);
  refused(prepare('--stage-id', 'interface', '--reopen-for', 'no-such-execution'), /no stage has execution no-such-execution/);
  refused(prepare('--stage-id', 'to-ticket', '--reopen-for', blockedId), /does not come after to-ticket/);
  refused(prepare('--stage-id', 'tactical-code', '--reopen-for', blockedId), /cannot be reopened/);
  assert.equal(refused(prepare('--stage-id', 'interface', '--reopen-for', 'bad id'), /invalid blocked execution id/).code, 'REOPEN_REFUSED');
  refused(prepare('--stage-id', 'to-ticket', '--restart-requirements', 'true'), /Restart target must be a requirements or tactical design stage/);
  assert.ok(Object.values((await state()).stages).every((entry) => !entry.stale), 'refusals mark nothing');

  // Reopen the owner: nothing is rolled back, the downstream stages become stale.
  const headBefore = treeGit('rev-parse', 'HEAD').trim();
  const apiBefore = await readFile(join(workspace, api), 'utf8');
  const reopened = await beginStage('interface', { extraArgs: ['--reopen-for', blockedId] });
  assert.equal(treeGit('rev-parse', 'HEAD').trim(), headBefore, 'no commit is rewound');
  assert.equal(await readFile(join(workspace, api), 'utf8'), apiBefore, 'the document is not rolled back');
  assert.equal(treeGit('status', '--porcelain', '--untracked-files=all').trim(), '', 'the worktree is untouched');
  const marked = await state();
  assert.equal(marked.stages.interface.status, 'running');
  assert.equal(marked.stages.interface.stale, undefined, 'the owner itself is not stale');
  assert.equal(marked.stages['tactical-design'].stale, undefined);
  assert.deepEqual({ ...marked.stages['to-ticket'].stale, marked_at: undefined }, { owner_stage: 'interface', blocked_stage: 'to-ticket', reopened_for: blockedId, rerun_order: ['interface', 'to-ticket'], marked_at: undefined });
  const input = reopened.prepared.input;
  assert.deepEqual(input.context.reopen, { reason: 'dependency_gap', owner_stage: 'interface', blocked_stage: 'to-ticket', blocked_execution_id: blockedId, rerun_order: ['interface', 'to-ticket'] });
  assert.ok(input.input_refs.some((ref) => ref.kind === 'dependency_gap_result' && ref.path.includes(blockedId)));
  assert.ok(input.input_refs.some((ref) => ref.kind === 'previous_execution_result'));
  const feedback = JSON.parse(await readFile(join(tree.worktree_ref, '..', `runtime/executions/${input.execution_id}/feedback.json`), 'utf8').catch(() => readFile(join(workspace, `.io/runtime/executions/${input.execution_id}/feedback.json`), 'utf8'))).feedback;
  assert.ok(feedback.includes(gap) && /edit|Edit/.test(feedback) && /do not start from scratch/.test(feedback));
  // The owner is still running: the order guard keeps the stale stages closed.
  refused(prepare('--stage-id', 'to-ticket'), /to-ticket cannot start before interface/);

  // The owner edits forward and completes.
  await submitStage(reopened, { files: { [api]: `${apiBefore}\`DELETE /session\` 로그아웃 (application-service: LogoutUseCase)\n` }, summary: '로그아웃·세션 조회 계약 보강' });
  await passDesignReviews(reopened.prepared.input.execution_id);
  const ownerDone = invoke(workspace, 'harness-native-stage.mjs', ['finish', ...reopened.base]);
  assert.equal(ownerDone.status, 'completed');
  assert.match(ownerDone.next, /Do not start to-ticket yet/);
  assert.match(treeGit('show', '--', api), /DELETE \/session/, 'the owner commit holds the forward edit');
  // The old block can no longer be used to reopen again, and the downstream stages stay in order.
  refused(prepare('--stage-id', 'interface', '--reopen-for', blockedId), /not its latest blocked/);
  refused(prepare('--stage-id', 'tactical-code', '--plan', 'any-ticket'), /tactical-code cannot start before to-ticket/);
  assert.ok((await state()).stages['to-ticket'].stale, 'the downstream result stays stale until it is re-run');

  // to-ticket, the blocked stage, is re-run last with a note that its upstream changed, from its own blocked result.
  const rerun = await beginStage('to-ticket');
  assert.equal(rerun.prepared.input.context.previous_result_note !== undefined, true);
  const rerunFeedback = JSON.parse(await readFile(join(workspace, `.io/runtime/executions/${rerun.prepared.input.execution_id}/feedback.json`), 'utf8')).feedback;
  assert.match(rerunFeedback, /Upstream changed: interface was reopened for to-ticket/);
  assert.equal((await state()).stages['to-ticket'].stale, undefined, 'a new execution clears the stale mark');

  assert.ok(Object.values(await state().then((value) => value.stages)).every((entry) => !entry.stale), 'no stage is stale once every one was re-run');
});

test('update restores the rewind module of an installed consumer, Doctor requires it and Git ignores it', async (t) => {
  const { primary } = await consumerWorkflow(t, REQUEST);
  const module = '.harness/src/workflow/stage-reopen.mjs';
  const git = (...args) => spawnSync('git', ['-C', primary, ...args], { encoding: 'utf8' }).stdout;
  assert.equal(await readFile(join(primary, module), 'utf8'), await readFile(join(sourceRoot, module), 'utf8'), 'a fresh install has the module');
  await unlink(join(primary, module));
  const lockPath = join(primary, '.harness/harness-lock.json');
  const lock = JSON.parse(await readFile(lockPath, 'utf8'));
  delete lock.files[module];
  await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  assert.ok((await runDoctor({ root: primary, sourceRoot })).diagnostics.some((item) => item.code === 'execution_asset_missing' && item.path === join(primary, module)), 'Doctor requires the module');
  assert.ok(!existsSync(join(primary, module)));
  await updateProject({ sourceRoot, targetRoot: primary });
  assert.equal(await readFile(join(primary, module), 'utf8'), await readFile(join(sourceRoot, module), 'utf8'), 'update installs the module');
  assert.ok(JSON.parse(await readFile(lockPath, 'utf8')).files[module], 'update records it');
  assert.equal((await runDoctor({ root: primary, sourceRoot })).diagnostics.some((item) => item.code === 'execution_asset_missing'), false);
  assert.match(git('check-ignore', '-v', module), /info\/exclude/);
  assert.equal(git('status', '--short', '--untracked-files=all').trim(), '', 'Harness-owned files stay out of Git status');
  const installed = await readFile(join(primary, '.codex/skills/orchestrator/references/dispatch.md'), 'utf8');
  assert.match(installed, /workflow-rewind/, 'the installed orchestrator guidance carries the rewind rule');
});

test('installed consumer: every refusal after a blocked DEPENDENCY_INCOMPLETE points to the rewind', async (t) => {
  const flow = await consumerWorkflow(t, REQUEST);
  const { workspace, planSetId, treeGit, runStage, beginStage, submitStage, invoke } = flow;
  await writeFile(join(workspace, '.harness/harness.yaml'), SETUP);
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const state = async () => JSON.parse(await readFile(statePath, 'utf8'));
  const prepare = (...args) => spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-prepare-input.mjs'), '--verbose', ...args], { cwd: workspace, encoding: 'utf8' });
  const refused = (result) => { assert.notEqual(result.status, 0, result.stdout); return JSON.parse(result.stderr.trim().split('\n').pop()); };
  const seeded = await state();
  for (const stage of TACTICAL_DESIGN_STAGES) seeded.stages[stage] = { status: 'completed', code: 'OK', merged_duties: true, execution_id: `seeded-${stage}`, finished_at: new Date(0).toISOString(), result_ref: `runtime/executions/${stage}/result.json` };
  await writeFile(statePath, JSON.stringify(seeded, null, 2) + '\n');
  const designPath = `docs/specs/${planSetId}/tactical-design.md`;
  await mkdir(join(workspace, designPath, '..'), { recursive: true });
  await writeFile(join(workspace, designPath), '# 전술 설계\n');
  treeGit('add', 'docs'); treeGit('commit', '-qm', 'tactical design fixture');
  const impl = `docs/implementation/${planSetId}`;
  const ticket = await beginStage('interface');
  const blockedId = ticket.prepared.input.execution_id;
  await submitStage(ticket, { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', summary: '설계 빈틈: tactical-design에 operation이 없다', resultExtra: { owner_stage: 'tactical-design', dependency_gap: '로그아웃 operation이 없다' } });
  assert.equal(invoke(workspace, 'harness-native-stage.mjs', ['finish', ...ticket.base]).code, 'DEPENDENCY_INCOMPLETE');

  const reopenNext = `launch --stage-id tactical-design --reopen-for ${blockedId}`;
  const attempts = () => [
    prepare('--stage-id', 'tactical-design', '--user-revision', 'true', '--feedback', 'x'),
    prepare('--stage-id', 'tactical-design', '--restart-requirements', 'true'),
    prepare('--stage-id', 'to-ticket'),
  ].map(refused);
  const check = (errors, expected) => {
    for (const error of errors) {
      assert.equal(error.user_decision, undefined, JSON.stringify(error));
      assert.equal(error.next.length, 1, JSON.stringify(error));
      assert.ok(error.next[0].includes(expected), `${error.code}: ${error.next[0]}`);
    }
  };
  const withOwner = attempts();
  assert.ok(withOwner.some((error) => error.code === 'PREVIOUS_RESULT_MISSING' || error.code === 'PREVIOUS_UNRESOLVED'));
  assert.ok(withOwner.some((error) => error.code === 'RESTART_REFUSED'));
  check(withOwner, reopenNext);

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

test('installed consumer: a second rewind accepts stale downstream results and refuses a current ticket plan or publication', async (t) => {
  const flow = await consumerWorkflow(t, REQUEST);
  const { workspace, planSetId, treeGit, runStage, beginStage, submitStage, invoke } = flow;
  await writeFile(join(workspace, '.harness/harness.yaml'), SETUP);
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const state = async () => JSON.parse(await readFile(statePath, 'utf8'));
  const prepare = (...args) => spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-prepare-input.mjs'), '--verbose', ...args], { cwd: workspace, encoding: 'utf8' });
  // A real discover → requirements → tactical-design run gives the reopened owner a prior execution.
  const { approval } = await throughRequirements(flow, REQUEST);
  const designPath = flow.specPath('tactical-design.md');
  await runStage('tactical-design', { extraArgs: approval, files: { [designPath]: tacticalDesignFixture().document }, artifacts: [{ path: designPath, kind: 'tactical_design' }] });
  const impl = `docs/implementation/${planSetId}`;
  const ticket = await beginStage('interface');
  const blockedId = ticket.prepared.input.execution_id;
  await submitStage(ticket, { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', summary: '설계 빈틈', resultExtra: { owner_stage: 'tactical-design', dependency_gap: '인증 연동 기술 계약이 없다' } });
  assert.equal(invoke(workspace, 'harness-native-stage.mjs', ['finish', ...ticket.base]).code, 'DEPENDENCY_INCOMPLETE');

  const seed = async (stages) => {
    const current = await state();
    for (const id of ['to-ticket']) delete current.stages[id];
    Object.assign(current.stages, stages);
    await writeFile(statePath, JSON.stringify(current, null, 2) + '\n');
  };
  const stale = { owner_stage: 'requirements', blocked_stage: 'interface', reopened_for: 'old', rerun_order: [], marked_at: '2026-01-01T00:00:00.000Z' };
  const refusedStarted = (result) => { assert.notEqual(result.status, 0, result.stdout); assert.match(result.stderr, /to-ticket has already started/); };
  const reopen = () => prepare('--stage-id', 'tactical-design', '--reopen-for', blockedId);

  // A current completed to-ticket still refuses.
  await seed({ 'to-ticket': { status: 'completed', code: 'OK', result_ref: 'runtime/executions/to-ticket/result.json' } });
  refusedStarted(reopen());

  await seed({
    'to-ticket': { status: 'blocked', code: 'INPUT_MISSING', stale, result_ref: 'runtime/executions/to-ticket/result.json' },
  });
  const accepted = await beginStage('tactical-design', { extraArgs: ['--reopen-for', blockedId] });
  assert.equal(accepted.prepared.input.context.reopen.owner_stage, 'tactical-design');
  const during = await state();
  assert.deepEqual(during.stages['to-ticket'].stale, stale);
  assert.ok(accepted.started.feedback_path);
  assert.equal(during.stages['tactical-design'].revalidation_tree, treeGit('rev-parse', 'HEAD^{tree}').trim(), treeGit('status', '--short'));
  // The revalidation finds nothing to change and declares the same unchanged design.
  await submitStage(accepted, { artifacts: [{ path: designPath, kind: 'tactical_design' }] });
  const finished = invoke(workspace, 'harness-native-stage.mjs', ['finish', ...accepted.base]);
  const after = await state();
  const resultFor = async (entry) => JSON.parse(await readFile(join(workspace, '.io', entry.result_ref), 'utf8'));
  const { execution_id: beforeId, ...before } = await resultFor(during.stages['tactical-design'].attempts.at(-1));
  const { execution_id: afterId, ...final } = await resultFor(after.stages['tactical-design']);
  assert.notEqual(beforeId, afterId);
  assert.deepEqual(final, before);
  assert.match(finished.next, /harness\.mjs next/);
  assert.equal(after.stages.interface.stale.reopened_for, blockedId, 'the blocked execution still needs a new run');
  assert.deepEqual(after.stages['to-ticket'].stale, stale, 'stale marks from another rewind stay intact');
});

test('the merged domain-service stage is retired by the installer and its owner id maps to tactical-design', async () => {
  const { RETIRED_SKILL_NAMES, LEGACY_ASSETS } = await import('../.harness/src/installer/legacy-assets.mjs');
  assert.ok(RETIRED_SKILL_NAMES.has('domain-service'));
  assert.ok(LEGACY_ASSETS.some((asset) => asset.path === '.harness/internal-skills/domain-service/GUIDE.md' && asset.action === 'retire'));
  assert.equal(existsSync(join(sourceRoot, '.harness/internal-skills/domain-service/GUIDE.md')), false);
  assert.equal(canonicalStageId('domain-service'), 'tactical-design');
  assert.equal(TACTICAL_DESIGN_STAGES.includes('domain-service'), false);
});
