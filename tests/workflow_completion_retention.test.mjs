import './support/trusted-codex-home.mjs';
import { bindNativeReviewer } from './support/native-reviewer.mjs';
import { codexUserPrompt } from './support/codex-user-prompt.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { protectLocalInstallArtifacts } from '../.harness/src/installer/local-exclude.mjs';
import { updateProject } from '../.harness/src/installer/update.mjs';
import { seedTicketReviews } from './support/ticket-reviews.mjs';
import { updatePlanReview } from '../.harness/src/workflow/plan-review.mjs';
import { TACTICAL_DESIGN_STAGES } from '../.harness/src/workflow/worktree-stages.mjs';
import { writeExecutionInput } from '../.harness/src/workflow/execution-input.mjs';
import { createWorkflowWorktree, finishWorkflowWorktree } from '../.harness/src/workflow/worktrees.mjs';

test('installed to-ticket completion preserves its owned worktree and visible artifacts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-completion-retention-'));
  let tree;
  try {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'Contract'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'contract@example.test'], { cwd: root });
    const files = {
      'CONTEXT.md': '# Context\n',
      'CONTEXT-MAP.md': '# Context map\n',
      '.harness/agents/EXEC.md': '',
      '.harness/agents/execution.json': '{}\n',
      'docs/contracts/product.md': '',
      'docs/contracts/architecture.md': '',
      'docs/contracts/manifest.json': '{}\n',
      'docs/contracts/architecture.html': '',
    };
    for (const [path, content] of Object.entries(files)) {
      await mkdir(join(root, path, '..'), { recursive: true });
      await writeFile(join(root, path), content);
    }
    const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
    await protectLocalInstallArtifacts(root, sourceRoot);
    await updateProject({ sourceRoot, targetRoot: root, initialize: true });
    await updateProject({ sourceRoot, targetRoot: root });
    execFileSync('git', ['add', 'CONTEXT.md', 'CONTEXT-MAP.md', 'docs', '.harness/agents', '.gitignore'], { cwd: root });
    execFileSync('git', ['commit', '-m', 'Consumer setup baseline'], { cwd: root });
    tree = await createWorkflowWorktree({ workspace_root: root, plan_set_id: 'calculator' });

    await writeFile(join(tree.workspace, '.harness/harness.yaml'), 'tracker:\n  mode: local-markdown\n  local_markdown:\n    directory: docs/plans\n');
    for (const path of ['docs/specs/calculator/request.md', 'docs/specs/calculator/requirements.md', 'docs/specs/calculator/tactical-design.md', 'docs/implementation/calculator/data.md']) {
      await mkdir(join(tree.workspace, path, '..'), { recursive: true });
      await writeFile(join(tree.workspace, path), `# ${path}\n`);
    }
    await mkdir(join(tree.workspace, 'docs/plans/calculator'), { recursive: true });
    await writeFile(join(tree.workspace, 'docs/plans/calculator/plans.md'), '# Plan set\nTactical design: `docs/specs/calculator/tactical-design.md`\n\n| ticket | 의존성 |\n|---|---|\n| [calculator](calculator.md) | 없음 |\n');
    const ticket = 'docs/plans/calculator/calculator.md';
    await writeFile(join(tree.workspace, ticket), '---\nstatus: planned\n---\n# Calculator\n\n## 의존성\n\n없음\n');

    const { recordExecutionState } = await import(new URL(`file://${join(tree.workspace, '.harness/src/workflow/execution-state.mjs')}`));
    const statePath = join(tree.session_directory, 'runtime/orchestrator/state.json');
    for (const skill of ['workflow-compose', 'requirements-fix', 'to-ticket']) {
      const input = { skill, execution_id: skill, session_directory: tree.session_directory, context: { worktree_ref: join(tree.session_directory, 'worktree.json') } };
      const binding = { model: 'example', reasoning_effort: 'low' };
      await recordExecutionState({ root: tree.workspace, input, binding, status: 'running' });
      if (skill === 'to-ticket') {
        await recordExecutionState({ root: tree.workspace, input, binding, status: 'action_required', code: 'REVIEW_REQUIRED' });
        const savedEnvironment = Object.fromEntries(['HARNESS_WORKSPACE_ROOT', 'HARNESS_STAGE_EXECUTION_ID'].map((key) => [key, process.env[key]]));
        try {
          process.env.HARNESS_WORKSPACE_ROOT = tree.workspace;
          process.env.HARNESS_STAGE_EXECUTION_ID = input.execution_id;
          await seedTicketReviews(tree.workspace, 'calculator');
          const planAdmission = await updatePlanReview({ root: tree.workspace, planSetId: 'calculator', action: 'begin' });
          await bindNativeReviewer({ root: tree.workspace, scope: 'plan-calculator', attemptId: planAdmission.attempt_id, executionId: input.execution_id, reviewerId: 'plan-reviewer', parentSessionId: 'plan-author' });
          await updatePlanReview({ root: tree.workspace, planSetId: 'calculator', action: 'record', attemptId: planAdmission.attempt_id, review: { reviewer_id: 'plan-reviewer', author_ids: ['plan-author'], fork_turns: 'none', verdict: 'pass', inputs: planAdmission.inputs, findings: [] } });
        } finally {
          for (const [key, value] of Object.entries(savedEnvironment)) value === undefined ? delete process.env[key] : process.env[key] = value;
        }
        await recordExecutionState({ root: tree.workspace, input, binding, status: 'running' });
      }
      await recordExecutionState({ root: tree.workspace, input, binding, status: 'completed', code: 'OK' });
    }
    assert.equal(JSON.parse(await readFile(statePath, 'utf8')).status, 'waiting');
    // The ticket stages belong to the tactical flow: the settled design and decisions precede them.
    const settledState = JSON.parse(await readFile(statePath, 'utf8'));
    // ADR-016 D3c: the runner publishes after the approved to-ticket and records it on that entry.
    settledState.stages['to-ticket'].publication = { status: 'completed', to_ticket_execution_id: settledState.stages['to-ticket'].execution_id, published_issues: [] };
    for (const stage of [...TACTICAL_DESIGN_STAGES, 'interface']) settledState.stages[stage] = { status: 'completed', code: 'OK', execution_id: `seeded-${stage}`, finished_at: new Date(0).toISOString(), result_ref: `runtime/executions/${stage}/result.json`, ...(stage === 'aggregate-design' || stage === 'context-boundary' ? { merged_duties: true } : {}) };
    await mkdir(join(tree.session_directory, 'runtime/executions/interface'), { recursive: true });
    await writeFile(join(tree.session_directory, 'runtime/executions/interface/result.json'), JSON.stringify({ artifacts: [], summary: 'UI 없음' }));
    await writeFile(statePath, JSON.stringify(settledState, null, 2));

    const completionPath = execFileSync(process.execPath, [join(tree.workspace, '.harness/scripts/harness-session-output.mjs'), '--root', tree.workspace, '--path', 'runtime/to-ticket/completion-state.json'], { cwd: tree.workspace, encoding: 'utf8' }).trim();
    await writeFile(completionPath, JSON.stringify({
      workspace_root: tree.workspace,
      ticket_id: 'calculator',
      plan_set_id: 'calculator',
      plan_review: { plan_set_id: 'calculator', phase: 'planning' },
      tracker_sync: { ticket_refs: [ticket] },
    }));
    const args = [join(tree.workspace, '.harness/scripts/harness-workflow-complete.mjs'), '--root', tree.workspace, '--workflow', 'to-ticket', '--worktree-id', tree.worktree_id, '--base-ref', tree.head, '--state', 'runtime/to-ticket/completion-state.json'];
    const intermediate = JSON.parse(execFileSync(process.execPath, args, { cwd: tree.workspace, encoding: 'utf8' }));
    assert.equal(intermediate.state, 'completed');
    assert.equal(intermediate.final_workflow, false);
    assert.equal(JSON.parse(await readFile(statePath, 'utf8')).status, 'waiting');
    const planBefore = await readFile(join(tree.workspace, ticket), 'utf8');
    await writeFile(join(tree.workspace, ticket), `${planBefore}\nChanged requirement\n`);
    assert.notEqual(spawnSync(process.execPath, [...args, '--final-workflow'], { cwd: tree.workspace }).status, 0);
    assert.equal(JSON.parse(await readFile(statePath, 'utf8')).status, 'waiting');
    await writeFile(join(tree.workspace, ticket), planBefore);
    const completed = JSON.parse(execFileSync(process.execPath, [...args, '--final-workflow'], { cwd: tree.workspace, encoding: 'utf8' }));

    assert.equal(completed.state, 'completed', JSON.stringify(completed.verdict));
    assert.equal(completed.final_workflow, true);
    assert.equal(JSON.parse(await readFile(statePath, 'utf8')).status, 'completed');
    assert.equal(JSON.parse(await readFile(statePath, 'utf8')).current_stage, 'to-ticket');
    const progress = JSON.parse(await readFile(join(tree.session_directory, 'runtime/orchestrator/progress.json'), 'utf8'));
    assert.equal(progress.status, 'completed');
    assert.equal(progress.counts.completed, 3 + TACTICAL_DESIGN_STAGES.length + 1, 'three recorded stages, the settled design stages and the interface decision stage');
    execFileSync(process.execPath, [...args, '--final-workflow'], { cwd: tree.workspace });
    assert.equal(JSON.parse(await readFile(statePath, 'utf8')).status, 'completed');
    assert.deepEqual(completed.worktree_retained, { state: 'preserved', workspace_root: tree.workspace });
    assert.equal(JSON.parse(await readFile(join(tree.session_directory, 'worktree.json'), 'utf8')).state, 'active');
    assert.ok(execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: root, encoding: 'utf8' }).includes(tree.workspace));
    const status = execFileSync('git', ['status', '--short', '--untracked-files=all'], { cwd: tree.workspace, encoding: 'utf8' });
    assert.match(status, /docs\/(plans|specs)\//);
    assert.doesNotMatch(status, /\.io\/|\.harness\/src\//);
    assert.match(execFileSync('git', ['check-ignore', '-v', '.io/runtime/orchestrator/state.json'], { cwd: tree.workspace, encoding: 'utf8' }), /\.io/);
    assert.equal(execFileSync('git', ['status', '--short', '--untracked-files=all'], { cwd: root, encoding: 'utf8' }), '');
    assert.match(await readFile(join(tree.workspace, ticket), 'utf8'), /# Calculator/);

    const specBeforeRestart = await readFile(join(tree.workspace, 'docs/specs/calculator/tactical-design.md'));
    await writeFile(join(tree.workspace, 'application-owned.txt'), 'keep visible');
    const restartState = JSON.parse(await readFile(statePath, 'utf8'));
    delete restartState.stages['to-ticket'].publication;
    restartState.status = 'waiting';
    restartState.current_stage = 'to-ticket';
    restartState.stages['to-ticket'].status = 'waiting';
    // Its native subagent has reported the end, which is the evidence that the stage stopped.
    Object.assign(restartState.stages['to-ticket'], { native_managed: true, native_finished: true });
    restartState.stages['to-ticket'].result_ref = 'runtime/executions/to-ticket/result.json';
    restartState.stages['workflow-compose'].result_ref = 'runtime/executions/workflow-compose/result.json';
    await writeFile(statePath, JSON.stringify(restartState, null, 2));
    await writeExecutionInput(tree.workspace, { schema_version: 1, skill: 'workflow-compose', execution_id: 'workflow-compose', scope: 'test', input_refs: [], context: { worktree_ref: join(tree.session_directory, 'worktree.json') } }, 'calculator');
    await mkdir(join(tree.session_directory, 'runtime/executions/workflow-compose'), { recursive: true });
    await writeFile(join(tree.session_directory, 'runtime/executions/workflow-compose/result.json'), JSON.stringify({ worktree_ref: join(tree.session_directory, 'worktree.json') }));
    await mkdir(join(tree.session_directory, 'runtime/executions/to-ticket'), { recursive: true });
    const restart = JSON.parse(execFileSync(process.execPath, [join(tree.workspace, '.harness/scripts/harness-prepare-input.mjs'), '--verbose', '--worktree-ref', join(tree.session_directory, 'worktree.json'), '--stage-id', 'to-ticket', '--restart', 'true'], { cwd: tree.workspace, encoding: 'utf8' }));
    assert.equal(restart.input.skill, 'to-ticket');
    assert.equal(restart.input.context.transition, undefined);
    assert.equal(restart.input.context.resume_session_id, undefined);
    assert.equal(await readFile(join(tree.workspace, 'docs/specs/calculator/tactical-design.md'), 'utf8'), specBeforeRestart.toString());
    const archives = await readdir(join(tree.session_directory, 'runtime/restarts'));
    assert.equal(archives.length, 1);
    assert.match(await readFile(join(tree.session_directory, 'runtime/restarts', archives[0], 'plans/plans.md'), 'utf8'), /# Plan set/);
    assert.match(await readFile(join(tree.session_directory, 'runtime/restarts', archives[0], 'restart.json'), 'utf8'), /"previous_execution_id": "to-ticket"/);
    await assert.rejects(readFile(join(tree.session_directory, 'runtime/reviews/plan-calculator.json')), { code: 'ENOENT' });
    assert.ok((await readdir(join(tree.session_directory, 'runtime/executions/to-ticket'))).length >= 0, 'the previous execution directory stays');
    const restartedStatus = execFileSync('git', ['status', '--short', '--untracked-files=all'], { cwd: tree.workspace, encoding: 'utf8' });
    assert.match(restartedStatus, /application-owned\.txt/);
    assert.doesNotMatch(restartedStatus, /\.io\/restarts/);
    assert.match(execFileSync('git', ['check-ignore', '-v', `runtime/restarts/${archives[0]}/plans/plans.md`], { cwd: tree.session_directory, encoding: 'utf8' }), /\.io/);
    const recovered = JSON.parse(execFileSync(process.execPath, [join(tree.workspace, '.harness/scripts/harness-prepare-input.mjs'), '--verbose', '--worktree-ref', join(tree.session_directory, 'worktree.json'), '--stage-id', 'to-ticket', '--restart', 'true'], { cwd: tree.workspace, encoding: 'utf8' }));
    assert.equal(recovered.input.execution_id, restart.input.execution_id);

    await mkdir(join(tree.workspace, 'docs/plans/calculator'), { recursive: true });
    for (const [path, content] of Object.entries({
      'docs/plans/calculator/plans.md': '# Replacement plans\nTactical design: `docs/specs/calculator/tactical-design.md`\n',
      'docs/plans/calculator/replacement.md': '# Replacement plan\n',
    })) await writeFile(join(tree.workspace, path), content);
    restartState.stages['to-ticket'] = { ...restartState.stages['to-ticket'], status: 'failed', execution_id: 'failed-to-ticket', code: 'EXECUTION_ERROR', result_ref: undefined, native_managed: true, native_finished: true };
    // The user approves interface's current result in the owner conversation; every to-ticket start below passes that reply verbatim.
    const designApproval = '데이터 설계 확인했습니다. 이대로 ticket 분할을 진행해 주세요';
    const { bindOrchestratorSession } = await import(`file://${join(tree.workspace, '.harness/src/workflow/startup-state.mjs')}`);
    await bindOrchestratorSession({ root: tree.workspace, provider: 'codex', sessionId: tree.worktree_id });
    await codexUserPrompt(tree.workspace, designApproval, { prefix: '' });
    const prepareTicket = (...extra) => spawnSync(process.execPath, [join(tree.workspace, '.harness/scripts/harness-prepare-input.mjs'), '--verbose', '--worktree-ref', join(tree.session_directory, 'worktree.json'), '--stage-id', 'to-ticket', '--design-approved', 'true', '--approval-answer', designApproval, ...extra], { cwd: tree.workspace, encoding: 'utf8' });
    const freshState = structuredClone(restartState);
    delete freshState.stages['to-ticket'];
    freshState.current_stage = 'workflow-compose';
    await writeFile(statePath, JSON.stringify(freshState));
    assert.match(prepareTicket().stderr, /DESIGN_NOT_FROZEN: .*1 finding\(s\) owned by interface\)\. Re-run interface /);
    assert.match(prepareTicket('--restart', 'true').stderr, /Restart requires a waiting or failed to-ticket stage/);
    const staleState = structuredClone(restartState);
    staleState.stages['to-ticket'].stale = { owner_stage: 'interface', blocked_stage: 'to-ticket', rerun_order: ['interface', 'to-ticket'] };
    await writeFile(statePath, JSON.stringify(staleState));
    assert.match(prepareTicket('--restart', 'true').stderr, /DESIGN_NOT_FROZEN: .*1 finding\(s\) owned by interface\)\. Re-run interface /);
    await writeFile(statePath, JSON.stringify(restartState, null, 2));
    await mkdir(join(tree.session_directory, 'runtime/executions/failed-to-ticket'), { recursive: true });
    const technology = join(tree.workspace, 'docs/implementation/calculator/technology.md');
    await writeFile(technology, '| 항목 | 판정 | 결정·근거 |\n|---|---|---|\n| runtime | PARTIAL | 미정 |\n');
    const invalidRestart = prepareTicket('--restart', 'true');
    assert.notEqual(invalidRestart.status, 0);
    // ADR-016 D4: the refusal names the owner and no gate code; the codes go to the failure-detail log.
    assert.match(invalidRestart.stderr, /DESIGN_NOT_FROZEN: .*owned by interface\)\. Re-run interface /);
    assert.doesNotMatch(invalidRestart.stderr, /TECHNOLOGY_COVERAGE_INCOMPLETE|tactical-data/);
    assert.match(await readFile(join(tree.workspace, '.io/runtime/orchestrator/failure-detail.jsonl'), 'utf8'), /"code":"TECHNOLOGY_COVERAGE_INCOMPLETE","id":"runtime"/);
    await rm(technology);
    const restarted = prepareTicket('--restart', 'true');
    assert.equal(restarted.status, 0, restarted.stderr);
    const failedRestart = JSON.parse(restarted.stdout);
    assert.notEqual(failedRestart.input.execution_id, restart.input.execution_id);
    assert.deepEqual(failedRestart.input.input_refs, restart.input.input_refs, 'a restart uses the same fixed design inputs');
    assert.ok(failedRestart.input.input_refs.every(({ base }) => base === 'workspace'), 'a restart excludes earlier attempt artifacts');
    assert.equal(await readFile(join(tree.workspace, 'docs/specs/calculator/tactical-design.md'), 'utf8'), specBeforeRestart.toString());
    assert.equal((await readdir(join(tree.session_directory, 'runtime/restarts'))).length, 2);
  } finally {
    if (tree) await finishWorkflowWorktree({ workspace_root: tree.workspace, repository_root: root, worktree_id: tree.worktree_id, outcome: 'aborted' });
    await rm(root, { recursive: true, force: true });
  }
});
