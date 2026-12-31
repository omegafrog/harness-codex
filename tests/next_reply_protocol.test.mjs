// ADR-016 D1: the orchestrator loop is `harness.mjs next` and `harness.mjs reply`; workers bind by `harness-execution: <id>`.
import './support/trusted-codex-home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import test from 'node:test';
import { codexUserPrompt } from './support/codex-user-prompt.mjs';
import { consumerWorkflow, stakeholderAnalysisDocument } from './support/consumer-workflow.mjs';
import { withDecisionContext, withScopeEffect } from './support/decision-question.mjs';
import { childRollout, parentRollout, rolloutPath, writeRollout } from './support/codex-subagent-rollout.mjs';
import { findExecutionInput } from '../.harness/src/workflow/execution-input.mjs';
import { parseWorkflowTimingOptions } from '../.harness/src/observability/workflow-timing.mjs';

const REQUEST = '게시글 삭제 기능을 추가해줘';

function harness(workspace, args, env = {}) {
  const session = JSON.parse(readFileSync(join(workspace, '.io/runtime/orchestrator/state.json'), 'utf8')).orchestrator_session_id;
  let caller = { CODEX_THREAD_ID: session };
  if (env.CLAUDE_CONFIG_DIR) {
    const stat = readFileSync('/proc/self/stat', 'utf8').split(') ').at(-1).split(' ');
    const domain = `linux:${readFileSync('/etc/machine-id', 'utf8').trim()}:${readlinkSync('/proc/self/ns/pid')}`;
    mkdirSync(join(env.CLAUDE_CONFIG_DIR, 'sessions'), { recursive: true });
    writeFileSync(join(env.CLAUDE_CONFIG_DIR, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, procStart: stat[19], pidDomain: domain, cwd: workspace, sessionId: session }));
    caller = { CODEX_THREAD_ID: '', CLAUDECODE: '1' };
  }
  const run = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness.mjs'), ...args], { cwd: workspace, encoding: 'utf8', env: { ...process.env, ...caller, ...env } });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  return JSON.parse(run.stdout);
}
const state = async (workspace) => JSON.parse(await readFile(join(workspace, '.io/runtime/orchestrator/state.json'), 'utf8'));
const bindAs = (workspace, executionId) => spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-native-stage.mjs'), 'bind', '--execution-id', executionId, '--agent-id', `${executionId}-agent`], { cwd: workspace, encoding: 'utf8' });

test('timing-only persists without replying or advancing; an unverified or worker conversation cannot set it', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const dir = join(workspace, '.io/runtime/orchestrator');
  const pending = join(dir, 'next-pending.json'), preference = join(dir, 'timing-preference.json');
  const question = { stage_id: 'discover', code: 'USER_DECISION_REQUIRED', asked_at: '2026-12-01T00:00:00.000Z', questions: [{ question_id: 'q' }] };
  await writeFile(pending, JSON.stringify(question));
  const before = await state(workspace);
  const events = await readFile(join(dir, 'events.jsonl'), 'utf8');
  assert.equal(harness(workspace, ['next', '--timing', 'on', '--timing-only'], { CODEX_THREAD_ID: '' }).code, 'SESSION_UNVERIFIED');
  assert.equal(harness(workspace, ['next', '--timing', 'on', '--timing-only'], { HARNESS_STAGE_EXECUTION_ID: 'worker' }).code, 'WORKER_NOT_ORCHESTRATOR');
  await assert.rejects(readFile(preference, 'utf8'), { code: 'ENOENT' });
  assert.equal(harness(workspace, ['next', '--request', '켜 줘', '--timing', 'on']).code, 'TIMING_REQUIRES_ONLY');
  const enabled = harness(workspace, ['next', '--timing', 'on', '--timing-only'], { HARNESS_E2E_TELEMETRY: '0' });
  assert.equal(enabled.kind, 'timing');
  assert.deepEqual(enabled.timing, { enabled: true, source: 'workflow' });
  assert.equal(JSON.parse(await readFile(preference, 'utf8')).enabled, true);
  const disabled = harness(workspace, ['next', '--timing', 'off', '--timing-only'], { HARNESS_E2E_TELEMETRY: '1' });
  assert.deepEqual(disabled.timing, { enabled: false, source: 'workflow' });
  assert.deepEqual(await state(workspace), before);
  assert.deepEqual(JSON.parse(await readFile(pending, 'utf8')), question);
  assert.equal(await readFile(join(dir, 'events.jsonl'), 'utf8'), events);
  await assert.rejects(readFile(join(dir, 'last-reply.json'), 'utf8'), { code: 'ENOENT' });
});

test('timing on a new request stays in its own worktree, not the primary checkout or a sibling workflow', async (t) => {
  const { primary, workspace } = await consumerWorkflow(t, REQUEST);
  const session = (await state(workspace)).orchestrator_session_id;
  const env = { ...process.env, CODEX_THREAD_ID: session, HARNESS_E2E_TELEMETRY: '0' };
  const next = (...args) => {
    const result = spawnSync(process.execPath, [join(primary, '.harness/scripts/harness.mjs'), 'next', ...args], { cwd: primary, encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };
  const composed = next('--request', '새 작업에 대한 계측', '--plan-set-id', 'timed', '--timing', 'on');
  assert.equal(composed.kind, 'done', JSON.stringify(composed));
  const relative = '.io/runtime/orchestrator/timing-preference.json';
  const saved = JSON.parse(await readFile(join(composed.workspace, relative), 'utf8'));
  assert.equal(saved.enabled, true);
  assert.equal(saved.plan_set_id, composed.plan_set_id);
  await assert.rejects(readFile(join(primary, relative), 'utf8'), { code: 'ENOENT' });
  await assert.rejects(readFile(join(workspace, relative), 'utf8'), { code: 'ENOENT' });
  const report = spawnSync(process.execPath, [join(composed.workspace, '.harness/internal-skills/e2e-telemetry/scripts/report.mjs'), '--root', composed.workspace, '--run-id', 'timing-preference'], { cwd: composed.workspace, encoding: 'utf8', env });
  assert.equal(report.status, 0, report.stderr || report.stdout);
  const telemetry = JSON.parse(await readFile(join(composed.workspace, '.io/runtime/e2e/timing-preference/telemetry.json'), 'utf8'));
  assert.deepEqual(telemetry.workflow_timing_preference, { enabled: true, source: 'workflow' });

  const choice = next('--request', REQUEST);
  assert.equal(choice.code, 'WORKTREE_CHOICE');
  const notAnAnswer = next('--request', 'new', '--timing', 'on');
  assert.equal(notAnAnswer.kind, 'ask');
  assert.equal(notAnAnswer.reply_required, undefined);
  assert.equal(notAnAnswer.timing, undefined, 'do not update a different pending request');
  assert.equal(next('--request', REQUEST, '--timing', 'off').timing, 'off');
  assert.deepEqual(parseWorkflowTimingOptions(['--request', '--timing']), { args: ['--request', '--timing'], mode: null, timingOnly: false });
  assert.throws(() => parseWorkflowTimingOptions(['--timing-only']), /requires --timing/);
  assert.throws(() => parseWorkflowTimingOptions(['--timing', 'on', '--review']), /can accompany/);
});

test('an unresolved tactical review is readable and cannot be approved as a completed design', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const st = await state(workspace);
  const id = 'tactical-design-review-test';
  st.current_stage = 'tactical-design';
  st.stages['tactical-design'] = { status: 'waiting', code: 'REVIEW_REQUIRED', execution_id: id };
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const pendingPath = join(workspace, '.io/runtime/orchestrator/next-pending.json');
  const pending = { stage_id: 'tactical-design', status: 'waiting', code: 'REVIEW_REQUIRED', questions: [], instruction: 'approve' };
  await writeFile(statePath, JSON.stringify(st));
  await writeFile(pendingPath, JSON.stringify(pending));
  const dir = join(workspace, '.io/runtime/executions', id);
  await mkdir(dir, { recursive: true });
  const result = { verdict: 'revise', findings: [{ summary: '후보 색인 격리 확인 필요', evidence: 'AS-17' }], checked: [], traces: [] };
  await writeFile(join(dir, 'subagents.jsonl'), JSON.stringify({ event: 'SubagentStop', agent_type: 'tactical_contract_reviewer', result: JSON.stringify(result) }) + '\n');
  assert.deepEqual(harness(workspace, ['next', '--review']).result, result);
  assert.match(harness(workspace, ['next']).instruction, /not design approval/);
  assert.equal(harness(workspace, ['reply', '--text', '승인', '--intent', 'approve']).code, 'REVIEW_UNRESOLVED');
  assert.deepEqual(JSON.parse(await readFile(pendingPath, 'utf8')), pending);
  assert.deepEqual(await state(workspace), st);
});

test('a questionless internal review returns to its stage once and never becomes an approval', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const st = await state(workspace);
  const id = 'interface-review-needed', ref = `runtime/executions/${id}/result.json`;
  await mkdir(join(workspace, '.io/runtime/executions', id), { recursive: true });
  await writeFile(join(workspace, '.io', ref), JSON.stringify({ summary: '새 구현과 기존 경로를 구분해 재검토', questions: [], review_request: null }));
  st.current_stage = 'interface';
  st.stages.interface = { status: 'waiting', code: 'REVIEW_REQUIRED', execution_id: id, result_ref: ref };
  await writeFile(join(workspace, '.io/runtime/orchestrator/state.json'), JSON.stringify(st));
  await writeFile(join(workspace, '.io/runtime/orchestrator/next-pending.json'), JSON.stringify({ stage_id: 'interface', status: 'waiting', code: 'REVIEW_REQUIRED', summary: '독립 재검토 필요', questions: [] }));
  await writeFile(join(workspace, '.harness/scripts/harness-native-stage.mjs'), `console.log(JSON.stringify({status:'launched',execution_id:'interface-review-retry',stage_id:'interface',agent_profile:'tactical_designer'}));\n`);
  assert.equal(harness(workspace, ['next', '--request', '계속해']).kind, 'spawn');
  await writeFile(join(workspace, '.io/runtime/orchestrator/next-pending.json'), JSON.stringify({ stage_id: 'interface', status: 'waiting', code: 'REVIEW_REQUIRED', summary: '실제 검토가 미해결', questions: [] }));
  const exhausted = harness(workspace, ['next']);
  assert.equal(exhausted.kind, 'ask');
  assert.equal(exhausted.code, 'INTERNAL_REVIEW_RETRY');
  assert.match(exhausted.instruction, /not an approval/);
  assert.equal(harness(workspace, ['reply', '--text', '다시 시도', '--intent', 'retry']).kind, 'spawn');
});

test('a named reviewer handoff returns to the design stage to run the independent review', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const st = await state(workspace), id = 'interface-named-review', ref = `runtime/executions/${id}/result.json`;
  await mkdir(join(workspace, '.io/runtime/executions', id), { recursive: true });
  await writeFile(join(workspace, '.io', ref), JSON.stringify({ review_request: { skill: 'tactical-contract-review', agent_profile: 'tactical_contract_reviewer' } }));
  st.current_stage = 'interface';
  st.stages.interface = { status: 'waiting', code: 'REVIEW_REQUIRED', execution_id: id, result_ref: ref };
  await writeFile(join(workspace, '.io/runtime/orchestrator/state.json'), JSON.stringify(st));
  await writeFile(join(workspace, '.io/runtime/orchestrator/next-pending.json'), JSON.stringify({ stage_id: 'interface', status: 'waiting', code: 'REVIEW_REQUIRED', questions: [] }));
  await writeFile(join(workspace, '.harness/scripts/harness-native-stage.mjs'), `console.log(JSON.stringify({status:'launched',execution_id:'named-review-retry',stage_id:'interface',agent_profile:'tactical_designer'}));\n`);
  const result = harness(workspace, ['next']);
  assert.equal(result.kind, 'spawn');
  assert.equal(result.execution_id, 'named-review-retry');
});

test('an exhausted failed document writer result never becomes an approval question', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const st = await state(workspace);
  const id = 'failed-document-writer';
  const dir = join(workspace, '.io/runtime/executions', id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'result.json'), JSON.stringify({ summary: 'The stage document writer did not compose answer-input.md', questions: [] }));
  st.current_stage = 'to-ticket';
  st.stages['to-ticket'] = { status: 'failed', code: 'EXECUTION_ERROR', execution_id: id, result_ref: `runtime/executions/${id}/result.json` };
  await writeFile(join(workspace, '.io/runtime/orchestrator/state.json'), JSON.stringify(st));
  await writeFile(join(workspace, '.io/runtime/orchestrator/next-pending.json'), JSON.stringify({ stage_id: 'to-ticket', status: 'failed', code: 'EXECUTION_ERROR', questions: [] }));
  await writeFile(join(workspace, '.io/runtime/orchestrator/next-repairs.json'), JSON.stringify({ 'to-ticket': 3 }));
  const result = harness(workspace, ['next']);
  assert.equal(result.kind, 'recover');
  assert.equal(result.code, 'WORKER_FAILED');
  assert.match(result.reason, /answer-input\.md/);
  assert.match(result.next, /no approval question/);
});

test('completed interface asks for design approval before a stale failed ticket stage', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const st = await state(workspace);
  const id = 'interface-approved-design';
  const ref = `runtime/executions/${id}/result.json`;
  await mkdir(join(workspace, '.io/runtime/executions', id), { recursive: true });
  await writeFile(join(workspace, '.io', ref), JSON.stringify({ summary: '전체 설계 검토 완료', questions: [], artifacts: [] }));
  st.current_stage = 'interface';
  st.stages.interface = { status: 'completed', code: 'OK', execution_id: id, result_ref: ref, finished_at: '2026-12-13T11:07:46Z' };
  st.stages['to-ticket'] = { status: 'failed', code: 'EXECUTION_ERROR', execution_id: 'ticket-old', stale: { owner_stage: 'interface' } };
  await writeFile(join(workspace, '.io/runtime/orchestrator/state.json'), JSON.stringify(st));
  const asked = harness(workspace, ['next']);
  assert.equal(asked.kind, 'ask', JSON.stringify(asked));
  assert.equal(asked.stage_id, 'interface');
  assert.match(asked.instruction, /--intent approve/);
  assert.equal(JSON.parse(await readFile(join(workspace, '.io/runtime/orchestrator/next-pending.json'), 'utf8')).stage_id, 'interface');
  assert.equal((await state(workspace)).stages['to-ticket'].execution_id, 'ticket-old');
});

test('a long result rejection is returned to stage repair instead of repeating finish', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const st = await state(workspace), id = 'interface-long-result-error';
  st.current_stage = 'interface';
  st.stages.interface = { status: 'running', code: null, execution_id: id, native_managed: true, native_agent_id: '/root/interface_worker' };
  await writeFile(join(workspace, '.io/runtime/orchestrator/state.json'), JSON.stringify(st));
  await mkdir(join(workspace, '.io/runtime/executions', id), { recursive: true });
  await writeFile(join(workspace, '.io/runtime/executions', id, 'output.json'), '{}');
  await writeFile(join(workspace, '.harness/scripts/harness-native-stage.mjs'), `const cmd=process.argv[2]; if(cmd==='finish'){console.error(JSON.stringify({code:'RESULT_REJECTED',error:'tactical-ui must retain the completed frontend design artifact',why:'x'.repeat(5000)}));process.exit(1)} if(cmd==='fail'){console.log(JSON.stringify({status:'failed'}))} else {console.log(JSON.stringify({status:'launched',execution_id:'interface-repair',stage_id:'interface',agent_profile:'tactical_designer'}))}\n`);
  const result = harness(workspace, ['next']);
  assert.equal(result.kind, 'spawn', JSON.stringify(result));
  assert.equal(result.execution_id, 'interface-repair');
  assert.equal(JSON.parse(await readFile(join(workspace, '.io/runtime/orchestrator/next-gate-repairs.json'), 'utf8')).interface, 1);
});

test('a failed stage result is retried with its failure as feedback', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const first = harness(workspace, ['next']);
  const st = await state(workspace);
  const entry = st.stages[first.stage_id];
  const ref = `runtime/executions/${first.execution_id}/result.json`;
  await writeFile(join(workspace, '.io', ref), JSON.stringify({ summary: 'writer did not compose answer-input.md', questions: [] }));
  Object.assign(entry, { status: 'failed', code: 'EXECUTION_ERROR', result_ref: ref, native_finished: true });
  await writeFile(join(workspace, '.io/runtime/orchestrator/state.json'), JSON.stringify(st));
  await writeFile(join(workspace, '.io/runtime/orchestrator/next-pending.json'), JSON.stringify({ stage_id: first.stage_id, status: 'failed', code: 'EXECUTION_ERROR', questions: [] }));
  const resumed = harness(workspace, ['next']);
  assert.equal(resumed.kind, 'spawn', JSON.stringify(resumed));
  assert.notEqual(resumed.execution_id, first.execution_id);
  const feedback = JSON.parse(await readFile(join(workspace, '.io/runtime/executions', resumed.execution_id, 'feedback.json'), 'utf8'));
  assert.match(feedback.feedback, /writer did not compose answer-input\.md/);
});

test('next spawns the first stage with the execution token prompt', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const step = harness(workspace, ['next']);
  assert.equal(step.kind, 'spawn', JSON.stringify(step));
  assert.equal(step.stage_id, 'discover');
  assert.equal(step.prompt.split('\n')[0], `harness-execution: ${step.execution_id}`);
  assert.match(step.prompt, /harness-native-stage\.mjs join --execution-id \S+ --agent-id \/root\/\S+ && cat "[^"]+assignment\.md"$/, 'the first message is the whole task');
  assert.ok(step.subagent_type && step.model);
  assert.match(step.instruction, /fork_turns=none/);
  assert.match(step.instruction, /task_name=task_name/);
  assert.equal(step.task_name, step.execution_id.replaceAll('-', '_'), 'one name per execution, so no earlier worker answers to it');
  assert.match(step.instruction, /send it nothing and do not bind it/);
  assert.match(step.instruction, /your next call is spawn_agent/);
  assert.equal((await state(workspace)).stages.discover.status, 'running');
  // Asking again before a worker started repeats the same spawn instead of launching twice.
  assert.equal(harness(workspace, ['next']).execution_id, step.execution_id);
});

test('a reply without a pending question is not sent to the answer runner', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const env = { CODEX_THREAD_ID: (await state(workspace)).orchestrator_session_id };
  const started = harness(workspace, ['next'], env);
  const answer = harness(workspace, ['reply', '--text', '결정 사항', '--intent', 'unblock'], env);
  assert.equal(answer.kind, 'recover');
  assert.equal(answer.code, 'ANSWER_FAILED');
  assert.match(answer.reason, /no pending question/);
  assert.match(answer.next, /harness\.mjs next/);
  assert.equal((await state(workspace)).stages[started.stage_id].execution_id, started.execution_id);
});

test('an unidentified conversation cannot advance an existing workflow', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const before = await state(workspace);
  const denied = harness(workspace, ['next'], { CODEX_THREAD_ID: '', HARNESS_STAGE_EXECUTION_ID: '' });
  assert.equal(denied.code, 'SESSION_UNVERIFIED');
  assert.deepEqual(await state(workspace), before);
  const allowed = harness(workspace, ['next'], { CODEX_THREAD_ID: '019e0000-0000-7000-8000-0000000000aa' });
  assert.equal(allowed.kind, 'spawn', JSON.stringify(allowed));
});

test('a main conversation opened elsewhere can enter an explicitly selected workflow worktree', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const sessionId = '019e0000-0000-7000-8000-00000000ab12';
  const sessions = join(process.env.CODEX_HOME, 'sessions');
  await writeRollout(rolloutPath(sessions, sessionId), [{ type: 'session_meta', payload: { id: sessionId, cwd: '/another/workspace' } }]);
  const run = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-context.mjs'), '--entry'], { cwd: workspace, encoding: 'utf8', env: { ...process.env, CODEX_THREAD_ID: sessionId } });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.equal(result.session_verified, true);
  assert.equal(result.session_id, sessionId);
  assert.equal(result.workspace_root, workspace);
});

test('a Codex worker cannot rebind or advance its parent workflow', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const step = harness(workspace, ['next']);
  const before = await state(workspace);
  const parentId = before.orchestrator_session_id;
  const childId = '019e0000-0000-7000-8000-00000000ca11';
  const sessions = join(process.env.CODEX_HOME, 'sessions');
  await writeRollout(rolloutPath(sessions, childId), childRollout({ parentId, childId, cwd: workspace, agentPath: '/root/worker' }).stoppedRows);
  const denied = harness(workspace, ['next'], { CODEX_THREAD_ID: childId, HARNESS_STAGE_EXECUTION_ID: '' });
  assert.equal(denied.code, 'WORKER_NOT_ORCHESTRATOR');
  assert.deepEqual(await state(workspace), before);
  assert.equal(harness(workspace, ['next'], { CODEX_THREAD_ID: parentId }).execution_id, step.execution_id);
});

test('Claude admission binds the Agent call by the execution token without launching', async (t) => {
  if (process.platform !== 'linux') return t.skip('Claude session registry requires Linux');
  const { workspace } = await consumerWorkflow(t, REQUEST, { provider: 'claude-code' });
  const step = harness(workspace, ['next'], { CLAUDE_CONFIG_DIR: await claudeConfig(t) });
  assert.equal(step.kind, 'spawn', JSON.stringify(step));
  const { orchestrator_session_id: sessionId } = await state(workspace);
  const { admitStageDispatch } = await import(join(workspace, '.harness/src/workflow/claude-stage-dispatch.mjs'));
  const admitted = await admitStageDispatch({ hook_event_name: 'PreToolUse', tool_name: 'Agent', cwd: workspace, session_id: sessionId, tool_use_id: 'tool-1', tool_input: { subagent_type: step.subagent_type, prompt: step.prompt } });
  assert.ok(admitted?.updatedInput, JSON.stringify(admitted));
  assert.equal(admitted.updatedInput.subagent_type, step.subagent_type);
  assert.notEqual(admitted.updatedInput.prompt, step.prompt, 'the worker receives its assignment');
  const after = await state(workspace);
  assert.equal(after.stages.discover.execution_id, step.execution_id, 'no second launch');
  const unknown = await admitStageDispatch({ hook_event_name: 'PreToolUse', tool_name: 'Agent', cwd: workspace, session_id: sessionId, tool_use_id: 'tool-2', tool_input: { prompt: 'harness-execution: missing-id' } });
  assert.ok(unknown.deny);
});

test('Codex binds only the orchestrator\'s own child rollout that carries the token, then next waits', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const step = harness(workspace, ['next']);
  const sessions = join(process.env.CODEX_HOME, 'sessions');
  const parentId = (await state(workspace)).orchestrator_session_id;
  const tokenRow = { timestamp: new Date().toISOString(), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: step.prompt }] } };
  // Another orchestrator's child carrying the same token is never bound.
  const strangerId = '019e0000-0000-7000-8000-00000000bad1';
  const stranger = childRollout({ parentId: '019e0000-0000-7000-8000-0000000000aa', childId: strangerId, cwd: workspace, agentPath: '/root/stranger' }).stoppedRows;
  stranger.splice(1, 0, tokenRow);
  await writeRollout(rolloutPath(sessions, strangerId), stranger);
  const unbound = harness(workspace, ['next']);
  assert.equal(unbound.kind, 'spawn', JSON.stringify(unbound));
  assert.equal((await state(workspace)).stages.discover.native_agent_id ?? null, null);
  const childId = '019e0000-0000-7000-8000-00000000c0de';
  const agentPath = '/root/worker';
  await writeRollout(rolloutPath(sessions, parentId), parentRollout({ parentId, childId, cwd: workspace, agentPath }));
  const rows = childRollout({ parentId, childId, cwd: workspace, agentPath }).stoppedRows;
  rows.splice(1, 0, tokenRow);
  await writeRollout(rolloutPath(sessions, childId), rows);
  const waiting = harness(workspace, ['next']);
  assert.equal(waiting.kind, 'worker_return', JSON.stringify(waiting));
  assert.equal(waiting.agent_id, agentPath);
  assert.ok(waiting.assignment_path);
  assert.match(waiting.receive_command, /receive/);
  assert.equal((await state(workspace)).stages.discover.native_agent_id, agentPath);
});

test('next binds a verified Codex worker path and returns its assignment', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const launched = harness(workspace, ['next']);
  const parentId = (await state(workspace)).orchestrator_session_id;
  const childId = '019e0000-0000-7000-8000-00000000c0d1';
  const agentPath = '/root/tactical_design';
  const sessions = join(process.env.CODEX_HOME, 'sessions');
  await writeRollout(rolloutPath(sessions, parentId), parentRollout({ parentId, childId, cwd: workspace, agentPath }));
  const rows = childRollout({ parentId, childId, cwd: workspace, agentPath }).stoppedRows;
  await writeRollout(rolloutPath(sessions, childId), rows);
  const result = harness(workspace, ['next', '--bind-worker', agentPath], { CODEX_THREAD_ID: parentId });
  assert.equal(result.kind, 'worker_return', JSON.stringify(result));
  assert.equal(result.agent_id, agentPath);
  assert.equal(result.execution_id, launched.execution_id);
  assert.match(result.receive_command, /receive/);
  assert.ok(result.assignment_path);
  const wrongWorker = harness(workspace, ['next', '--bind-worker', '/root/other_worker'], { CODEX_THREAD_ID: parentId });
  assert.equal(wrongWorker.code, 'WORKER_BIND_REFUSED');
  assert.match(wrongWorker.reason, /already bound to \/root\/tactical_design/);
  const again = harness(workspace, ['next', '--bind-worker', agentPath], { CODEX_THREAD_ID: parentId });
  assert.equal(again.kind, 'worker_return', JSON.stringify(again));
  assert.equal(again.assignment_path, result.assignment_path);
  assert.equal(again.receive_command, result.receive_command);
});

test('after the discussion returns, next finishes it and asks before the next stage', async (t) => {
  const { workspace, submitStage, specPath } = await consumerWorkflow(t, REQUEST);
  const analysisPath = specPath('stakeholder-analysis.md');
  const first = harness(workspace, ['next']);
  assert.equal(bindAs(workspace, first.execution_id).status, 0);
  await submitStage({ stage: first.stage_id, started: first }, { files: { [analysisPath]: stakeholderAnalysisDocument(REQUEST) } });
  const step = harness(workspace, ['next']);
  assert.equal((await state(workspace)).stages.discover.status, 'completed', JSON.stringify(step));
  // The discussion ends with the user's decisions: the runner stops, also when next is repeated, until the user says to go on.
  assert.deepEqual([step.kind, step.stage_id, harness(workspace, ['next']).kind], ['ask', 'discover', 'ask'], JSON.stringify(step));
  assert.deepEqual(step.documents_ko, [`- [stakeholder-analysis.md](<${join(workspace, analysisPath)}>)`]);
  assert.match(step.instruction, /documents_ko line verbatim/);
  await codexUserPrompt(workspace, '진행해', { prefix: '' });
  const following = harness(workspace, ['reply', '--text', '진행해', '--intent', 'approve']);
  assert.deepEqual([following.kind, following.stage_id], ['spawn', 'requirements'], JSON.stringify(following));
});

test('a question makes next ask, and a recommended reply spawns the same stage again', async (t) => {
  const { workspace, submitStage, specPath } = await consumerWorkflow(t, REQUEST);
  const analysisPath = specPath('stakeholder-analysis.md');
  const first = harness(workspace, ['next']);
  assert.equal(bindAs(workspace, first.execution_id).status, 0);
  const question = withScopeEffect(withDecisionContext({ question_id: 'q1', title: '삭제 범위는 어디까지인가요?', options: [{ id: 'a', label: '전체', consequence: '전체 결과', evidence: [] }, { id: 'b', label: '일부', consequence: '일부 결과', evidence: [] }], recommended_option_id: 'a', rationale: '요구가 그렇게 말한다', decision_kind: null }));
  await submitStage({ stage: first.stage_id, started: first }, { status: 'action_required', code: 'USER_DECISION_REQUIRED', summary: '질문 1건', files: { [analysisPath]: stakeholderAnalysisDocument(REQUEST) }, questions: [question] });
  const asked = harness(workspace, ['next']);
  assert.equal(asked.kind, 'ask', JSON.stringify(asked));
  assert.ok(asked.questions.length >= 1, JSON.stringify(asked));
  await codexUserPrompt(workspace, '추천대로', { prefix: '' });
  const again = harness(workspace, ['reply', '--text', '추천대로', '--intent', 'recommended']);
  assert.equal(again.kind, 'spawn', JSON.stringify(again));
  assert.equal(again.stage_id, 'discover');
  assert.notEqual(again.execution_id, first.execution_id);
});

test('a refused reply comes back once with the user\'s words to map again, not as a fresh ask', async (t) => {
  const { workspace, submitStage, specPath } = await consumerWorkflow(t, REQUEST);
  const first = harness(workspace, ['next']);
  assert.equal(bindAs(workspace, first.execution_id).status, 0);
  const question = withScopeEffect(withDecisionContext({ question_id: 'q1', title: '삭제 범위는 어디까지인가요?', options: [{ id: 'a', label: '전체', consequence: '전체 결과', evidence: [] }, { id: 'b', label: '일부', consequence: '일부 결과', evidence: [] }], recommended_option_id: 'a', rationale: '요구가 그렇게 말한다', decision_kind: null }));
  await submitStage({ stage: first.stage_id, started: first }, { status: 'action_required', code: 'USER_DECISION_REQUIRED', summary: '질문 1건', files: { [specPath('stakeholder-analysis.md')]: stakeholderAnalysisDocument(REQUEST) }, questions: [question] });
  assert.equal(harness(workspace, ['next']).kind, 'ask');
  await codexUserPrompt(workspace, '추천대로', { prefix: '' });
  // The refused reply returns the same ask with the user's words; it is not a recover that sends the orchestrator to ask again.
  const reoffered = harness(workspace, ['reply', '--text', '추천대로', '--intent', 'ui_apply']);
  assert.equal(reoffered.kind, 'ask', JSON.stringify(reoffered).slice(0, 600));
  assert.equal(reoffered.user_message, '추천대로');
  assert.equal(reoffered.reply_required, true);
  assert.match(reoffered.refused_reply.reason, /ANSWER_REFUSED/);
  assert.match(reoffered.instruction, /do not ask a question of your own/);
  assert.equal(harness(workspace, ['next']).user_message, undefined, 'offered once');
  assert.equal(harness(workspace, ['reply', '--text', '추천대로', '--intent', 'recommended']).kind, 'spawn');
});

// RAG run 2026-12-31: the relay shortened the user's answer, and a request for an earlier stage was refused while a later stage asked.
const oneQuestion = async (t, more = []) => {
  const flow = await consumerWorkflow(t, REQUEST), { workspace, submitStage, specPath } = flow;
  const first = harness(workspace, ['next']);
  assert.equal(bindAs(workspace, first.execution_id).status, 0);
  const question = withScopeEffect(withDecisionContext({ question_id: 'q1', title: '삭제 범위는 어디까지인가요?', options: [{ id: 'a', label: '전체', consequence: '전체 결과', evidence: [] }, { id: 'b', label: '일부', consequence: '일부 결과', evidence: [] }], recommended_option_id: 'a', rationale: '요구가 그렇게 말한다', decision_kind: null }));
  await submitStage({ stage: first.stage_id, started: first }, { status: 'action_required', code: 'USER_DECISION_REQUIRED', summary: '질문 1건', files: { [specPath('stakeholder-analysis.md')]: stakeholderAnalysisDocument(REQUEST) }, questions: [question, ...more.map((title, index) => ({ ...question, question_id: `q${index + 2}`, title }))] });
  const asked = harness(workspace, ['next']);
  assert.equal(asked.kind, 'ask');
  return { workspace, asked };
};
test('the worker gets the whole message of the user, not the relay\'s shorter version', async (t) => {
  const { workspace, asked } = await oneQuestion(t), words = '항상 전부 지워 버려서 불편함. 그리고 되돌릴 수도 없음';
  await codexUserPrompt(workspace, words, { prefix: '' });
  const out = harness(workspace, ['reply', '--text', words, '--choices', JSON.stringify([{ question_id: asked.questions[0].question_id, text: '전부 지우는 것이 불편하다' }])]);
  assert.equal(out.kind, 'spawn', JSON.stringify(out).slice(0, 600));
  assert.equal(JSON.parse(await readFile(join(workspace, '.io/runtime/executions', out.execution_id, 'answers.json'), 'utf8'))[0].answer, words);
});
test('a summary passed as the user\'s message is replaced by what the user wrote', async (t) => {
  const { workspace, asked } = await oneQuestion(t, ['되돌리기는 언제까지 되나요?']), words = '지우는 방법을 찾아봐. 되돌리기는 하루';
  await codexUserPrompt(workspace, `${words}\n\n\nMessage from another agent\nAgent: Claude\nSession: x`, { prefix: '' });
  const texts = ['지우지 않는다', '되돌리기는 하루'], out = harness(workspace, ['reply', '--text', texts.join('. '), '--choices', JSON.stringify(asked.questions.map((question, index) => ({ question_id: question.question_id, text: texts[index] })))]);
  assert.equal(out.kind, 'spawn', JSON.stringify(out).slice(0, 600));
  assert.deepEqual(JSON.parse(await readFile(join(workspace, '.io/runtime/executions', out.execution_id, 'answers.json'), 'utf8')).map((item) => item.answer), [words, '되돌리기는 하루']);
});
test('an option the user did not pick never stands without their words', async (t) => {
  const { workspace, asked } = await oneQuestion(t), words = '따로 휴지통 화면을 만들어야 함';
  await codexUserPrompt(workspace, words, { prefix: '' });
  const out = harness(workspace, ['reply', '--text', '일부', '--choices', JSON.stringify([{ question_id: asked.questions[0].question_id, option_id: 'b' }])]);
  assert.equal(out.kind, 'spawn', JSON.stringify(out).slice(0, 600));
  assert.equal(JSON.parse(await readFile(join(workspace, '.io/runtime/executions', out.execution_id, 'answers.json'), 'utf8'))[0].answer, `일부 (b): 사용자가 쓴 말 "${words}"`);
});
test('words that belong to no question reach the worker with the answers', async (t) => {
  const { workspace, asked } = await oneQuestion(t, ['되돌리기는 언제까지 되나요?']), words = '일부만 지운다. 하루 안에 되돌린다. 그리고 앞의 기록은 틀렸으니 빼';
  await codexUserPrompt(workspace, words, { prefix: '' });
  const [one, two] = asked.questions.map((question) => question.question_id);
  const out = harness(workspace, ['reply', '--text', words, '--choices', JSON.stringify([{ question_id: one, text: '일부만 지운다.' }, { question_id: two, text: '하루 안에 되돌린다.' }])]);
  assert.equal(out.kind, 'spawn', JSON.stringify(out).slice(0, 600));
  const answers = JSON.parse(await readFile(join(workspace, '.io/runtime/executions', out.execution_id, 'answers.json'), 'utf8')).map((item) => item.answer);
  assert.equal(answers[0], '일부만 지운다.');
  assert.match(answers[1], /^하루 안에 되돌린다\.\s+\(같은 메시지의 나머지: 그리고 앞의 기록은 틀렸으니 빼\)$/);
});
test('a request for an earlier stage reaches it while a later stage waits for answers', async (t) => {
  const { workspace } = await oneQuestion(t), words = '이해관계자 토의를 다시 해줘';
  const at = (name) => join(workspace, '.io/runtime/orchestrator', name), read = async (name) => JSON.parse(await readFile(at(name), 'utf8'));
  const state = await read('state.json'), pending = await read('next-pending.json');
  await writeFile(at('state.json'), JSON.stringify({ ...state, current_stage: 'requirements', stages: { ...state.stages, requirements: { ...state.stages.discover } } }));
  await writeFile(at('next-pending.json'), JSON.stringify({ ...pending, stage_id: 'requirements' }));
  await codexUserPrompt(workspace, words, { prefix: '' });
  const out = harness(workspace, ['reply', '--revise-text', '토의 재실행', '--revise-stage', 'discover']);
  assert.deepEqual([out.kind, out.stage_id], ['spawn', 'discover'], JSON.stringify(out).slice(0, 900));
  assert.equal(JSON.parse(await readFile(join(workspace, '.io/runtime/executions', out.execution_id, 'feedback.json'), 'utf8')).inbound, words, 'the request arrives as the user wrote it');
});

// E2E 2026-12-08 finding 2: a fresh session hands the user's answer to `next --request`; an exact option label is the reply.
test('next --request with an exact option label of a single-question ask records that reply', async (t) => {
  const { workspace, submitStage, specPath } = await consumerWorkflow(t, REQUEST);
  const first = harness(workspace, ['next']);
  assert.equal(bindAs(workspace, first.execution_id).status, 0);
  const question = withScopeEffect(withDecisionContext({ question_id: 'q1', title: '삭제 범위는 어디까지인가요?', options: [{ id: 'a', label: '전체', consequence: '전체 결과', evidence: [] }, { id: 'b', label: '일부', consequence: '일부 결과', evidence: [] }], recommended_option_id: 'a', rationale: '요구가 그렇게 말한다', decision_kind: null }));
  await submitStage({ stage: first.stage_id, started: first }, { status: 'action_required', code: 'USER_DECISION_REQUIRED', summary: '질문 1건', files: { [specPath('stakeholder-analysis.md')]: stakeholderAnalysisDocument(REQUEST) }, questions: [question] });
  // Words that came before the ask was ever shown reach the orchestrator with it; the request of the finished run is not shown as new.
  const early = harness(workspace, ['next', '--request', '일부만 지우면 돼']);
  assert.deepEqual([early.kind, early.user_message], ['ask', '일부만 지우면 돼']);
  assert.deepEqual(Object.keys(early).slice(0, 2), ['kind', 'instruction'], 'a caller that shortens the output still reads what to do');
  assert.ok(!('last_reply' in early.conversation), 'the fate of an earlier message is not told as that of this one');
  if (early.revisable_stages) assert.match(early.instruction, /^user_message is not taken up yet; .*--revise-text/);
  assert.match(early.instruction, /do not ask again: pass it now/);
  await codexUserPrompt(workspace, '일부', { prefix: '' });
  const again = harness(workspace, ['next', '--request', '일부']);
  assert.equal(again.kind, 'spawn', JSON.stringify(again));
  assert.equal(again.stage_id, 'discover');
  assert.equal(again.conversation.last_reply.choices[0].option_id, 'b');
  const other = harness(workspace, ['next', '--request', '아무거나']);
  assert.notEqual(other.reply_required, true);
});

// E2E defect #9: 13 questions in one ask (~20KB) did not fit the orchestrator's tool output; next asks in batches of 4.
const SNAPSHOT_OPTIONS = (n) => [
  { id: 'discard_with_message', label: `저장하지 않고 실패 문구만 보여 준다 ${n}`, consequence: '실패한 글은 목록에 남지 않고 입력한 내용도 화면에 남지 않는다', evidence: [], effect: '실패 문구가 나오고 입력한 내용은 지워진다', example: '긴 글을 쓰던 회원이 저장에 실패하면 실패 문구만 보고 처음부터 다시 쓴다', excludes: [], scope_effect: 'within' },
  { id: 'keep_input', label: `입력한 내용을 화면에 남기고 다시 저장을 누르게 한다 ${n}`, consequence: '실패한 글은 저장되지 않고 회원이 같은 내용으로 다시 저장할 수 있다', evidence: [], effect: '실패 문구와 함께 입력 칸의 내용이 그대로 남는다', example: '긴 글을 쓰던 회원이 저장에 실패하면 같은 글을 두고 저장을 다시 누른다', excludes: [], scope_effect: 'within' },
];
const thirteen = () => Array.from({ length: 13 }, (_, i) => ({ question_id: `q${i + 1}`, title: `글 저장이 서버 오류 등으로 실패하면 어떻게 하는가 ${i + 1}`, context: { settled_rules: ['EX-03 로그인하지 않은 방문자가 글을 쓰려 하면 글이 저장되지 않고 쓰기가 거절된다', 'EX-08 내용이 비어 있는 글을 쓰면 글이 저장되지 않고 쓰기가 거절된다'], why_now: '저장 실패 결과가 정해져야 BIZ-04 실패 축과 AC-04를 확정할 수 있다' }, options: SNAPSHOT_OPTIONS(i + 1), recommended_option_id: 'discard_with_message', rationale: '요청에 없는 재시도 흐름을 만들지 않고 실패 결과만 정하는 기본값이다', decision_kind: null }));

test('13 questions are asked in batches of 4, 4, 4, 1 and only the last reply relaunches with all 13 answers', async (t) => {
  const { workspace, submitStage, specPath } = await consumerWorkflow(t, REQUEST);
  const first = harness(workspace, ['next']);
  assert.equal(bindAs(workspace, first.execution_id).status, 0);
  await submitStage({ stage: first.stage_id, started: first }, { status: 'action_required', code: 'USER_DECISION_REQUIRED', summary: '질문 13건', files: { [specPath('stakeholder-analysis.md')]: stakeholderAnalysisDocument(REQUEST) }, questions: thirteen() });
  const sizes = [];
  let step = harness(workspace, ['next']);
  const seen = [];
  for (const [index, size] of [[1, 4], [2, 4], [3, 4], [4, 1]]) {
    assert.equal(step.kind, 'ask', JSON.stringify({ ...step, conversation: undefined }).slice(0, 1500));
    assert.deepEqual(step.batch, { index, total: 4 });
    assert.equal(step.questions.length, size);
    const raw = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness.mjs'), 'next'], { cwd: workspace, encoding: 'utf8' }).stdout;
    sizes.push(Buffer.byteLength(raw));
    assert.ok(Buffer.byteLength(raw) < 8 * 1024, `next ask output is ${Buffer.byteLength(raw)} bytes`);
    seen.push(...step.questions.map((q) => q.question_id));
    const text = `${index}번째 묶음은 추천대로`;
    await codexUserPrompt(workspace, text, { prefix: '' });
    if (index === 2) step = harness(workspace, ['reply', '--text', text, '--choices', JSON.stringify(step.questions.map((q) => ({ question_id: q.question_id, option_id: 'keep_input' })))]);
    else step = harness(workspace, ['reply', '--text', text, '--intent', 'recommended']);
    if (index < 4) assert.equal((await state(workspace)).stages.discover.execution_id, first.execution_id, 'a partial reply does not relaunch the worker');
  }
  assert.deepEqual(seen.map((id) => id.split(':').pop()), thirteen().map((q, i) => String(i + 1)), 'every question is asked once, in order');
  assert.equal(step.kind, 'spawn', JSON.stringify(step).slice(0, 500));
  assert.equal(step.stage_id, 'discover');
  assert.notEqual(step.execution_id, first.execution_id);
  const input = JSON.parse(await readFile(join(workspace, '.io/runtime/executions', step.execution_id, 'decision-answers.json'), 'utf8').catch(() => 'null'))
    ?? JSON.parse(await readFile(join(workspace, '.io/runtime/executions', first.execution_id, 'decision-answers.json'), 'utf8'));
  assert.equal(input.length, 13, JSON.stringify(input).slice(0, 500));
  assert.match(input.find((a) => a.question_id.endsWith(':5')).answer, /입력한 내용을 화면에 남기고/);
  assert.match(input.find((a) => a.question_id.endsWith(':13')).answer, /저장하지 않고/);
});

// E2E 2026-12-08 finding 5: an object map of choices was silently ignored and the same ask came back as clarification_needed.
async function batchedAsk(t) {
  const { workspace, submitStage, specPath } = await consumerWorkflow(t, REQUEST);
  const first = harness(workspace, ['next']);
  assert.equal(bindAs(workspace, first.execution_id).status, 0);
  await submitStage({ stage: first.stage_id, started: first }, { status: 'action_required', code: 'USER_DECISION_REQUIRED', summary: '질문 13건', files: { [specPath('stakeholder-analysis.md')]: stakeholderAnalysisDocument(REQUEST) }, questions: thirteen() });
  return { workspace, step: harness(workspace, ['next']) };
}

test('reply accepts --choices as an object map of question_id to option_id and advances to the next batch', async (t) => {
  const { workspace, step } = await batchedAsk(t);
  assert.deepEqual(step.batch, { index: 1, total: 4 });
  const map = Object.fromEntries(step.questions.map((q) => [q.question_id, 'keep_input']));
  const text = '모두 입력 유지';
  await codexUserPrompt(workspace, text, { prefix: '' });
  const after = harness(workspace, ['reply', '--text', text, '--choices', JSON.stringify(map)]);
  assert.equal(after.kind, 'ask', JSON.stringify(after).slice(0, 800));
  assert.deepEqual(after.batch, { index: 2, total: 4 });
});

// ADR-016 D10: the runner owns worker retries. A dead Claude worker is the bound dispatch whose transcript is quiet.
const API_ERROR_ROW = { type: 'assistant', error: 'rate_limit', isApiErrorMessage: true, message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: "You've hit your limit" }] } };
const NORMAL_ROW = { type: 'assistant', message: { model: 'claude-sonnet-5-5', role: 'assistant', content: [{ type: 'text', text: '문서를 쓰는 중입니다.' }] } };

async function startClaudeWorker(workspace, step, agentId, rows, configDir) {
  const dispatch = await import(join(workspace, '.harness/src/workflow/claude-stage-dispatch.mjs'));
  const session = (await state(workspace)).orchestrator_session_id;
  const admitted = await dispatch.admitStageDispatch({ hook_event_name: 'PreToolUse', tool_name: 'Agent', cwd: workspace, session_id: session, tool_use_id: `tool-${agentId}`, tool_input: { subagent_type: step.subagent_type, prompt: step.prompt } });
  assert.ok(admitted?.updatedInput, JSON.stringify(admitted));
  await dispatch.bindStageWorker({ hook_event_name: 'SubagentStart', cwd: workspace, session_id: session, agent_type: step.subagent_type, agent_id: agentId });
  const { mkdir, utimes } = await import('node:fs/promises');
  const { realpathSync } = await import('node:fs');
  const file = join(configDir, 'projects', dispatch.claudeProjectSlug(realpathSync(workspace)), session, 'subagents', `agent-${agentId}.jsonl`);
  await mkdir(join(file, '..'), { recursive: true });
  await writeFile(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const at = new Date(Date.now() - 5 * 60 * 1000);
  await utimes(file, at, at);
}

async function claudeConfig(t) {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'next-claude-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

for (const [name, rows] of [['ended on an API error', [NORMAL_ROW, API_ERROR_ROW]], ['went silent', [NORMAL_ROW]]]) {
  test(`a Claude worker that ${name} makes next spawn the same stage with a fresh execution and no failure codes`, async (t) => {
    if (process.platform !== 'linux') return t.skip('Claude session registry requires Linux');
    const { workspace } = await consumerWorkflow(t, REQUEST, { provider: 'claude-code' });
    const configDir = await claudeConfig(t);
    const env = { CLAUDE_CONFIG_DIR: configDir };
    const first = harness(workspace, ['next'], env);
    await startClaudeWorker(workspace, first, 'agent-dead', rows, configDir);
    const step = harness(workspace, ['next'], env);
    assert.doesNotMatch(JSON.stringify(step), /WORKER_API_ERROR|DISPATCH_AGAIN|Dispatch the same stage again/);
    assert.equal(step.kind, 'spawn', JSON.stringify(step));
    assert.equal(step.stage_id, first.stage_id);
    assert.notEqual(step.execution_id, first.execution_id);
    assert.equal(step.prompt.split('\n')[0], `harness-execution: ${step.execution_id}`);
  });
}

test('after MAX_WORKER_REPAIRS dead workers in a row, next returns recover', async (t) => {
  if (process.platform !== 'linux') return t.skip('Claude session registry requires Linux');
  const { MAX_WORKER_REPAIRS } = await import('../.harness/src/workflow/claude-stage-dispatch.mjs');
  const { workspace } = await consumerWorkflow(t, REQUEST, { provider: 'claude-code' });
  const configDir = await claudeConfig(t);
  const env = { CLAUDE_CONFIG_DIR: configDir };
  let step = harness(workspace, ['next'], env);
  for (let attempt = 0; attempt < MAX_WORKER_REPAIRS; attempt += 1) {
    await startClaudeWorker(workspace, step, `agent-dead-${attempt}`, [NORMAL_ROW, API_ERROR_ROW], configDir);
    step = harness(workspace, ['next'], env);
    assert.equal(step.kind, 'spawn', JSON.stringify(step));
  }
  await startClaudeWorker(workspace, step, 'agent-dead-last', [NORMAL_ROW, API_ERROR_ROW], configDir);
  const last = harness(workspace, ['next'], env);
  assert.equal(last.kind, 'recover', JSON.stringify(last));
  assert.equal(last.code, 'WORKER_FAILED');
  assert.equal(last.execution_id, step.execution_id);
  assert.match(last.next, /next --take-over/);
  assert.match(last.reason, /failed 3 times/);
  assert.doesNotMatch(JSON.stringify(last), /WORKER_API_ERROR|DISPATCH_AGAIN/);
});

test('a bound Codex worker receives gate feedback on the same execution without repeated finish', async (t) => {
  const { workspace, submitStage, specPath } = await consumerWorkflow(t, REQUEST);
  const started = harness(workspace, ['next']);
  const parentId = (await state(workspace)).orchestrator_session_id;
  const childId = '019e0000-0000-7000-8000-00000000c0d3';
  const agentPath = '/root/gate_repair';
  const sessions = join(process.env.CODEX_HOME, 'sessions');
  await writeRollout(rolloutPath(sessions, parentId), parentRollout({ parentId, childId, cwd: workspace, agentPath }));
  await writeRollout(rolloutPath(sessions, childId), childRollout({ parentId, childId, cwd: workspace, agentPath }).stoppedRows);
  const env = { CODEX_THREAD_ID: parentId };
  assert.equal(harness(workspace, ['next', '--bind-worker', agentPath], env).kind, 'worker_return');
  await submitStage({ stage: started.stage_id, started }, { files: { [specPath('stakeholder-analysis.md')]: '# 빈 문서\n' } });
  const rejected = harness(workspace, ['next'], env);
  assert.equal(rejected.kind, 'worker_return', JSON.stringify(rejected));
  assert.equal(rejected.execution_id, started.execution_id);
  assert.equal(rejected.agent_id, agentPath);
  assert.ok(rejected.feedback_path && rejected.receive_command);
  const feedback = JSON.parse(await readFile(rejected.feedback_path, 'utf8'));
  assert.equal(feedback.gate_rejections.length, 1);
  const repeated = harness(workspace, ['next'], env);
  assert.equal(repeated.execution_id, started.execution_id);
  assert.equal(repeated.kind, 'worker_return');
  assert.equal(JSON.parse(await readFile(rejected.feedback_path, 'utf8')).gate_rejections.length, 1);
  await submitStage({ stage: started.stage_id, started }, {});
  const resubmitted = harness(workspace, ['next'], env);
  assert.equal(resubmitted.kind, 'worker_return', JSON.stringify(resubmitted));
  assert.equal(resubmitted.execution_id, started.execution_id);
  assert.equal(JSON.parse(await readFile(rejected.feedback_path, 'utf8')).gate_rejections.length, 2);
});

async function assertNoGateCode(value) {
  const { GATE_ERROR_CODES } = await import('../.harness/src/workflow/gate-error.mjs');
  const text = JSON.stringify(value);
  for (const code of Object.keys(GATE_ERROR_CODES)) assert.ok(!text.includes(code), `${code} leaked: ${text}`);
}

test('next reads a state left on an old tactical stage as the merged tactical-design stage (ADR-016 D3b)', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  harness(workspace, ['next']);
  const st = await state(workspace);
  st.current_stage = 'aggregate-design';
  st.stages['tactical-design'] = { status: 'running', execution_id: 'td-1', native_agent_id: null };
  await writeFile(join(workspace, '.io/runtime/orchestrator/state.json'), JSON.stringify(st));
  await writeFile(join(workspace, '.io/runtime/orchestrator/next-pending.json'), 'null\n');
  const step = harness(workspace, ['next']);
  // Read as aggregate-design the entry would be missing; read as tactical-design the running entry is found.
  assert.equal(step.failure_class, 'runner_recover', JSON.stringify(step));
  const detail = JSON.parse((await readFile(join(workspace, '.io/runtime/orchestrator/failure-detail.jsonl'), 'utf8')).trim().split('\n').pop());
  assert.equal(detail.code, 'WORKER_INPUT_UNAVAILABLE');
  assert.match(detail.why, /Execution input not found/);
});

// E2E 2026-12-08 finding 4: a runner-spawned worker's own finish returns only a hand-back line; next owns the batched ask.
test('a runner-spawned worker finish carries no questions and next asks them in batches', async (t) => {
  const { workspace, submitStage, specPath } = await consumerWorkflow(t, REQUEST);
  const first = harness(workspace, ['next']);
  assert.equal(bindAs(workspace, first.execution_id).status, 0);
  await submitStage({ stage: first.stage_id, started: first }, { status: 'action_required', code: 'USER_DECISION_REQUIRED', summary: '질문 7건', files: { [specPath('stakeholder-analysis.md')]: stakeholderAnalysisDocument(REQUEST) }, questions: thirteen().slice(0, 7) });
  const run = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-native-stage.mjs'), 'finish', '--root', workspace, '--execution-id', first.execution_id], { cwd: workspace, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout.trim().split('\n').pop());
  assert.equal(out.code, 'USER_DECISION_REQUIRED');
  assert.equal(out.execution_id, first.execution_id);
  assert.equal(out.result, undefined, run.stdout);
  assert.doesNotMatch(run.stdout, /questions/);
  assert.match(out.next, /harness\.mjs next/);
  const asked = harness(workspace, ['next']);
  assert.equal(asked.kind, 'ask', JSON.stringify(asked).slice(0, 1500));
  assert.ok(asked.questions.length <= 4);
  assert.deepEqual(asked.batch, { index: 1, total: 2 });
});

// E2E 2026-12-08 finding 11: a non-environment blocked stage is an ask that `reply --intent unblock` accepts; the runner
// relaunches the same stage fresh with the user's verbatim text as its feedback.
test('a blocked stage asks with reply --intent unblock, and that reply relaunches the stage with the verbatim feedback', async (t) => {
  const { workspace, submitStage, specPath } = await consumerWorkflow(t, REQUEST);
  const analysisPath = specPath('stakeholder-analysis.md');
  const first = harness(workspace, ['next']);
  assert.equal(bindAs(workspace, first.execution_id).status, 0);
  await submitStage({ stage: first.stage_id, started: first }, { status: 'blocked', code: 'PERMISSION_REQUIRED', summary: '권한이 필요합니다', files: { [analysisPath]: stakeholderAnalysisDocument(REQUEST) } });
  const asked = harness(workspace, ['next']);
  assert.equal(asked.kind, 'ask', JSON.stringify(asked));
  assert.equal(asked.status, 'blocked');
  assert.match(asked.instruction, /reply --text <verbatim> --intent unblock/);
  assert.doesNotMatch(asked.instruction, /--intent approve/);
  await codexUserPrompt(workspace, '허락', { prefix: '' });
  const again = harness(workspace, ['reply', '--text', '허락', '--intent', 'unblock']);
  assert.equal(again.kind, 'spawn', JSON.stringify(again));
  assert.equal(again.stage_id, first.stage_id);
  assert.notEqual(again.execution_id, first.execution_id);
  const { readdir } = await import('node:fs/promises');
  const dir = join(workspace, '.io/runtime/executions', again.execution_id);
  const names = await readdir(dir, { recursive: true }).catch(() => []);
  const texts = await Promise.all(names.map((name) => readFile(join(dir, name), 'utf8').catch(() => '')));
  assert.match(texts.join('\n'), /허락/, `feedback reaches the fresh execution input (${names.join(', ')})`);
});

test('an environment block is investigated automatically once before asking for help', async (t) => {
  const { workspace, submitStage } = await consumerWorkflow(t, REQUEST);
  const first = harness(workspace, ['next']);
  assert.equal(bindAs(workspace, first.execution_id).status, 0);
  await submitStage({ stage: first.stage_id, started: first }, { status: 'blocked', code: 'ENVIRONMENT_UNAVAILABLE', summary: '작업자 연결 오류' });
  const again = harness(workspace, ['next']);
  assert.equal(again.kind, 'spawn', JSON.stringify(again));
  assert.equal(again.stage_id, first.stage_id);
  assert.notEqual(again.execution_id, first.execution_id);
  assert.equal(bindAs(workspace, again.execution_id).status, 0);
  await submitStage({ stage: again.stage_id, started: again }, { status: 'blocked', code: 'ENVIRONMENT_UNAVAILABLE', summary: '외부 연결을 사용자가 승인해야 합니다' });
  const asked = harness(workspace, ['next']);
  assert.equal(asked.kind, 'ask');
  assert.match(asked.instruction, /--intent unblock/);
});

test('a saved incomplete tactical ticket is routed back to its worker without an approval ask', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const st = await state(workspace);
  st.current_stage = 'tactical-code';
  st.stages['tactical-code'] = { status: 'waiting', code: 'IMPLEMENTATION_REVISION_REQUIRED', execution_id: 'ticket-old', result_ref: 'runtime/executions/ticket-old/result.json' };
  await writeFile(join(workspace, '.io/runtime/orchestrator/state.json'), JSON.stringify(st));
  await writeFile(join(workspace, '.io/runtime/orchestrator/next-pending.json'), JSON.stringify({ stage_id: 'tactical-code', status: 'waiting', code: 'IMPLEMENTATION_REVISION_REQUIRED', summary: '구현이 미완료입니다', questions: [] }));
  await writeFile(join(workspace, '.harness/scripts/harness-native-stage.mjs'), `console.log(JSON.stringify({status:'launched',execution_id:'ticket-new',stage_id:'tactical-code',agent_profile:'tactical_implementation_agent'}));\n`);
  const result = harness(workspace, ['next']);
  assert.equal(result.kind, 'spawn', JSON.stringify(result));
  assert.equal(result.execution_id, 'ticket-new');
  await writeFile(join(workspace, '.io/runtime/orchestrator/next-pending.json'), JSON.stringify({ stage_id: 'tactical-code', status: 'waiting', code: 'IMPLEMENTATION_REVISION_REQUIRED', summary: '구현이 여전히 미완료입니다', questions: [] }));
  const exhausted = harness(workspace, ['next']);
  assert.equal(exhausted.code, 'INCOMPLETE_TICKET_RETRY');
  assert.match(exhausted.instruction, /not an approval/);
  const retried = harness(workspace, ['reply', '--text', '다시 시도', '--choices', '[{"question_id":"incomplete-ticket","option_id":"retry"}]']);
  assert.equal(retried.kind, 'spawn', JSON.stringify(retried));
});

// E2E 2026-12-08 finding 12: the unblock relaunch carries the stage's recorded answers, so the worker input names answers_path.
test('reply --intent unblock after an answered chain relaunches with the earlier answers in answers.json', async (t) => {
  const { workspace, submitStage, specPath } = await consumerWorkflow(t, REQUEST);
  const analysisPath = specPath('stakeholder-analysis.md');
  const first = harness(workspace, ['next']);
  assert.equal(bindAs(workspace, first.execution_id).status, 0);
  const question = withScopeEffect(withDecisionContext({ question_id: 'q1', title: '삭제 범위는 어디까지인가요?', options: [{ id: 'a', label: '전체', consequence: '전체 결과', evidence: [] }, { id: 'b', label: '일부', consequence: '일부 결과', evidence: [] }], recommended_option_id: 'a', rationale: '요구가 그렇게 말한다', decision_kind: null }));
  await submitStage({ stage: first.stage_id, started: first }, { status: 'action_required', code: 'USER_DECISION_REQUIRED', summary: '질문 1건', files: { [analysisPath]: stakeholderAnalysisDocument(REQUEST) }, questions: [question] });
  assert.equal(harness(workspace, ['next']).kind, 'ask');
  await codexUserPrompt(workspace, '추천대로', { prefix: '' });
  await (await import('./support/codex-user-prompt.mjs')).codexUserPrompt(workspace, '추천대로', { prefix: '' }); // the user sends it (finding 27)
  const answered = harness(workspace, ['reply', '--text', '추천대로', '--intent', 'recommended']);
  assert.equal(answered.kind, 'spawn', JSON.stringify(answered));
  const exec = (id, name) => join(workspace, '.io/runtime/executions', id, name);
  const earlier = JSON.parse(await readFile(exec(answered.execution_id, 'answers.json'), 'utf8'));
  assert.ok(earlier.length > 0 && earlier[0].question_id.startsWith(first.execution_id), JSON.stringify(earlier));
  assert.equal(bindAs(workspace, answered.execution_id).status, 0);
  await submitStage({ stage: answered.stage_id, started: answered }, { status: 'blocked', code: 'PERMISSION_REQUIRED', summary: '권한이 필요합니다', files: { [analysisPath]: stakeholderAnalysisDocument(REQUEST) } });
  assert.equal(harness(workspace, ['next']).kind, 'ask');
  await (await import('./support/codex-user-prompt.mjs')).codexUserPrompt(workspace, '허락', { prefix: '' }); // the user sends it (finding 27)
  const again = harness(workspace, ['reply', '--text', '허락', '--intent', 'unblock']);
  assert.equal(again.kind, 'spawn', JSON.stringify(again));
  assert.deepEqual(JSON.parse(await readFile(exec(again.execution_id, 'answers.json'), 'utf8')), earlier);
  assert.match(await readFile(exec(again.execution_id, 'feedback.json'), 'utf8'), /허락/);
});

test('a worker-repairable finish refusal past the repair cap ends in a user ask with the refusal, not an endless recover', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const step = harness(workspace, ['next']);
  const io = join(workspace, '.io/runtime');
  await writeFile(join(io, 'executions', step.execution_id, 'output.json'), '{}');
  await writeFile(join(io, 'orchestrator/next-gate-repairs.json'), JSON.stringify({ [step.stage_id]: 3 }));
  // The finish refusal the worker could not clear in its own session (E2E finding 15).
  await writeFile(join(workspace, '.harness/scripts/harness-native-stage.mjs'), `process.stderr.write(JSON.stringify({ error: 'Fixed requirements with domain IDs require a domain sync plan', code: 'DOMAIN_SYNC_MISSING' }) + '\\n'); process.exit(1);\n`);
  const asked = harness(workspace, ['next']);
  assert.equal(asked.kind, 'ask', JSON.stringify(asked));
  assert.equal(asked.code, 'GATE_REPAIR_EXHAUSTED');
  assert.match(asked.summary, /DOMAIN_SYNC_MISSING: Fixed requirements with domain IDs require a domain sync plan/);
  assert.equal(harness(workspace, ['next']).kind, 'ask', 'the ask persists instead of a recover loop');
});

test('a fresh run repeating the identical gate rejection asks before the cap, a different rejection relaunches', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const first = harness(workspace, ['next']);
  assert.equal(bindAs(workspace, first.execution_id).status, 0);
  const io = join(workspace, '.io/runtime');
  await writeFile(join(io, 'executions', first.execution_id, 'output.json'), '{}');
  const second = harness(workspace, ['next']);
  assert.equal(second.kind, 'spawn', JSON.stringify(second));
  assert.equal(bindAs(workspace, second.execution_id).status, 0);
  const lastPath = join(io, 'orchestrator/next-gate-last.json');
  const last = JSON.parse(await readFile(lastPath, 'utf8'));
  assert.ok(last[first.stage_id]);
  const outputOf = (id) => join(io, 'executions', id, 'output.json');
  // A different stored rejection means the new one is not a repeat: relaunch.
  await writeFile(lastPath, JSON.stringify({ [first.stage_id]: 'another rejection' }));
  await writeFile(outputOf(second.execution_id), '{}');
  const third = harness(workspace, ['next']);
  assert.equal(third.kind, 'spawn', JSON.stringify(third));
  assert.equal(bindAs(workspace, third.execution_id).status, 0);
  await writeFile(outputOf(third.execution_id), '{}');
  const asked = harness(workspace, ['next']);
  assert.equal(asked.kind, 'ask', JSON.stringify(asked));
  assert.equal(asked.code, 'GATE_REPAIR_EXHAUSTED');
  assert.equal(asked.repeated, true);
});

test('an invalid submitted result is retried with its schema errors instead of repeating runner recovery', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const first = harness(workspace, ['next']);
  assert.equal(bindAs(workspace, first.execution_id).status, 0);
  const oldOutput = join(workspace, '.io/runtime/executions', first.execution_id, 'output.json');
  await writeFile(oldOutput, '{}');
  const retry = harness(workspace, ['next']);
  assert.equal(retry.kind, 'spawn', JSON.stringify(retry));
  assert.equal(retry.stage_id, first.stage_id);
  assert.notEqual(retry.execution_id, first.execution_id);
  assert.equal(await readFile(oldOutput, 'utf8'), '{}');
  const feedback = await readFile(join(workspace, '.io/runtime/executions', retry.execution_id, 'feedback.json'), 'utf8');
  assert.match(feedback, /FORMAT_ERROR/);
  assert.match(feedback, /required/);
});

// E2E 2026-12-09 finding 17: interface blocked on the frontend-design handoff gets the runner's own ask, not a generic unblock.
async function interfaceAwaitingDesign(t, owner = 'frontend-design-brief') {
  const { TACTICAL_DESIGN_STAGES } = await import('../.harness/src/workflow/worktree-stages.mjs');
  const flow = await consumerWorkflow(t, '게시글 작성 웹 앱을 만든다');
  const statePath = join(flow.workspace, '.io/runtime/orchestrator/state.json');
  const saved = JSON.parse(await readFile(statePath, 'utf8'));
  for (const stage of TACTICAL_DESIGN_STAGES) saved.stages[stage] = { status: 'completed', code: 'OK', merged_duties: true, result_ref: `runtime/executions/${stage}/result.json` };
  await writeFile(statePath, JSON.stringify(saved));
  await flow.runStage('interface', { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', summary: '화면 설계 필요', resultExtra: { owner_stage: owner, dependency_gap: '화면 설계 brief가 없다' }, expectCommit: false });
  return { ...flow, statePath };
}

test('interface waiting for screen design launches the brief without asking; only a failed brief asks, and hold resumes interface', async (t) => {
  const flow = await interfaceAwaitingDesign(t);
  const { workspace } = flow;
  const brief = harness(workspace, ['next']);
  assert.equal(brief.kind, 'spawn', JSON.stringify(brief));
  assert.equal(brief.stage_id, 'frontend-design-brief');
  assert.equal(bindAs(workspace, brief.execution_id).status, 0);
  flow.invoke(workspace, 'harness-native-stage.mjs', ['fail', '--execution-id', brief.execution_id, '--reason', 'Confirmed provider failure']);
  const again = harness(workspace, ['next']);
  assert.equal(again.code, 'FRONTEND_DESIGN_HANDOFF', JSON.stringify(again));
  assert.equal(again.brief_attempt_ended, true);
  assert.deepEqual(again.questions[0].options.map((o) => o.id), ['ui_apply', 'ui_hold']);
  assert.match(again.instruction, /--intent ui_apply/);
  assert.match(again.instruction, /--intent ui_hold/);
  assert.equal(again.questions[0].options[1].label, 'UI 보류(화면 없이 진행)');
  const deferral = 'ui는 넘어가 지금';
  await codexUserPrompt(workspace, deferral);
  const resumed = harness(workspace, ['reply', '--text', deferral, '--intent', 'ui_hold']);
  assert.equal(resumed.kind, 'spawn', JSON.stringify(resumed));
  assert.equal(resumed.stage_id, 'interface');
});

// E2E 2026-12-09 finding 18: UI can be held without any frontend-design-brief attempt, and a stop re-shows the handoff ask.
// E2E 2026-12-09 finding 21: a block naming an earlier owner reopens that owner forward instead of a generic unblock ask.
async function interfaceBlockedOn(t, owner) {
  const { tacticalDesignFixture, throughRequirements } = await import('./support/domain-model-fixture.mjs');
  const { SETUP } = await import('./support/consumer-workflow.mjs');
  const flow = await consumerWorkflow(t, '게시글 삭제 기능을 추가해줘');
  await writeFile(join(flow.workspace, '.harness/harness.yaml'), SETUP);
  // A real requirements → tactical-design run gives the reopened owner a prior execution.
  const { approval } = await throughRequirements(flow);
  const designPath = flow.specPath('tactical-design.md');
  await flow.runStage('tactical-design', { extraArgs: approval, files: { [designPath]: tacticalDesignFixture().document }, artifacts: [{ path: designPath, kind: 'tactical_design' }] });
  const ticket = await flow.beginStage('interface');
  await flow.submitStage(ticket, { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', summary: '유스케이스 누락', resultExtra: { owner_stage: owner, dependency_gap: 'AS-03 유스케이스가 없다' } });
  flow.invoke(flow.workspace, 'harness-native-stage.mjs', ['finish', ...ticket.base]);
  return { ...flow, statePath: join(flow.workspace, '.io/runtime/orchestrator/state.json') };
}
const pendingOf = async (workspace) => JSON.parse(await readFile(join(workspace, '.io/runtime/orchestrator/next-pending.json'), 'utf8').catch(() => 'null'));

test('interface blocked naming application-service reopens tactical-design with --reopen-for, without an ask', async (t) => {
  const { workspace } = await interfaceBlockedOn(t, 'application-service');
  const blockedId = (await state(workspace)).stages.interface.execution_id;
  const out = harness(workspace, ['next']);
  const detail = await readFile(join(workspace, '.io/runtime/orchestrator/failure-detail.jsonl'), 'utf8').catch(() => '');
  assert.equal(out.kind, 'spawn', `${JSON.stringify(out)}\n${detail}`);
  assert.equal(out.stage_id, 'tactical-design');
  assert.equal(await pendingOf(workspace), null);
  const input = await readFile(join(workspace, '.io/runtime/executions', out.execution_id, 'input.json'), 'utf8').catch(() => '');
  if (input) assert.match(input, new RegExp(blockedId));
});

test('owner frontend-design-brief still gives the FRONTEND_DESIGN_HANDOFF ask', async (t) => {
  const { workspace } = await interfaceBlockedOn(t, 'frontend-design-brief');
  assert.equal(harness(workspace, ['next']).code, 'FRONTEND_DESIGN_HANDOFF');
});

test('a reopened requirements that completes again asks for approval before the stale tactical-design re-runs', async (t) => {
  const { workspace, statePath } = await interfaceBlockedOn(t, 'application-service');
  const saved = JSON.parse(await readFile(statePath, 'utf8'));
  saved.stages['tactical-design'].stale = { owner_stage: 'requirements', blocked_stage: 'interface', reopened_for: 'x', rerun_order: ['requirements', 'tactical-design', 'interface'], marked_at: new Date().toISOString() };
  saved.stages.interface.stale = { ...saved.stages['tactical-design'].stale };
  saved.current_stage = 'requirements';
  await writeFile(statePath, JSON.stringify(saved));
  await writeFile(join(workspace, '.io/runtime/orchestrator/next-pending.json'), 'null\n');
  const out = harness(workspace, ['next']);
  assert.equal(out.kind, 'ask', JSON.stringify(out));
  assert.equal(out.stage_id, 'requirements');
});

// An explicit CLI reply is the answer to the persisted pending ask; transcript ingestion may lag the user turn.
// A background Claude process reports its version string as comm; the registry entry alone proves the host.
test('a Claude registry entry identifies its host whatever the process name is', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST, { provider: 'claude-code' });
  const { claudeRegistryEntryMatches } = await import(pathToFileURL(join(workspace, '.harness/src/workflow/startup-state.mjs')));
  const entry = { pid: 42, pidDomain: 'linux:m:ns', procStart: '123', cwd: '/w', sessionId: '660ca11b-0000-4000-8000-000000000000', kind: 'bg' };
  const probe = { pid: 42, domain: 'linux:m:ns', procStart: '123', cwds: new Set(['/w']) };
  assert.equal(claudeRegistryEntryMatches(entry, probe), true);
  for (const bad of [{ procStart: '124' }, { domain: 'linux:m:other' }, { pid: 43 }, { cwds: new Set(['/x']) }]) assert.equal(claudeRegistryEntryMatches(entry, { ...probe, ...bad }), false);
  assert.equal(claudeRegistryEntryMatches(null, probe), false);
});

test('tactical-design blocked on an unfixed requirements document reopens requirements, not itself', async (t) => {
  const { throughRequirements } = await import('./support/domain-model-fixture.mjs');
  const { SETUP } = await import('./support/consumer-workflow.mjs');
  const flow = await consumerWorkflow(t, '게시글 삭제 기능을 추가해줘');
  await writeFile(join(flow.workspace, '.harness/harness.yaml'), SETUP);
  const { approval } = await throughRequirements(flow);
  const ticket = await flow.beginStage('tactical-design', { extraArgs: approval });
  await flow.submitStage(ticket, { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', summary: '요구사항 미확정', resultExtra: { owner_stage: 'requirements', dependency_gap: '- 상태: draft' }, expectCommit: false });
  flow.invoke(flow.workspace, 'harness-native-stage.mjs', ['finish', ...ticket.base]);
  const out = harness(flow.workspace, ['next']);
  assert.equal(out.kind, 'spawn', JSON.stringify(out));
  assert.equal(out.stage_id, 'requirements');
});

test('next passes the selected tactical-code batch to native admission after one runner readiness lookup', async (t) => {
  const { workspace, planSetId } = await consumerWorkflow(t, REQUEST);
  const st = await state(workspace);
  const id = 'completed-ticket';
  st.current_stage = 'tactical-code';
  st.stages['tactical-code'] = { status: 'completed', code: 'OK', execution_id: id, result_ref: `runtime/executions/${id}/result.json` };
  await writeFile(join(workspace, '.io/runtime/orchestrator/state.json'), JSON.stringify(st));
  const plans = join(workspace, 'docs/plans', planSetId);
  await mkdir(plans, { recursive: true });
  await writeFile(join(plans, 'tickets.json'), '{}');
  const readiness = join(workspace, '.harness/src/workflow/tactical-tickets.mjs');
  const original = await readFile(readiness, 'utf8');
  assert.match(original, /export async function ticketReadiness\(/);
  await writeFile(readiness, original.replace('export async function ticketReadiness(', `export async function ticketReadiness({ root }) {
    const { appendFileSync } = await import('node:fs');
    appendFileSync(root + '/.io/readiness-calls', 'runner\\n');
    return [{ plan_id: 'ticket-a', ready: true }, { plan_id: 'ticket-b', ready: true }];
  }
  async function originalTicketReadiness(`));
  await writeFile(join(workspace, '.harness/scripts/harness-native-stage.mjs'), `import { writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    writeFileSync('.io/native-admission-args', JSON.stringify(args));
    console.log(JSON.stringify({ status: 'launched', execution_id: 'next-batch', stage_id: 'tactical-code', agent_profile: 'tactical_implementation_agent' }));
  `);
  const result = harness(workspace, ['next'], { HARNESS_E2E_TELEMETRY: '1' });
  assert.equal(result.kind, 'spawn', JSON.stringify(result));
  assert.equal(result.execution_id, 'next-batch');
  assert.equal(await readFile(join(workspace, '.io/readiness-calls'), 'utf8'), 'runner\n');
  assert.deepEqual(JSON.parse(await readFile(join(workspace, '.io/native-admission-args'), 'utf8')),
    ['launch', '--stage-id', 'tactical-code', '--plan', 'ticket-a,ticket-b']);
  const timings = (await readFile(join(workspace, '.io/runtime/orchestrator/timing.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(timings.filter((item) => item.phase === 'ticket_readiness').length, 1);
  assert.equal(timings.find((item) => item.phase === 'next_to_spawn')?.execution_id, 'next-batch');
  assert.ok(timings.some((item) => item.phase === 'local_runner'));
});

test('reply --intent unblock refuses text the user sent before the ask, keeps the ask, and leaves stop unchecked', async (t) => {
  const { workspace } = await interfaceBlockedOn(t, 'application-service');
  const pendingFile = join(workspace, '.io/runtime/orchestrator/next-pending.json');
  const pending = { stage_id: 'interface', status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', summary: 'x', questions: [], unblock: true, reopen: { owner_stage: 'tactical-design', why: 'repeated', user_decision: null }, asked_at: new Date(Date.now() + 2_000).toISOString() };
  await writeFile(pendingFile, `${JSON.stringify(pending)}\n`);
  const lastReply = join(workspace, '.io/runtime/orchestrator/last-reply.json');
  await rm(lastReply, { force: true });
  await codexUserPrompt(workspace, '그냥 재시도', { prefix: '', at: new Date(Date.now() - 5_000).toISOString() });
  const refused = harness(workspace, ['reply', '--text', '그냥 재시도', '--intent', 'unblock']);
  assert.equal(refused.kind, 'recover', JSON.stringify(refused));
  assert.equal(refused.failure_class, 'user_decision');
  assert.equal((await readFile(pendingFile, 'utf8')).includes('"unblock":true'), true);
  assert.equal(await readFile(lastReply, 'utf8').catch(() => null), null);
  // The same words sent after the ask are accepted as before.
  await codexUserPrompt(workspace, '그냥 재시도', { prefix: '', at: new Date(Date.now() + 5_000).toISOString() });
  const accepted = harness(workspace, ['reply', '--text', '그냥 재시도', '--intent', 'unblock']);
  assert.equal(accepted.kind, 'spawn', JSON.stringify(accepted));
});

test('reply --intent stop needs no matching user message', async (t) => {
  const { workspace } = await interfaceBlockedOn(t, 'application-service');
  await writeFile(join(workspace, '.io/runtime/orchestrator/next-pending.json'), `${JSON.stringify({ stage_id: 'interface', status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', summary: 'x', questions: [], unblock: true, asked_at: new Date().toISOString() })}\n`);
  const stopped = harness(workspace, ['reply', '--text', '중단', '--intent', 'stop']);
  assert.equal(stopped.kind, 'recover', JSON.stringify(stopped));
  assert.equal(JSON.parse(await readFile(join(workspace, '.io/runtime/orchestrator/last-reply.json'), 'utf8')).handled_as.status, 'stop');
});

// A reopened owner that self-cancelled: the ask offers retry or stop; retry relaunches it with the reopen context and stale marks kept.
async function cancelledReopenedOwner(t) {
  const fixture = await interfaceBlockedOn(t, 'application-service');
  const { workspace, statePath } = fixture;
  const spawned = harness(workspace, ['next']);
  assert.equal(spawned.stage_id, 'tactical-design', JSON.stringify(spawned));
  const executionId = JSON.parse(await readFile(statePath, 'utf8')).stages['tactical-design'].execution_id;
  const cancelled = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-native-stage.mjs'), 'cancel', '--execution-id', executionId, '--reason', 'self-cancelled'], { cwd: workspace, encoding: 'utf8', env: { ...process.env } });
  assert.equal(cancelled.status, 0, cancelled.stderr);
  const saved = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(saved.stages['tactical-design'].status, 'cancelled');
  // The consumer's saved ask: the generic approve/revise ask the runner wrote for the CANCELLED result.
  await writeFile(join(workspace, '.io/runtime/orchestrator/next-pending.json'), `${JSON.stringify({ stage_id: 'tactical-design', status: 'cancelled', code: 'CANCELLED', summary: '취소됨', artifacts: [], questions: [], instruction: 'Show the summary ... --intent approve | --revise-text <verbatim> --revise-stage <stage-id>', asked_at: new Date().toISOString() })}\n`);
  return { ...fixture, executionId, staleBefore: saved.stages.interface.stale ?? null };
}

test('a cancelled reopened stage asks retry or stop, never approve; retry relaunches it with its reopen context', async (t) => {
  const { workspace, executionId, staleBefore } = await cancelledReopenedOwner(t);
  const asked = harness(workspace, ['next']);
  assert.equal(asked.kind, 'ask', JSON.stringify(asked));
  assert.equal(asked.code, 'STAGE_CANCELLED_RETRY');
  assert.deepEqual(asked.questions[0].options.map((option) => option.id), ['retry', 'stop']);
  assert.doesNotMatch(asked.instruction, /--intent approve/);
  assert.equal(harness(workspace, ['next']).code, 'STAGE_CANCELLED_RETRY');
  const refused = harness(workspace, ['reply', '--text', '다시 해줘', '--intent', 'retry']);
  assert.equal(refused.kind, 'recover', JSON.stringify(refused));
  assert.equal(refused.conversation.last_reply, null);
  await codexUserPrompt(workspace, '다시 해줘', { prefix: '' });
  const out = harness(workspace, ['reply', '--text', '다시 해줘', '--intent', 'retry']);
  assert.equal(out.kind, 'spawn', JSON.stringify(out));
  assert.equal(out.stage_id, 'tactical-design');
  assert.notEqual(out.execution_id, executionId);
  const findFile = (name) => spawnSync('find', [join(workspace, '..', '..'), '-path', `*${out.execution_id}/${name}`], { encoding: 'utf8' }).stdout.split('\n')[0];
  const input = JSON.parse(await readFile(findFile('input.json'), 'utf8'));
  assert.equal(input.context.reopen?.reason, 'dependency_gap');
  assert.equal(input.context.reopen.blocked_stage, 'interface');
  const feedback = JSON.parse(await readFile(findFile('feedback.json'), 'utf8'));
  assert.match(feedback.feedback, /AS-03/);
  assert.match(feedback.feedback, /다시 해줘/);
  const after = JSON.parse(await readFile(join(workspace, '.io/runtime/orchestrator/state.json'), 'utf8'));
  assert.equal(after.stages.interface.stale?.owner_stage, 'tactical-design');
  assert.ok(staleBefore);
});

test('revise-text on the cancelled stage itself retries it, and stop keeps the workflow paused', async (t) => {
  const { workspace } = await cancelledReopenedOwner(t);
  harness(workspace, ['next']);
  await codexUserPrompt(workspace, '문서 보완 후 재시도', { prefix: '' });
  const out = harness(workspace, ['reply', '--revise-text', '문서 보완 후 재시도', '--revise-stage', 'tactical-design']);
  const detail = await readFile(join(workspace, '.io/runtime/orchestrator/failure-detail.jsonl'), 'utf8').catch(() => '');
  assert.equal(out.kind, 'spawn', `${JSON.stringify(out).slice(0, 300)}\n${detail.slice(-1500)}`);
  assert.equal(out.stage_id, 'tactical-design');
});

test('revise-text naming another stage is accepted while a cancelled stage waits on its retry question', async (t) => {
  const { workspace } = await cancelledReopenedOwner(t);
  assert.equal(harness(workspace, ['next']).code, 'STAGE_CANCELLED_RETRY');
  const words = '요구사항을 더 잘게 나눠줘';
  await codexUserPrompt(workspace, words, { prefix: '' });
  const out = harness(workspace, ['reply', '--revise-text', words, '--revise-stage', 'requirements']);
  assert.equal(out.kind, 'spawn', JSON.stringify(out).slice(0, 600));
  assert.equal(out.stage_id, 'requirements');
  const findFile = (name) => spawnSync('find', [join(workspace, '..', '..'), '-path', `*${out.execution_id}/${name}`], { encoding: 'utf8' }).stdout.split('\n')[0];
  assert.match(JSON.parse(await readFile(findFile('feedback.json'), 'utf8')).feedback, /요구사항을 더 잘게 나눠줘/);
  const pending = JSON.parse(await readFile(join(workspace, '.io/runtime/orchestrator/next-pending.json'), 'utf8').catch(() => 'null'));
  assert.notEqual(pending?.stage_id, 'tactical-design', JSON.stringify(pending));
});

test('stop on a cancelled stage pauses without relaunching', async (t) => {
  const { workspace } = await cancelledReopenedOwner(t);
  harness(workspace, ['next']);
  const out = harness(workspace, ['reply', '--text', '중단', '--intent', 'stop']);
  assert.equal(out.kind, 'recover', JSON.stringify(out));
  assert.equal(out.conversation.handled_as.status, 'stop');
  const after = JSON.parse(await readFile(join(workspace, '.io/runtime/orchestrator/state.json'), 'utf8'));
  assert.equal(after.stages['tactical-design'].status, 'cancelled');
});

// A stage stored as waiting with a revision code it may not return is its own unfinished result: next relaunches it, never the code's owner.
async function interfaceUnfinished(t) {
  const flow = await interfaceAwaitingDesign(t);
  const { workspace, statePath } = flow;
  const saved = JSON.parse(await readFile(statePath, 'utf8'));
  saved.stages.interface = { ...saved.stages.interface, status: 'waiting', code: 'SPEC_REVISION_REQUIRED' };
  await writeFile(statePath, JSON.stringify(saved));
  // The result the stage stored before the receive gate existed: the envelope itself says action_required/SPEC_REVISION_REQUIRED.
  const resultPath = join(workspace, '.io', saved.stages.interface.result_ref.replace(/[^/]+$/, 'return.json'));
  const envelope = JSON.parse(await readFile(resultPath, 'utf8'));
  await writeFile(resultPath, JSON.stringify({ ...envelope, status: 'action_required', code: 'SPEC_REVISION_REQUIRED', ...(envelope.result ? { result: { ...envelope.result, status: 'action_required', code: 'SPEC_REVISION_REQUIRED' } } : {}) }));
  const bodyPath = join(workspace, '.io', saved.stages.interface.result_ref);
  const body = JSON.parse(await readFile(bodyPath, 'utf8'));
  await writeFile(bodyPath, JSON.stringify({ ...body, status: 'action_required', code: 'SPEC_REVISION_REQUIRED' }));
  return { workspace, statePath, executionId: saved.stages.interface.execution_id };
}

test('next relaunches interface by itself when it stored SPEC_REVISION_REQUIRED as unfinished work', async (t) => {
  const { workspace } = await interfaceUnfinished(t);
  const out = harness(workspace, ['next']);
  assert.equal(out.kind, 'spawn', JSON.stringify(out).slice(0, 400));
  assert.equal(out.stage_id, 'interface');
});

test('after the continuation rounds run out, the ask names reply --revise-stage interface and that reply relaunches interface', async (t) => {
  const { workspace } = await interfaceUnfinished(t);
  await mkdir(join(workspace, '.io/runtime/orchestrator'), { recursive: true });
  await writeFile(join(workspace, '.io/runtime/orchestrator/next-autonomous-recovery.json'), JSON.stringify({ 'interface:UNFINISHED:1': 'a', 'interface:UNFINISHED:2': 'b', 'interface:UNFINISHED:3': 'c' }));
  const asked = harness(workspace, ['next']);
  assert.doesNotMatch(JSON.stringify(asked), /"stage_id":"requirements"/, JSON.stringify(asked).slice(0, 400));
  assert.match(asked.instruction ?? '', /--revise-stage interface/, JSON.stringify(asked).slice(0, 400));
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const stagesOf = async () => { const state = JSON.parse(await readFile(statePath, 'utf8')); return (state.state ?? state).stages; };
  const { findExecutionInput } = await import('../.harness/src/workflow/execution-input.mjs');
  const before = (await stagesOf()).interface;
  const old = await findExecutionInput(workspace, before.execution_id);
  await writeFile(join(workspace, old.path), JSON.stringify({ ...old.input, input_refs: [...old.input.input_refs, { base: 'session', path: before.result_ref, kind: 'dependency_gap_result' }] }));
  const words = '이어서 마무리해';
  await codexUserPrompt(workspace, words, { prefix: '' });
  const out = harness(workspace, ['reply', '--revise-text', words, '--revise-stage', 'interface', '--rerun', 'true']);
  assert.equal(out.kind, 'spawn', JSON.stringify(out).slice(0, 400));
  assert.equal(out.stage_id, 'interface');
  const { RERUN_FEEDBACK } = await import('../.harness/src/workflow/answer-text.mjs');
  const state = JSON.parse(await readFile(join(workspace, '.io/runtime/orchestrator/state.json'), 'utf8'));
  const { feedback } = JSON.parse(await readFile(join(workspace, '.io/runtime/executions', (state.state ?? state).stages.interface.execution_id, 'feedback.json'), 'utf8'));
  assert.ok(feedback.startsWith(RERUN_FEEDBACK) && !feedback.includes(words), feedback);
  const { input } = await findExecutionInput(workspace, (await stagesOf()).interface.execution_id);
  assert.ok(input.input_refs.length && !input.input_refs.some((ref) => ref.kind.startsWith('dependency_gap_')), 'a plain rerun is not given the gap of an earlier reopen');
});

const UI_HEAD = '| 화면 | AS | 필요 응답 필드 | 근거 |\n|---|---|---|---|\n';
const uiRows = (title) => `# UI\n\n${UI_HEAD}| 검색 | AS-01 | ${title} | BIZ-01 |\n| 목록 | AS-02 | name | BIZ-02 |\n`;
const designRows = (search) => `# D\n\n| AS-01 | ${search} | BIZ-01 |\n| AS-02 | list | BIZ-02 |\n`;

// Shaped like the live consumer: no plan set recorded on workflow-compose, a brief older than any design record, an old-layout interface.
async function designConsumer(t, { brief, interfaceEntry } = {}) {
  const { TACTICAL_DESIGN_STAGES } = await import('../.harness/src/workflow/worktree-stages.mjs');
  const flow = await consumerWorkflow(t, '게시글 검색 웹 앱을 만든다');
  const { workspace } = flow;
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  // One real execution supplies the recorded input and return that the later stages are given here.
  await flow.runStage('discover', { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', resultExtra: { owner_stage: 'requirements', dependency_gap: 'fixture' }, expectCommit: false });
  const saved = JSON.parse(await readFile(statePath, 'utf8'));
  delete saved.stages['workflow-compose'].plan_set_id;
  const done = { ...(saved.stages.discover || saved.stages[saved.current_stage]), status: 'completed', code: 'OK', merged_duties: true };
  for (const stage of ['requirements', ...TACTICAL_DESIGN_STAGES, 'tactical-design']) saved.stages[stage] = done;
  saved.current_stage = 'tactical-design';
  await writeFile(statePath, JSON.stringify(saved));
  const { planSetId } = flow;
  const put = async (path, text) => { await mkdir(join(workspace, path, '..'), { recursive: true }); await writeFile(join(workspace, path), text); };
  await put(`docs/specs/${planSetId}/tactical-design.md`, designRows('search'));
  const uiPath = `docs/implementation/${planSetId}/ui.md`;
  const { executionInputAbsolutePath } = await import('../.harness/src/workflow/execution-input.mjs');
  const assignment = async (id) => {
    let feedback = '';
    try { feedback = readFileSync(join(workspace, '.io/runtime/executions', id, 'feedback.json'), 'utf8'); } catch { /* no feedback */ }
    return readFileSync(await executionInputAbsolutePath(workspace, id), 'utf8') + feedback;
  };
  const completeBrief = async (spawn, ui) => {
    assert.equal(bindAs(workspace, spawn.execution_id).status, 0);
    await flow.submitStage({ stage: 'frontend-design-brief', started: { execution_id: spawn.execution_id } }, { files: ui ? { [uiPath]: ui } : {}, resultExtra: { skill: 'frontend-design' } });
    flow.invoke(workspace, 'harness-native-stage.mjs', ['finish', '--execution-id', spawn.execution_id]);
  };
  // The old brief and the old-layout interface are real executions, followed by no design record.
  const submit = async (stage, spawn) => {
    assert.equal(bindAs(workspace, spawn.execution_id).status, 0);
    await flow.submitStage({ stage, started: { execution_id: spawn.execution_id } }, {});
    await flow.passDesignReviews(spawn.execution_id);
    flow.invoke(workspace, 'harness-native-stage.mjs', ['finish', '--execution-id', spawn.execution_id]);
  };
  if (brief) await completeBrief(nextSpawn(workspace, 'frontend-design-brief'), uiRows('title'));
  if (interfaceEntry) {
    await submit('interface', nextSpawn(workspace, 'interface'));
    await rm(join(workspace, '.io/runtime/orchestrator/frontend-design-record.json'), { force: true });
  }
  return { ...flow, statePath, planSetId, put, assignment, completeBrief };
}

const nextSpawn = (workspace, stage) => {
  const out = harness(workspace, ['next']);
  assert.equal(out.kind, 'spawn', JSON.stringify(out));
  assert.equal(out.stage_id, stage, JSON.stringify(out));
  return out;
};

for (const [name, ui] of [['applies', uiRows('title')], ['does not apply', null]]) {
  test(`frontend design runs after tactical design and before interface, and resumes it without asking when UI ${name}`, async (t) => {
    const flow = await designConsumer(t);
    await flow.completeBrief(nextSpawn(flow.workspace, 'frontend-design-brief'), ui);
    nextSpawn(flow.workspace, 'interface');
  });
}

test('migration: an old brief reruns once in update mode, later only the affected screens are revisited, and a UI finding is handed back', async (t) => {
  const flow = await designConsumer(t, { brief: true, interfaceEntry: true });
  const { workspace, planSetId, statePath } = flow;
  assert.equal(harness(workspace, ['next']).kind, 'ask');
  await codexUserPrompt(workspace, '승인', { prefix: '' });
  const migrated = harness(workspace, ['reply', '--text', '승인', '--intent', 'approve']);
  assert.equal(migrated.stage_id, 'frontend-design-brief', JSON.stringify(migrated));
  assert.match(await flow.assignment(migrated.execution_id), /Update mode/);
  await flow.completeBrief(migrated, uiRows('title'));
  const carried = nextSpawn(workspace, 'to-ticket');
  assert.doesNotMatch(await flow.assignment(carried.execution_id), /data the screens in ui.md need changed/);
  flow.invoke(workspace, 'harness-native-stage.mjs', ['fail', '--execution-id', carried.execution_id, '--reason', 'Confirmed provider failure']);

  const saved = JSON.parse(await readFile(statePath, 'utf8'));
  delete saved.stages['to-ticket'];
  saved.current_stage = 'interface';
  await writeFile(statePath, JSON.stringify(saved));
  await flow.put(`docs/specs/${planSetId}/tactical-design.md`, designRows('search, shows rank'));
  assert.equal(harness(workspace, ['next']).kind, 'ask');
  await codexUserPrompt(workspace, '승인', { prefix: '' });
  const update = harness(workspace, ['reply', '--text', '승인', '--intent', 'approve']);
  assert.equal(update.stage_id, 'frontend-design-brief', JSON.stringify(update));
  assert.match(await flow.assignment(update.execution_id), /Affected screens: 검색\./);
  await flow.completeBrief(update, uiRows('title, rank'));
  const rerun = nextSpawn(workspace, 'interface');
  assert.match(await flow.assignment(rerun.execution_id), /Changed screens: 검색\. Unchanged screens: 목록\./);
});

test('the screen stage leaves only ui.md, and the words of a user who has it revised reach its worker', async (t) => {
  const flow = await designConsumer(t);
  const { workspace, statePath } = flow;
  await flow.completeBrief(nextSpawn(workspace, 'frontend-design-brief'), uiRows('title'));
  const waiting = nextSpawn(workspace, 'interface');
  assert.doesNotMatch(await flow.assignment(waiting.execution_id), /frontend_design_brief/);
  flow.invoke(workspace, 'harness-native-stage.mjs', ['cancel', '--execution-id', waiting.execution_id, '--reason', 'paused by the user']);
  const words = '검색 화면에 순위도 보여 줘';
  await codexUserPrompt(workspace, words, { prefix: '' });
  const again = harness(workspace, ['reply', '--revise-text', words, '--revise-stage', 'frontend-design-brief']);
  assert.equal(again.stage_id, 'frontend-design-brief', JSON.stringify(again).slice(0, 900));
  assert.ok((await flow.assignment(again.execution_id)).includes(words));
  await flow.completeBrief(again, uiRows('title, rank'));
  assert.equal(JSON.parse(await readFile(statePath, 'utf8')).stages['frontend-design-brief'].status, 'completed');
  // A revision the user asked for is shown to them before the next stage.
  assert.equal(harness(workspace, ['next']).kind, 'ask');
  await codexUserPrompt(workspace, '승인', { prefix: '' });
  assert.equal(harness(workspace, ['reply', '--text', '승인', '--intent', 'approve']).stage_id, 'interface');
});

test('a contract finding about ui.md recorded for the retired tactical-ui stage reaches the frontend design stage', async (t) => {
  const { workspace } = await interfaceAwaitingDesign(t, 'tactical-ui');
  nextSpawn(workspace, 'frontend-design-brief');
});
