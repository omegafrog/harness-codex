import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, readdir, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { updateProject } from '../.harness/src/installer/update.mjs';
import { protectLocalInstallArtifacts } from '../.harness/src/installer/local-exclude.mjs';
import { withDecisionContext } from './support/decision-question.mjs';

async function withStage(fn, stageSkill = 'grilling', { provider = 'claude-code', agentId = 'claude-agent', request = null, storming = false } = {}) {
  const parent = await mkdtemp(join(tmpdir(), 'spec-author-runner-'));
  const primary = join(parent, 'project'), root = join(parent, 'worktree'), bin = join(parent, 'bin');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  try {
    await mkdir(primary); await mkdir(bin);
    git(primary, 'init', '-q');
    await writeFile(join(primary, 'app.txt'), 'project-owned\n');
    git(primary, 'add', 'app.txt'); git(primary, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'init');
    git(primary, 'worktree', 'add', '-qb', 'spec-test', root);
    const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
    await protectLocalInstallArtifacts(root, sourceRoot);
    await updateProject({ sourceRoot, targetRoot: root, initialize: true, noBackup: true });
    await (await import('node:fs/promises')).mkdir(join(root, '.harness'), { recursive: true });
    await writeFile(join(root, '.harness/harness.yaml'), `agents:\n  provider: ${provider}\n  ${provider}:\n    high_performance_model: ${provider === 'codex' ? 'gpt-6-luna' : 'opus'}\n    high_performance_reasoning_effort: low\n    low_performance_model: ${provider === 'codex' ? 'gpt-6-luna' : 'sonnet'}\n    low_performance_reasoning_effort: low\n    implementation_model: ${provider === 'codex' ? 'gpt-6-luna' : 'sonnet'}\n    implementation_reasoning_effort: low\n`);
    const session = join(root, '.io'), ref = join(session, 'worktree.json'), id = 'grilling-runner-test';
    await mkdir(join(session, 'runtime/executions', id), { recursive: true });
    await writeFile(ref, JSON.stringify({ schema_version: 1, worktree_id: 'a77aaa03-329c-4d59-b4c5-269746a893f2', workspace: root, common: await realpath(join(primary, '.git')), git_dir: await realpath(git(root, 'rev-parse', '--absolute-git-dir')), return_root: primary, session_directory: session, branch: 'spec-test', state: 'active', plan_set_id: 'example' }));
    const { writeExecutionInput } = await import(`file://${join(root, '.harness/src/workflow/execution-input.mjs')}`);
    await writeExecutionInput(root, { schema_version: 1, execution_id: id, skill: stageSkill, scope: '계산기', input_refs: [], context: { worktree_ref: ref, stage_id: stageSkill, provider, ...(request ? { user_revision: true } : {}), ...(storming ? { event_storming: true } : {}) } }, 'example');
    if (request) await writeFile(join(session, 'runtime/executions', id, 'feedback.json'), JSON.stringify({ schema_version: 1, feedback: request }));
    if (stageSkill === 'tactical-design') {
      await mkdir(join(session, 'runtime/orchestrator'), { recursive: true });
      const done = { status: 'completed', code: 'OK', result_ref: 'r' };
      await writeFile(join(session, 'runtime/orchestrator/state.json'), JSON.stringify({ schema_version: 1, stages: { discover: done, requirements: done } }));
    }
    const native = join(root, '.harness/scripts/harness-native-stage.mjs');
    const base = ['--root', root, '--worktree-ref', ref, '--execution-id', id];
    const start = JSON.parse(execFileSync(process.execPath, [native, 'start', ...base], { cwd: root, encoding: 'utf8' }));
    assert.equal(start.binding.provider, provider);
    execFileSync(process.execPath, [native, 'bind', ...base, '--agent-id', agentId], { cwd: root });
    await mkdir(join(root, 'docs/specs/example'), { recursive: true });
    await writeFile(join(root, 'docs/specs/example/product-spec.md'), '# Product\n');
    const q = withDecisionContext({ question_id: 'question', title: '계속할까요?', decision_kind: null, options: [{ id: 'yes', label: '예', consequence: '계속', evidence: [] }, { id: 'no', label: '아니요', consequence: '대기', evidence: [] }], recommended_option_id: 'yes', rationale: '결정 필요' });
    const flat = { schema_version: 1, skill: 'grilling', status: 'action_required', code: 'USER_DECISION_REQUIRED', summary: '진행 중', artifacts: [], questions: [q], review_request: null, owner_stage: null, dependency_gap: null };
    const receive = (value) => spawnSync(process.execPath, [native, 'receive', ...base, '--agent-id', agentId], { cwd: root, encoding: 'utf8', input: JSON.stringify(value) });
    if (storming) {
      await mkdir(join(root, 'docs/specs/example'), { recursive: true });
      await writeFile(join(root, 'docs/specs/example/requirements.md'), '# 요구사항 명세\n\n## 2. 업무\n\n### BIZ-01 등록 (SD-01)\n\n#### 핵심 규칙: 등록\n\n##### INV-01 등록\n- 등록하면 준비\n');
    }
    await fn({ flat, receive, native, base, root });
  } finally { await rm(parent, { recursive: true, force: true }); }
}

test('a flat submission whose keys all belong to result is accepted and stored wrapped', async () => {
  await withStage(async ({ flat, receive, native, base, root }) => {
    const received = receive(flat);
    assert.equal(received.status, 0, received.stdout + received.stderr);
    const dir = join(root, '.io/runtime/executions/grilling-runner-test');
    const stored = (await Promise.all((await readdir(dir)).filter((name) => name.endsWith('.json')).map(async (name) => { try { return JSON.parse(await readFile(join(dir, name), 'utf8')); } catch { return null; } }))).find((value) => value?.result?.questions);
    assert.ok(stored, 'the wrapped submission is stored');
    assert.equal(stored.result.questions[0].title, '계속할까요?');
    assert.equal(stored.summary, undefined);
  });
});

test('a question the user could not be shown goes back to the worker at submission', async () => {
  await withStage(async ({ flat, receive }) => {
    const bad = structuredClone(flat);
    bad.questions[0].options[0].excludes = [{ question: 5, option: 'x' }];
    const received = receive(bad);
    assert.notEqual(received.status, 0);
    assert.match(received.stdout, /question_check/);
  });
});

test('a flat submission with an unknown key is still refused as FORMAT_ERROR', async () => {
  await withStage(async ({ flat, receive }) => {
    const received = receive({ ...flat, surprise: 1 });
    assert.notEqual(received.status, 0);
    assert.match(received.stdout, /FORMAT_ERROR/);
  });
});

test('receive refuses a blocked result naming its own stage as owner and accepts an earlier owner', async () => {
  await withStage(async ({ receive }) => {
    const blocked = (owner) => ({ schema_version: 1, skill: 'tactical-design', status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', summary: 's', artifacts: [], questions: [], review_request: null, owner_stage: owner, dependency_gap: 'missing contract', rule_coverage: [] });
    const own = receive(blocked('tactical-design'));
    assert.notEqual(own.status, 0);
    assert.match(own.stdout, /FORMAT_ERROR/);
    assert.match(own.stdout, /owner_stage/);
    const earlier = receive(blocked('requirements'));
    assert.equal(earlier.status, 0, earlier.stdout + earlier.stderr);
  }, 'tactical-design');
});

const failedExecution = { schema_version: 1, skill: 'tactical-design', status: 'failed', code: 'EXECUTION_ERROR', summary: 's', artifacts: [], questions: [], review_request: null, owner_stage: null, dependency_gap: null, rule_coverage: null };

test('receive takes a failed event storming at once: its worker cannot repair what the roles did not answer', async () => {
  await withStage(async ({ receive }) => {
    const taken = receive(failedExecution);
    assert.equal(taken.status, 0, taken.stdout + taken.stderr);
  }, 'tactical-design', { storming: true });
});

test('receive refuses failed / EXECUTION_ERROR while the completion check reports errors the stage owns, then accepts after 3 refusals', async () => {
  await withStage(async ({ receive }) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const refused = receive(failedExecution);
      assert.notEqual(refused.status, 0, refused.stdout + refused.stderr);
      assert.match(refused.stdout, /own_check_errors_failed_submission/);
      assert.match(refused.stdout, /failed is not accepted for errors you own/);
      assert.match(refused.stdout, /DOCUMENT_MISSING/);
    }
    const accepted = receive(failedExecution);
    assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
  }, 'tactical-design');
});

test('receive takes a failed result that names unfinished items of the user request, and says so when none is named', async () => {
  await withStage(async ({ receive }) => {
    const silent = receive({ ...failedExecution, request_items: [] });
    assert.notEqual(silent.status, 0, silent.stdout + silent.stderr);
    assert.match(silent.stdout, /not_done in result\.request_items/);
    const honest = receive({ ...failedExecution, request_items: [{ item: 'AS-01', status: 'not_done', reason: '시간 안에 끝내지 못함' }] });
    assert.equal(honest.status, 0, honest.stdout + honest.stderr);
  }, 'tactical-design', { request: 'AS-01을 줄인다' });
});

test('receive accepts failed / EXECUTION_ERROR when the completion check passes', async () => {
  await withStage(async ({ receive, root }) => {
    await writeFile(join(root, 'docs/specs/example/stakeholder-analysis.md'), '판정: 생략\n');
    const accepted = receive(failedExecution);
    assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
  }, 'tactical-design');
});

test('receive stops a Codex worker whose helpers the subagent hook did not record, then accepts its environment block', async () => {
  const home = await mkdtemp(join(tmpdir(), 'codex-home-')), saved = { CODEX_HOME: process.env.CODEX_HOME, CODEX_THREAD_ID: process.env.CODEX_THREAD_ID };
  const parent = '019b0000-0000-7000-8000-000000000000', worker = '019b0000-0000-7000-8000-000000000001';
  Object.assign(process.env, { CODEX_HOME: home, CODEX_THREAD_ID: parent });
  try {
    await withStage(async ({ receive, root, flat, native, base }) => {
      const now = new Date(), pad = (value) => String(value).padStart(2, '0');
      const day = join(home, 'sessions', String(now.getFullYear()), pad(now.getMonth() + 1), pad(now.getDate()));
      await mkdir(day, { recursive: true });
      const cwd = await realpath(root);
      const rollout = (id, payload) => writeFile(join(day, `rollout-x-${id}.jsonl`), `${JSON.stringify({ type: 'session_meta', payload: { id, cwd, ...payload } })}\n`, { mode: 0o600 });
      const child = (id, age, depth = 2, parentId = worker) => rollout(id, { timestamp: new Date(Date.now() - age).toISOString(), parent_thread_id: parentId, source: { subagent: { thread_spawn: { parent_thread_id: parentId, depth, agent_role: 'contract_reviewer' } } } });
      await rollout(parent, { timestamp: now.toISOString() });
      await child(worker, 0, 1, parent);
      // Move the stage start into the past so that the helpers can be older than the default grace.
      const hourAgo = new Date(now.getTime() - 3600_000).toISOString();
      for (const name of await readdir(join(root, '.io'), { recursive: true })) {
        if (!name.endsWith('.json')) continue;
        const path = join(root, '.io', name), content = await readFile(path, 'utf8');
        if (content.includes('"started_at"')) await writeFile(path, content.replace(/("started_at":\s*")[^"]*/g, `$1${hourAgo}`));
      }
      await child('recorded-child', 120_000); await child('unrecorded-old', 120_000); await child('unrecorded-new', 0);
      const dir = join(root, '.io/runtime/executions/grilling-runner-test');
      await writeFile(join(dir, 'subagents.jsonl'), `${JSON.stringify({ event: 'SubagentStart', agent_id: 'recorded-child' })}\n`);

      const stopped = receive(flat);
      assert.equal(stopped.status, 1, stopped.stdout + stopped.stderr);
      const rejection = JSON.parse(stopped.stdout);
      assert.equal(rejection.gate, 'subagent_hook_not_running');
      assert.match(rejection.why, /unrecorded-old \(contract_reviewer\)/);
      assert.doesNotMatch(rejection.why, /unrecorded-new|recorded-child/);

      // An event recorded after the helper started shows that the hook runs; only that helper's start was missed.
      const log = await readFile(join(dir, 'subagents.jsonl'), 'utf8');
      await writeFile(join(dir, 'subagents.jsonl'), `${log}${JSON.stringify({ event: 'SubagentStop', agent_id: 'unrecorded-old', recorded_at: new Date().toISOString() })}\n`);
      const { unrecordedChildAgents } = await import('../.harness/src/workflow/hook-liveness.mjs');
      const missed = () => unrecordedChildAgents({ root, executionId: 'grilling-runner-test', workerThreadId: worker, since: hourAgo });
      assert.deepEqual(await missed(), []);
      await writeFile(join(dir, 'subagents.jsonl'), log);
      assert.deepEqual((await missed()).map(({ id }) => id), ['unrecorded-old']);

      const blocked = receive({ ...flat, status: 'blocked', code: 'ENVIRONMENT_UNAVAILABLE', summary: 'subagent hook not running', questions: [] });
      assert.equal(blocked.status, 0, blocked.stdout + blocked.stderr);
      // The fixture's product spec belongs to another stage, which finish would report on its own.
      await rm(join(root, 'docs/specs/example/product-spec.md'));
      const finished = spawnSync(process.execPath, [native, 'finish', ...base], { cwd: root, encoding: 'utf8' });
      assert.match(finished.stdout, /ask them to restart the Codex session/, finished.stdout + finished.stderr);
      assert.equal(JSON.parse(await readFile(join(dir, 'hook-liveness.json'), 'utf8')).gate, 'subagent_hook_not_running');
    }, 'grilling', { provider: 'codex', agentId: worker });
  } finally {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(home, { recursive: true, force: true });
  }
});
