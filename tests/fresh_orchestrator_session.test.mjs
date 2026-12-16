// ADR-016 D7: each user turn may start a fresh orchestrator session; next/reply rebinds it inside the worktree.
import './support/trusted-codex-home.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, readlink, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';
import test from 'node:test';
import { consumerWorkflow } from './support/consumer-workflow.mjs';

const REQUEST = '게시글 삭제 기능을 추가해줘';
const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CLAUDE|CODEX_THREAD_ID|CODEX_SESSION_ID|HARNESS_PROVIDER_ID|HARNESS_STAGE_EXECUTION_ID)/.test(key)));
function harness(workspace, args, env = {}) {
  const run = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness.mjs'), ...args], { cwd: workspace, encoding: 'utf8', env: { ...clean, ...env } });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  return JSON.parse(run.stdout);
}
const read = async (workspace, path) => readFile(join(workspace, path), 'utf8');
const state = async (workspace) => { const raw = JSON.parse(await read(workspace, '.io/runtime/orchestrator/state.json')); return raw.state || raw; };

test('a different Codex session running next is accepted and becomes the orchestrator', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const before = (await state(workspace)).orchestrator_session_id;
  const fresh = randomUUID();
  const step = harness(workspace, ['next'], { CODEX_THREAD_ID: fresh });
  assert.equal(step.kind, 'spawn', JSON.stringify(step));
  assert.deepEqual(Object.keys(step.conversation).sort(), ['handled_as', 'last_ask', 'last_reply']);
  const after = await state(workspace);
  assert.equal(after.orchestrator_session_id, fresh);
  assert.ok(after.previous_orchestrator_session_ids.includes(before));
  const events = (await read(workspace, '.io/runtime/orchestrator/events.jsonl')).trim().split('\n').map((line) => JSON.parse(line));
  const rebound = events.find((event) => event.kind === 'orchestrator_session_rebound');
  assert.ok(rebound, 'rebind event recorded');
  assert.equal(rebound.session_id, fresh);
  assert.equal(rebound.previous_session_id, before);
  const worktree = await read(workspace, '.io/worktree.json').catch(() => null);
  if (worktree) assert.match(worktree, new RegExp(fresh), 'worktree.json names the new orchestrator');
  // The same session again is a no-op.
  harness(workspace, ['next'], { CODEX_THREAD_ID: fresh });
  assert.equal((await state(workspace)).previous_orchestrator_session_ids.length, after.previous_orchestrator_session_ids.length);
});

test('Claude admission accepts the spawn from a fresh orchestrator session', async (t) => {
  if (process.platform !== 'linux') return t.skip('Claude session registry requires Linux');
  const { workspace } = await consumerWorkflow(t, REQUEST, { provider: 'claude-code' });
  const config = join(workspace, '.io', 'claude-registry-fixture');
  await mkdir(join(config, 'sessions'), { recursive: true });
  const stat = (await readFile('/proc/self/stat', 'utf8')).split(') ').at(-1).split(' ');
  const domain = `linux:${(await readFile('/etc/machine-id', 'utf8')).trim()}:${await readlink('/proc/self/ns/pid')}`;
  const sessionId = randomUUID();
  await writeFile(join(config, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, procStart: stat[19], pidDomain: domain, cwd: workspace, sessionId }));
  const step = harness(workspace, ['next'], { CLAUDECODE: '1', CLAUDE_CONFIG_DIR: config });
  assert.equal(step.kind, 'spawn', JSON.stringify(step));
  assert.equal((await state(workspace)).orchestrator_session_id, sessionId);
  const { admitStageDispatch } = await import(join(workspace, '.harness/src/workflow/claude-stage-dispatch.mjs'));
  const admitted = await admitStageDispatch({ hook_event_name: 'PreToolUse', tool_name: 'Agent', cwd: workspace, session_id: sessionId, tool_use_id: 'tool-fresh', tool_input: { subagent_type: step.subagent_type, prompt: step.prompt } });
  assert.ok(admitted?.updatedInput, JSON.stringify(admitted));
});

test('the Claude entry starts a fresh session unless the caller resumes', async () => {
  const { buildArgs } = await import('../.claude/harness/scripts/harness-claude-orchestrator.mjs');
  const fresh = buildArgs(['/orchestrator 요청']);
  assert.deepEqual(fresh, ['-p', '--permission-mode', 'bypassPermissions', '/orchestrator 요청']);
  assert.ok(!fresh.includes('--resume') && !fresh.includes('--continue'));
  assert.deepEqual(buildArgs(['--resume', 'abc', 'x']).slice(3), ['--resume', 'abc', 'x']);
  assert.equal(buildArgs(['--permission-mode', 'default']), null);
});


test('a fresh controller waits for the locked worker completion without reverting its result', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const { acquireStateLock } = await import('../.harness/src/workflow/state-lock.mjs');
  const { rebindWorkflowController } = await import('../.harness/src/workflow/execution-state.mjs');
  const { writeProjectedState } = await import('../.harness/src/workflow/state-projection.mjs');
  const old = (await state(workspace)).orchestrator_session_id, fresh = randomUUID();
  const launched = harness(workspace, ['next'], { CODEX_THREAD_ID: old });
  const file = join(workspace, '.io/runtime/orchestrator/state.json');
  const release = await acquireStateLock(join(file, '../.state.lock'));
  const rebind = rebindWorkflowController({ root: workspace, caller: { provider: 'codex', sessionId: fresh } });
  try {
    assert.equal(await Promise.race([rebind.then(() => 'rebound'), sleep(200, 'waiting')]), 'waiting');
    const latest = await state(workspace);
    Object.assign(latest.stages[launched.stage_id], { status: 'completed', code: 'OK', result_ref: 'runtime/finished-result.json' });
    await writeProjectedState(file, latest, { reason: 'worker_finished_fixture' });
  } finally { await release(); }
  await rebind;
  const after = await state(workspace);
  assert.equal(after.orchestrator_session_id, fresh);
  assert.equal(after.stages[launched.stage_id].status, 'completed');
  assert.equal(after.stages[launched.stage_id].result_ref, 'runtime/finished-result.json');
});

test('a finishing worker retains its original provenance without returning controller ownership to it', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const { recordExecutionState, rebindWorkflowController } = await import('../.harness/src/workflow/execution-state.mjs');
  const { readExecutionInput } = await import('../.harness/src/workflow/stage-runtime.mjs');
  const old = (await state(workspace)).orchestrator_session_id, fresh = randomUUID();
  const launched = harness(workspace, ['next'], { CODEX_THREAD_ID: old });
  const input = await readExecutionInput({ root: workspace, execution_id: launched.execution_id });
  const binding = { provider: 'codex', model: launched.model, reasoning_effort: launched.effort };
  const frame = { root: workspace, input, binding };
  await recordExecutionState({ ...frame, status: 'running', nativeAgentId: 'fixture-agent' });
  await rebindWorkflowController({ root: workspace, caller: { provider: 'codex', sessionId: fresh } });
  await recordExecutionState({ ...frame, status: 'failed', code: 'EXECUTION_ERROR', reason: 'worker reported failure', nativeTerminalAgentId: 'fixture-agent' });
  const after = await state(workspace);
  assert.equal(after.orchestrator_session_id, fresh);
  assert.equal(after.stages[launched.stage_id].native_agent_session_id, old);
  assert.equal(after.stages[launched.stage_id].status, 'failed');
  assert.equal(JSON.parse(await read(workspace, '.io/worktree.json')).agent_sessions.orchestrator.session_id, fresh);
});

test('a foreign controller cannot retry a recorded terminal failure through next, reply, or explicit takeover', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST, { provider: 'claude-code' });
  const { writeProjectedState } = await import('../.harness/src/workflow/state-projection.mjs');
  const file = join(workspace, '.io/runtime/orchestrator/state.json');
  const before = await state(workspace);
  before.current_stage = 'discover';
  before.status = 'failed';
  before.stages.discover = { status: 'failed', code: 'EXECUTION_ERROR', execution_id: 'terminal-fixture', native_managed: true, native_finished: true };
  await writeProjectedState(file, before, { reason: 'worker_failed_fixture' });
  const record = await read(workspace, '.io/worktree.json');
  const log = await read(workspace, '.io/runtime/orchestrator/events.jsonl');
  const caller = { CODEX_THREAD_ID: randomUUID() };
  assert.equal(harness(workspace, ['next'], caller).code, 'TAKEOVER_REQUIRED');
  assert.equal(harness(workspace, ['reply', '--text', '계속', '--intent', 'unblock'], caller).code, 'TAKEOVER_REQUIRED');
  const takeover = harness(workspace, ['next', '--take-over'], caller);
  assert.equal(takeover.code, 'FAILED_PROVIDER_TRANSFER_UNSUPPORTED');
  assert.match(takeover.reason, /claude-code/);
  assert.deepEqual(await state(workspace), before);
  assert.equal(await read(workspace, '.io/worktree.json'), record);
  assert.equal(await read(workspace, '.io/runtime/orchestrator/events.jsonl'), log);
});
