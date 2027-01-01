// A user can pause a running stage: `next --pause` cancels it without relaunch; the tool lock and Stop hook point to it.
import './support/trusted-codex-home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { consumerWorkflow } from './support/consumer-workflow.mjs';
import { writeGuardDecision } from '../.harness/scripts/harness-write-guard.mjs';
import { continuation } from '../.harness/scripts/harness-orchestrator-stop.mjs';
import { lastFailure, logFailureDetail } from '../.harness/src/workflow/orchestrator-failure.mjs';

function harness(workspace, args) {
  const session = JSON.parse(readFileSync(join(workspace, '.io/runtime/orchestrator/state.json'), 'utf8')).orchestrator_session_id;
  const run = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness.mjs'), ...args], { cwd: workspace, encoding: 'utf8', env: { ...process.env, CODEX_THREAD_ID: session } });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  return JSON.parse(run.stdout);
}
const stateOf = (workspace) => JSON.parse(readFileSync(join(workspace, '.io/runtime/orchestrator/state.json'), 'utf8'));

test('next --pause cancels the running stage; next then asks retry or stop and never relaunches', async (t) => {
  const { workspace } = await consumerWorkflow(t, '게시글 삭제 기능을 추가해줘');
  const spawned = harness(workspace, ['next']);
  assert.equal(spawned.kind, 'spawn', JSON.stringify(spawned));
  const bound = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-native-stage.mjs'), 'bind', '--execution-id', spawned.execution_id, '--agent-id', '/root/w'], { cwd: workspace, encoding: 'utf8' });
  assert.equal(bound.status, 0, bound.stderr);
  const paused = harness(workspace, ['next', '--pause']);
  assert.equal(paused.kind, 'paused', JSON.stringify(paused));
  assert.equal(paused.execution_id, spawned.execution_id);
  assert.equal(paused.worker, '/root/w');
  assert.match(paused.instruction, /Korean/);
  assert.equal(stateOf(workspace).stages[spawned.stage_id].status, 'cancelled');
  const asked = harness(workspace, ['next']);
  assert.equal(asked.kind, 'ask', JSON.stringify(asked));
  assert.equal(asked.code, 'STAGE_CANCELLED_RETRY');
  // Nothing is running now: pause changes nothing.
  const before = JSON.stringify(stateOf(workspace));
  const again = harness(workspace, ['next', '--pause']);
  assert.equal(again.kind, 'paused');
  assert.equal(again.code, 'NOTHING_RUNNING');
  assert.equal(JSON.stringify(stateOf(workspace)), before);
  // The user wrote twice since the question: both count, and the request is taken up instead of being asked about again.
  const session = stateOf(workspace).orchestrator_session_id, sessions = join(process.env.CODEX_HOME, 'sessions/2026/12/31');
  mkdirSync(sessions, { recursive: true });
  const row = (type, payload) => JSON.stringify({ timestamp: new Date().toISOString(), type, payload });
  writeFileSync(join(sessions, `rollout-2026-12-31T00-00-00-${session}.jsonl`), `${[row('session_meta', { id: session, cwd: workspace }), ...['잠깐 기다려', '제목만 바꿔 줘'].map((message) => row('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: message }], internal_chat_message_metadata_passthrough: { content_item_kinds: ['user.text'] } }))].join('\n')}\n`);
  const taken = harness(workspace, ['reply', '--revise-text', '제목만 바꿔 줘', '--revise-stage', spawned.stage_id]);
  assert.equal(taken.kind, 'spawn', JSON.stringify(taken));
  assert.match(readFileSync(join(workspace, '.io/runtime/executions', taken.execution_id, 'feedback.json'), 'utf8'), /제목만 바꿔 줘/);
});

test('the tool lock allows next --pause and points a blocked native cancel to it', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pause-lock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.io/runtime/next-launch'), { recursive: true });
  mkdirSync(join(root, '.io/runtime/orchestrator/hook-sessions'), { recursive: true });
  mkdirSync(join(root, '.harness/scripts'), { recursive: true });
  writeFileSync(join(root, '.io/worktree.json'), JSON.stringify({ schema_version: 1, state: 'active', workspace: root }));
  writeFileSync(join(root, '.harness/scripts/harness-native-stage.mjs'), '');
  writeFileSync(join(root, '.io/runtime/orchestrator/hook-sessions/s'), '');
  writeFileSync(join(root, '.io/runtime/orchestrator/state.json'), JSON.stringify({ status: 'running' }));
  writeFileSync(join(root, '.io/runtime/orchestrator/next-pending.json'), 'null\n');
  const env = { ...process.env }; delete env.HARNESS_STAGE_EXECUTION_ID;
  const decide = (command) => writeGuardDecision({ hook_event_name: 'PreToolUse', session_id: 's', cwd: root, tool_name: 'Bash', tool_use_id: 'c', tool_input: { command } }, env);
  assert.equal(decide('node .harness/scripts/harness.mjs next --pause'), null);
  assert.match(decide('node .harness/scripts/harness-native-stage.mjs cancel --execution-id x --reason y'), /next --pause/);
  assert.doesNotMatch(decide('rm -rf src'), /--pause/);
});

test('the Stop hook blocks once and does not block again until next or reply ran', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pause-stop-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, '.io/runtime/orchestrator'); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ status: 'running', orchestrator_provider: 'codex', orchestrator_session_id: 'session', current_stage: 'interface', stages: { interface: { status: 'running', native_managed: true, execution_id: 'interface-1', native_agent_id: '/root/w' } } }));
  const transcript = join(root, 'transcript');
  const event = { hook_event_name: 'Stop', cwd: root, session_id: 'session', turn_id: 'turn', transcript_path: transcript };
  writeFileSync(transcript, '');
  const first = continuation(event);
  assert.equal(first?.decision, 'block');
  assert.match(first.reason, /next --pause/);
  assert.equal(continuation(event), null, 'the block was ignored');
  const call = (text, at) => JSON.stringify({ timestamp: at, type: 'response_item', payload: { type: 'function_call', arguments: JSON.stringify({ cmd: text }), internal_chat_message_metadata_passthrough: { turn_id: 'turn' } } });
  writeFileSync(transcript, `${call('git status', new Date(Date.now() + 1000).toISOString())}\n`);
  assert.equal(continuation(event), null, 'an unrelated command is not a follow-up');
  writeFileSync(transcript, `${call('node .harness/scripts/harness.mjs next', new Date(Date.now() + 1000).toISOString())}\n`);
  assert.equal(continuation(event)?.decision, 'block');
});

test('a submitted result that next does not record is sent back once, not again and again', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pause-submitted-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, '.io/runtime/orchestrator'), run = join(root, '.io/runtime/executions/requirements-1'); mkdirSync(dir, { recursive: true }); mkdirSync(run, { recursive: true });
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ status: 'running', orchestrator_provider: 'codex', orchestrator_session_id: 'session', current_stage: 'requirements', stages: { requirements: { status: 'running', native_managed: true, execution_id: 'requirements-1', native_agent_id: '/root/w' } } }));
  writeFileSync(join(run, 'output.json'), '{}');
  const transcript = join(root, 'transcript'), event = { hook_event_name: 'Stop', cwd: root, session_id: 'session', turn_id: 'turn', transcript_path: transcript };
  writeFileSync(transcript, '');
  assert.match(continuation(event)?.reason, /records the result/);
  const next = () => writeFileSync(transcript, `${JSON.stringify({ timestamp: new Date(Date.now() + 1000).toISOString(), type: 'response_item', payload: { type: 'function_call', arguments: 'node .harness/scripts/harness.mjs next', internal_chat_message_metadata_passthrough: { turn_id: 'turn' } } })}\n`);
  next();
  assert.equal(continuation(event), null, 'the same submission was refused again');
  utimesSync(join(run, 'output.json'), new Date(), new Date(Date.now() + 5000));
  assert.equal(continuation(event)?.decision, 'block', 'a new submission');
});

test('the reason of the last failure can be compared with the next one', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'last-failure-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(lastFailure(root), null);
  logFailureDetail(root, { code: 'A', why: 'x' }); logFailureDetail(root, { code: 'FINISH_FAILED', why: 'y' });
  assert.deepEqual([lastFailure(root).code, lastFailure(root).why], ['FINISH_FAILED', 'y']);
});
