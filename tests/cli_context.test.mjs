import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { codexTranscript } from './support/codex-user-prompt.mjs';

const scripts = fileURLToPath(new URL('../.harness/scripts/', import.meta.url));
const run = (cwd, script, ...args) => spawnSync(process.execPath, [join(scripts, script), ...args], { cwd, encoding: 'utf8' });

// Commands run inside a worktree read the root and plan set themselves, so an agent does not copy IDs from files.
test('Harness commands infer the workspace and plan set from the worktree they run in', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cli-context-'));
  const primary = join(directory, 'primary'), root = join(directory, 'workspace');
  try {
    execFileSync('git', ['init', '-q', '-b', 'main', primary]);
    execFileSync('git', ['-C', primary, '-c', 'user.name=T', '-c', 'user.email=t@example.test', 'commit', '--allow-empty', '-qm', 'base']);
    execFileSync('git', ['-C', primary, 'worktree', 'add', '-qb', 'feature/test', root]);
    for (const dir of ['docs/plans/set', 'docs/specs/set', '.harness/agents', '.io/runtime/orchestrator', 'src']) await mkdir(join(root, dir), { recursive: true });
    for (const name of ['product', 'architecture']) await writeFile(join(root, `docs/specs/set/${name}-spec.md`), `# ${name}\n`);
    await writeFile(join(root, '.harness/agents/EXEC.md'), '');
    await writeFile(join(root, 'docs/plans/set/plans.md'), '# Plans\n');
    await writeFile(join(root, 'docs/plans/set/auth.md'), '# auth\n');
    const sessionId = 'c5c669a2-2967-4831-98db-63a24954e857';
    await writeFile(join(root, '.io/worktree.json'), JSON.stringify({ schema_version: 1, worktree_id: sessionId, workspace: root, common: join(primary, '.git'), return_root: primary, session_directory: join(root, '.io'), branch: 'feature/test', state: 'active', plan_set_id: 'set', agent_sessions: { orchestrator: { provider: 'codex', session_id: sessionId, execution_id: 'compose-1' } } }));
    await writeFile(join(root, '.io/runtime/orchestrator/state.json'), JSON.stringify({ schema_version: 1, workflow_ref: null, status: 'running', current_stage: 'to-ticket', stages: { 'to-ticket': { status: 'completed', code: 'OK', execution_id: 'to-ticket-1' } } }));
    // From a subdirectory, with no --root or --plan-set.
    const snapshot = run(join(root, 'src'), 'harness-plan-review.mjs', 'snapshot');
    assert.equal(snapshot.status, 0, snapshot.stderr);
    assert.equal(JSON.parse(snapshot.stdout).plan_set_id, 'set');
    // A plan set that contradicts the worktree is refused.
    assert.match(run(root, 'harness-plan-review.mjs', 'snapshot', '--plan-set', 'other').stderr, /does not match the current worktree/);
    // One call shows the workflow context.
    const context = JSON.parse(run(root, 'harness-context.mjs').stdout);
    assert.equal(context.plan_set_id, 'set');
    assert.equal(context.current_stage, 'to-ticket');
    assert.deepEqual(context.plans, ['auth']);
    assert.equal(context.stages['to-ticket'].status, 'completed');
    // Read the final assistant reply from the provider transcript.
    const transcript = await codexTranscript(root);
    await appendFile(transcript, JSON.stringify({
      type: 'response_item', timestamp: new Date().toISOString(),
      payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: '댓글로 기록할까요?' }] },
    }) + '\n');
    const turn = JSON.parse(run(root, 'harness-context.mjs').stdout).orchestrator_last_turn;
    assert.equal(turn?.message, '댓글로 기록할까요?');
    assert.equal(turn.after_latest_stage, true);
    // A delivered turn's reply, written by codex -o, wins when it is newer.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await writeFile(join(root, '.io/runtime/orchestrator/last-turn.txt'), '지원할까요?');
    assert.equal(JSON.parse(run(root, 'harness-context.mjs').stdout).orchestrator_last_turn.message, '지원할까요?');
    // A completed stage that waits for a generic approval (frontend-design-brief) resumes with its summary, artifact paths and the approval step.
    await mkdir(join(root, '.io/runtime/executions/fdb-1'), { recursive: true });
    await writeFile(join(root, '.io/runtime/executions/fdb-1/result.json'), JSON.stringify({ status: 'completed', code: 'OK', summary: '화면 구조와 시각 방향을 정했다.', artifacts: [{ path: 'docs/specs/set/frontend-design.md' }] }));
    await writeFile(join(root, '.io/runtime/orchestrator/state.json'), JSON.stringify({ schema_version: 1, workflow_ref: null, status: 'waiting', current_stage: 'frontend-design-brief', stages: { 'frontend-design-brief': { status: 'completed', code: 'OK', execution_id: 'fdb-1', result_ref: 'runtime/executions/fdb-1/result.json' } } }));
    const brief = JSON.parse(run(root, 'harness-context.mjs').stdout);
    assert.match(brief.stages['frontend-design-brief'].summary, /화면 구조/);
    assert.deepEqual(brief.stages['frontend-design-brief'].artifacts, ['docs/specs/set/frontend-design.md']);
    assert.match(brief.next, /result\.summary and artifact paths in Korean, ask for approval/);
    // A freshly composed workflow (status created) starts its first stage; it is not an approval wait.
    await mkdir(join(root, '.io/runtime/executions/wc-1'), { recursive: true });
    await writeFile(join(root, '.io/runtime/executions/wc-1/result.json'), JSON.stringify({ status: 'completed', code: 'OK', summary: '작업 workspace 준비 완료', artifacts: [] }));
    await writeFile(join(root, '.io/runtime/orchestrator/state.json'), JSON.stringify({ schema_version: 1, workflow_ref: null, status: 'created', current_stage: 'workflow-compose', stages: { 'workflow-compose': { status: 'completed', code: 'OK', execution_id: 'wc-1', result_ref: 'runtime/executions/wc-1/result.json' } } }));
    const composed = JSON.parse(run(root, 'harness-context.mjs').stdout);
    assert.doesNotMatch(String(composed.next || ''), /ask for approval/);
    // Ownership can move while the stage input still belongs to the previous
    // conversation. Context must remain readable and never recover the stage.
    const runningState = { schema_version: 1, status: 'running', current_stage: 'tactical-design', orchestrator_provider: 'codex', orchestrator_session_id: sessionId,
      stages: { 'tactical-design': { status: 'running', native_managed: true, native_agent_id: '/root/worker', execution_id: 'tactical-design-1' } } };
    const statePath = join(root, '.io/runtime/orchestrator/state.json');
    await writeFile(statePath, JSON.stringify(runningState));
    const observed = spawnSync(process.execPath, [join(scripts, 'harness-context.mjs')], { cwd: root, env: { ...process.env, CODEX_THREAD_ID: sessionId }, encoding: 'utf8' });
    assert.equal(observed.status, 0, observed.stderr);
    assert.equal(JSON.parse(observed.stdout).current_stage, 'tactical-design');
    assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')), runningState);
    await codexTranscript(root, sessionId);
    const entry = spawnSync(process.execPath, [join(scripts, 'harness-context.mjs'), '--entry'], { cwd: root, env: { ...process.env, CODEX_THREAD_ID: sessionId }, encoding: 'utf8' });
    assert.equal(entry.status, 0, entry.stderr);
    const entryDetails = JSON.parse(entry.stdout);
    assert.equal(entryDetails.session_verified, true);
    assert.deepEqual(entryDetails.capabilities.quick_fix.opt_in_prefixes, ['빠른 수정:', 'quick fix:']);
    assert.equal(entryDetails.capabilities.workflow_timing.settings_only_flag, '--timing-only');
    assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')), runningState);
    const preference = join(root, '.io/runtime/orchestrator/timing-preference.json');
    await assert.rejects(readFile(preference), { code: 'ENOENT' }, 'reading capabilities does not activate timing');
    await writeFile(preference, JSON.stringify({ schema_version: 1, worktree_id: sessionId, plan_set_id: 'set', enabled: true }));
    const quickState = { ...runningState, current_stage: 'diagnosing-bugs', stages: { 'diagnosing-bugs': { status: 'running', execution_id: 'quick-1', quick_fix: true } } };
    await writeFile(statePath, JSON.stringify(quickState));
    const resumed = run(root, 'harness-context.mjs', '--entry');
    assert.equal(resumed.status, 0, resumed.stderr);
    const resumedCapabilities = JSON.parse(resumed.stdout).capabilities;
    assert.equal(resumedCapabilities.quick_fix.mode, 'quick_fix');
    assert.equal(resumedCapabilities.workflow_timing.enabled, true);
    assert.equal(resumedCapabilities.workflow_timing.source, 'workflow');
    assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')), quickState);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('E2E workspace preflight checks Git registration without requiring tracker storage', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'e2e-preflight-'));
  const primary = join(directory, 'primary'), workspace = join(directory, 'workspace');
  try {
    execFileSync('git', ['init', '-q', '-b', 'main', primary]);
    execFileSync('git', ['-C', primary, '-c', 'user.name=T', '-c', 'user.email=t@example.test', 'commit', '--allow-empty', '-qm', 'base']);
    execFileSync('git', ['-C', primary, 'worktree', 'add', '-qb', 'test/e2e', workspace]);
    const result = run(workspace, 'harness-workspace-preflight.mjs', '--workspace-root', workspace, '--for-e2e', '--json');
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.valid, true);
    assert.equal(report.worktree_registered, true);
    assert.deepEqual(report.tracker_sync, { status: 'not_required', reason: 'e2e_workspace_integrity_only' });
    const normal = run(workspace, 'harness-workspace-preflight.mjs', '--workspace-root', workspace, '--json');
    assert.equal(normal.status, 0, normal.stderr);
    assert.deepEqual(JSON.parse(normal.stdout).tracker_sync, { status: 'not_required', reason: 'workspace_integrity_only' });
    assert.notEqual(run(workspace, 'harness-workspace-preflight.mjs', '--workspace-root', workspace, '--for-e2e', '--for-implementation', '--json').status, 0);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
