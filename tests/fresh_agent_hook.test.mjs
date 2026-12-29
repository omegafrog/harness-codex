import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { freshAgentDecision } from '../.harness/scripts/harness-fresh-agent.mjs';
import { codexFreshAgentHook } from '../.codex/harness/providers/codex.mjs';

const spawn = (input) => ({ hook_event_name: 'PreToolUse', tool_name: 'collaborationspawn_agent', tool_input: input });

// Codex reports spawn_agent to PreToolUse with its fork_turns, so a forked reviewer is refused before it runs.
test('the fresh-agent hook refuses a parent history fork for every installed Harness role', () => {
  for (const profile of readdirSync(new URL('../.codex/agents/', import.meta.url))) {
    const agent = profile.replace(/\.toml$/, '');
    assert.match(freshAgentDecision(spawn({ agent_type: agent, fork_turns: 'all', message: 'x' })), /fork_turns "none"/);
    assert.match(freshAgentDecision(spawn({ agent_type: agent, message: 'x' })), /fresh context/, 'an omitted fork_turns is refused too');
    assert.equal(freshAgentDecision(spawn({ agent_type: agent, fork_turns: 'none', message: 'x' })), null);
  }
  // A denial starts nothing and is not a stage failure; the message says so and names the retry.
  const denial = freshAgentDecision(spawn({ agent_type: 'code_researcher', fork_turns: 'all', message: 'x' }));
  assert.match(denial, /Nothing was started/);
  assert.match(denial, /do not call finish or fail/);
  assert.equal(freshAgentDecision(spawn({ agent_type: 'unrelated', fork_turns: 'all' })), null);
  assert.equal(freshAgentDecision({ hook_event_name: 'PreToolUse', tool_name: 'exec_command', tool_input: { cmd: 'ls' } }), null);
  // The installed shell filter runs the script for spawn_agent calls and prints the deny decision.
  const root = fileURLToPath(new URL('..', import.meta.url));
  const run = (event) => spawnSync('sh', ['-c', codexFreshAgentHook().command], { input: JSON.stringify(event), encoding: 'utf8', env: { ...process.env, HARNESS_WORKSPACE_ROOT: root } });
  assert.equal(JSON.parse(run(spawn({ agent_type: 'spec_reviewer', fork_turns: 'all' })).stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(run({ hook_event_name: 'PreToolUse', tool_name: 'exec_command', tool_input: { cmd: 'ls' } }).stdout, '');
});

// While a stage execution runs (its .io state says running), a short wait_agent becomes the full wait and send_message must not reach a worker.
test('the fresh-agent hook lengthens short waits and denies worker messages only while a stage runs', async (t) => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { workerMessageDecision, waitInputFix, runningStageWorkers } = await import('../.harness/scripts/harness-fresh-agent.mjs');
  const root = mkdtempSync(join(tmpdir(), 'fresh-agent-wait-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const wait = (timeout_ms, cwd = root) => ({ hook_event_name: 'PreToolUse', tool_name: 'collaborationwait_agent', tool_input: { timeout_ms }, cwd });
  const message = (target, cwd = root) => ({ hook_event_name: 'PreToolUse', tool_name: 'collaborationsend_message', tool_input: { target, message: 'hi' }, cwd });
  // No .io state: nothing is running, so the calls pass through unchanged.
  assert.equal(waitInputFix(wait(50000)), null);
  assert.equal(workerMessageDecision(message('/root/implement_12345678')), null);
  const stateDirectory = join(root, '.io/runtime/orchestrator');
  mkdirSync(stateDirectory, { recursive: true });
  writeFileSync(join(stateDirectory, 'workflow.json'), JSON.stringify({ state: { stages: { implement: { status: 'running', execution_id: 'exec-abcdefgh12345678' }, spec: { status: 'completed' } } } }));
  const worker = 'implement_12345678';
  assert.deepEqual(runningStageWorkers(root), [{ stage: 'implement', taskName: worker }]);
  // A short wait and one without a timeout (Codex would use 30 s) become the full wait, other input kept; a longer one is not touched.
  assert.equal(workerMessageDecision(wait(50000)), null);
  assert.deepEqual(waitInputFix({ ...wait(50000), tool_input: { timeout_ms: 50000, other: 1 } }), { timeout_ms: 600000, other: 1 });
  assert.deepEqual(waitInputFix({ ...wait(0), tool_input: {} }), { timeout_ms: 600000 });
  assert.equal(waitInputFix(wait(600000)), null);
  assert.equal(waitInputFix(wait(900000)), null);
  // The orchestrator answers no messages, so a stage worker is not left waiting for one; a helper still reports to its parent.
  assert.match(workerMessageDecision({ ...message('/root'), agent_id: 'w' }), /answers no messages/);
  assert.equal(workerMessageDecision({ ...message('/root/other_worker'), agent_id: 'h' }), null);
  assert.match(workerMessageDecision({ ...message('/root/other_worker'), agent_id: 'h', agent_type: 'ticket_implementer' }), /final report/);
  assert.equal(workerMessageDecision({ ...message('/root/other_worker'), agent_id: 'h', agent_type: 'code_researcher' }), null);
  // A message to the running worker is refused and points to followup_task; a message elsewhere is not.
  const sent = workerMessageDecision(message(`/root/${worker}`));
  assert.match(sent, /followup_task/);
  assert.match(sent, /Nothing was sent/);
  assert.equal(workerMessageDecision(message('/root/other_worker')), null);
  // The state is read from a subdirectory too, and other tools are never affected.
  assert.deepEqual(waitInputFix(wait(50000, join(root, 'nested'))), { timeout_ms: 600000 }, 'a subdirectory cwd finds the workspace state');
  assert.match(workerMessageDecision(message(`/root/${worker}`, join(root, 'nested'))) ?? '', /followup_task/);
  assert.equal(workerMessageDecision({ hook_event_name: 'PreToolUse', tool_name: 'followup_task', tool_input: { target: `/root/${worker}` }, cwd: root }), null);
  assert.equal(workerMessageDecision({ hook_event_name: 'PreToolUse', tool_name: 'exec_command', tool_input: { cmd: 'ls' }, cwd: root }), null);
  // A workspace without a workflow manifest keeps the same state in state.json.
  rmSync(join(stateDirectory, 'workflow.json'));
  writeFileSync(join(stateDirectory, 'state.json'), JSON.stringify({ stages: { implement: { status: 'running', execution_id: 'exec-abcdefgh12345678' } } }));
  assert.deepEqual(waitInputFix(wait(20000)), { timeout_ms: 600000 });
  // A finished stage releases the orchestrator again.
  writeFileSync(join(stateDirectory, 'workflow.json'), JSON.stringify({ state: { stages: { implement: { status: 'completed', execution_id: 'exec-abcdefgh12345678' } } } }));
  assert.equal(waitInputFix(wait(50000)), null);
  // The installed shell filter reaches the script for wait_agent and send_message calls.
  const { codexFreshAgentHook } = await import('../.codex/harness/providers/codex.mjs');
  writeFileSync(join(stateDirectory, 'workflow.json'), JSON.stringify({ state: { stages: { implement: { status: 'running', execution_id: 'exec-abcdefgh12345678' } } } }));
  const fileRoot = fileURLToPath(new URL('..', import.meta.url));
  const out = spawnSync('sh', ['-c', codexFreshAgentHook().command], { input: JSON.stringify(wait(50000, root)), encoding: 'utf8', env: { ...process.env, HARNESS_WORKSPACE_ROOT: fileRoot } });
  assert.deepEqual(JSON.parse(out.stdout).hookSpecificOutput, { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { timeout_ms: 600000 } });
});

// An installed fresh-agent hook from before the wait and message rules is reported as outdated, not as merely untrusted.
test('Doctor reports an installed fresh-agent hook without the wait and message rules as outdated', async (t) => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { inspectCodexHookTrust, codexFreshAgentHook } = await import('../.codex/harness/providers/codex.mjs');
  const home = mkdtempSync(join(tmpdir(), 'fresh-agent-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const hook = (command) => ({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command, statusMessage: 'Checking Harness fresh agent', timeout: 10 }] }] } });
  const env = { ...process.env, CODEX_HOME: home };
  writeFileSync(join(home, 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [] } }));
  assert.equal((await inspectCodexHookTrust(env)).fresh_agent_check, 'missing');
  writeFileSync(join(home, 'hooks.json'), JSON.stringify(hook("sh -c 'old spawn_agent-only filter'")));
  assert.equal((await inspectCodexHookTrust(env)).fresh_agent_check, 'outdated');
  writeFileSync(join(home, 'hooks.json'), JSON.stringify(hook(codexFreshAgentHook().command)));
  assert.equal((await inspectCodexHookTrust(env)).fresh_agent_check, 'untrusted');
});
