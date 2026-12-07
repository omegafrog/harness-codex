import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeGuardDecision } from '../.harness/scripts/harness-write-guard.mjs';
import { consumerWorkflow } from './support/consumer-workflow.mjs';

async function claudeFlow(t) {
  const flow = await consumerWorkflow(t, '게시글 삭제 기능을 추가해줘', { provider: 'claude-code' });
  const { workspace } = flow;
  const { session_id: session } = JSON.parse(await readFile(join(workspace, '.io/worktree.json'), 'utf8')).agent_sessions.orchestrator;
  let counter = 0;
  const admit = (prompt, toolInput = {}) => {
    const toolUseId = `toolu_${++counter}`;
    const result = spawnSync(process.execPath, [join(workspace, '.claude/harness/scripts/harness-agent-admission.mjs')], { cwd: workspace, encoding: 'utf8', env: { ...process.env, HARNESS_NATIVE_ADMISSION: '1' },
      input: JSON.stringify({ session_id: session, cwd: workspace, hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: toolUseId, tool_input: { subagent_type: 'workflow_stage', description: 'stage', prompt, ...toolInput } }) });
    assert.equal(result.status, 0, result.stderr);
    const out = result.stdout.trim() ? JSON.parse(result.stdout) : null;
    return { toolUseId, decision: out?.hookSpecificOutput?.permissionDecision, reason: out?.hookSpecificOutput?.permissionDecisionReason ?? '', updated: out?.hookSpecificOutput?.updatedInput };
  };
  const state = async () => JSON.parse(await readFile(join(workspace, '.io/runtime/orchestrator/state.json'), 'utf8'));
  return { ...flow, admit, state };
}

test('a workflow_stage call whose first line is not harness-stage starts nothing and says which line comes first', async (t) => {
  const flow = await claudeFlow(t);
  for (const prompt of ['Please run the stage.\nharness-stage: stakeholder-analysis', 'Run stakeholder-analysis for me', '']) {
    const admitted = flow.admit(prompt);
    assert.equal(admitted.decision, 'deny', prompt);
    assert.match(admitted.reason, /first line.*`harness-stage: <stage-id>`|`harness-stage: <stage-id>`.*nothing before it/, prompt);
  }
  assert.equal((await flow.state()).stages?.['stakeholder-analysis']?.status ?? null, null, 'no stage was launched');
});

test('a running stage that was launched but never got a worker is taken over by the next dispatch of that stage', async (t) => {
  const flow = await claudeFlow(t);
  const first = flow.admit('harness-stage: stakeholder-analysis');
  assert.equal(first.decision, 'allow', first.reason);
  const stranded = (await flow.state()).stages['stakeholder-analysis'];
  assert.equal(stranded.status, 'running');
  // The worker never started: no agent was bound and no dispatch record names the execution.
  const records = join(flow.workspace, '.io/runtime/claude-dispatch');
  for (const name of await readdir(records)) await rm(join(records, name));
  assert.equal(stranded.native_agent_id ?? null, null);
  const again = flow.admit('harness-stage: stakeholder-analysis');
  assert.equal(again.decision, 'allow', again.reason);
  const now = (await flow.state()).stages['stakeholder-analysis'];
  assert.equal(now.status, 'running');
  assert.notEqual(now.execution_id, stranded.execution_id, 'a fresh execution replaced the empty one');
  assert.match(again.updated.prompt, new RegExp(`execution_id: ${now.execution_id}`));
  const record = JSON.parse(await readFile(join(records, `${again.toolUseId}.json`), 'utf8'));
  assert.equal(record.execution_id, now.execution_id);
  assert.equal(record.status, 'dispatched');
});

test('a subagent is refused the orchestrator-only launch and answer commands; the main session and other commands pass', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'orchestrator-only-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.io'), { recursive: true });
  await writeFile(join(root, '.io/worktree.json'), JSON.stringify({ state: 'active' }));
  const decide = (command, extra = {}) => writeGuardDecision({ hook_event_name: 'PreToolUse', session_id: 's', cwd: root, tool_name: 'Bash', agent_id: 'agent-1', agent_type: 'general-purpose', tool_input: { command }, ...extra }, {});
  for (const command of ["node .harness/scripts/harness-native-stage.mjs answer --text '진행'", 'node "$PWD/.harness/scripts/harness-native-stage.mjs" launch --stage-id stakeholder-analysis']) {
    assert.match(decide(command) ?? '', /only the main orchestrator runs harness-native-stage\.mjs launch and answer/, command);
    assert.equal(decide(command, { agent_id: undefined, agent_type: undefined }), null, `main session: ${command}`);
  }
  assert.equal(decide('node .harness/scripts/harness-native-stage.mjs inspect --execution-id e1'), null);
});
