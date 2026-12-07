// ADR-016 D7: each user turn may start a fresh orchestrator session; next/reply rebinds it inside the worktree.
import './support/trusted-codex-home.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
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
  const { workspace } = await consumerWorkflow(t, REQUEST, { provider: 'claude-code' });
  harness(workspace, ['next']);
  const step = harness(workspace, ['next']);
  assert.equal(step.kind, 'spawn', JSON.stringify(step));
  const { admitStageDispatch } = await import(join(workspace, '.harness/src/workflow/claude-stage-dispatch.mjs'));
  const admitted = await admitStageDispatch({ hook_event_name: 'PreToolUse', tool_name: 'Agent', cwd: workspace, session_id: randomUUID(), tool_use_id: 'tool-fresh', tool_input: { subagent_type: step.subagent_type, prompt: step.prompt } });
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
