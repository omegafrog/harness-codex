import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { continuation } from '../.harness/scripts/harness-orchestrator-stop.mjs';
import { codexOrchestratorStopHook, inspectCodexHookTrust, syncCodexSubagentHook } from '../.codex/harness/providers/codex.mjs';

test('continues only an unbound stage launched after a direct worker returned in this turn', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'harness-continuation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, '.io/runtime/orchestrator'); mkdirSync(dir, { recursive: true });
  const state = { status: 'running', orchestrator_provider: 'codex', orchestrator_session_id: 'session', current_stage: 'requirements', stages: { requirements: { status: 'running', native_managed: true, execution_id: 'requirements-1', started_at: '2026-12-12T03:00:38Z' } } };
  const save = () => writeFileSync(join(dir, 'state.json'), JSON.stringify(state)); save();
  const transcript = join(root, 'transcript');
  const row = { timestamp: '2026-12-12T03:00:32Z', type: 'response_item', payload: { type: 'agent_message', author: '/root/requirements', content: [{ type: 'input_text', text: 'Message Type: FINAL_ANSWER' }], internal_chat_message_metadata_passthrough: { turn_id: 'turn' } } };
  writeFileSync(transcript, JSON.stringify(row));
  const event = { hook_event_name: 'Stop', cwd: root, session_id: 'session', turn_id: 'turn', transcript_path: transcript };
  assert.equal(continuation(event)?.decision, 'block');
  // A damaged line left by a crash earlier in the session does not turn the guard off.
  rmSync(join(dir, 'stop-hook-blocks.json')); // a repeat block needs a next/reply call in between (tests/user_pause.test.mjs)
  writeFileSync(transcript, `${'\0'.repeat(64)}\n{"truncated\n${JSON.stringify(row)}`);
  assert.equal(continuation(event)?.decision, 'block');
  rmSync(join(dir, 'stop-hook-blocks.json'));
  writeFileSync(transcript, JSON.stringify(row));
  // An earlier block of the turn, and its reason recorded as a user message, keep the guard on until the per-turn cap.
  const said = (text) => JSON.stringify({ ...row, timestamp: '2026-12-12T03:00:40Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }], internal_chat_message_metadata_passthrough: { turn_id: 'turn' } } });
  writeFileSync(transcript, `${JSON.stringify(row)}\n${said('<hook_prompt hook_run_id="stop:1">Continue.</hook_prompt>')}`);
  assert.equal(continuation({ ...event, stop_hook_active: true })?.decision, 'block');
  writeFileSync(join(dir, 'stop-hook-blocks.json'), JSON.stringify({ session_id: 'session', turn_id: 'turn', count: 30 }));
  assert.equal(continuation({ ...event, stop_hook_active: true }), null);
  rmSync(join(dir, 'stop-hook-blocks.json'));
  writeFileSync(transcript, `${JSON.stringify(row)}\n${said('여기서 멈춰')}`);
  assert.equal(continuation(event), null, 'the user spoke after the worker returned');
  writeFileSync(transcript, JSON.stringify(row));
  assert.equal(continuation({ ...event, session_id: 'other' }), null);
  assert.equal(continuation({ ...event, turn_id: 'other' }), null);
  state.stages.requirements.native_agent_id = '/root/worker'; save();
  assert.match(continuation(event)?.reason, /harness\.mjs next[\s\S]*relaunches the stage when the worker ended without a result/);
  mkdirSync(join(root, '.io/runtime/executions/requirements-1'), { recursive: true });
  writeFileSync(join(root, '.io/runtime/executions/requirements-1/result.json'), '{}');
  assert.equal(continuation(event), null);
  rmSync(join(root, '.io/runtime/executions/requirements-1/result.json'));
  // stop_hook_active stays blocked for a bound worker, until the per-turn cap.
  const active = { ...event, stop_hook_active: true };
  rmSync(join(dir, 'stop-hook-blocks.json'), { force: true });
  assert.equal(continuation(active)?.decision, 'block');
  writeFileSync(join(dir, 'stop-hook-blocks.json'), JSON.stringify({ session_id: 'session', turn_id: 'turn', count: 30 }));
  assert.equal(continuation(active), null);
  writeFileSync(join(dir, 'stop-hook-blocks.json'), JSON.stringify({ session_id: 'session', turn_id: 'old', count: 30 }));
  writeFileSync(join(root, '.io/runtime/executions/requirements-1/output.json'), '{}');
  assert.match(continuation(active)?.reason, /output\.json[\s\S]*harness\.mjs next/);
  assert.equal(JSON.parse(readFileSync(join(dir, 'stop-hook-blocks.json'), 'utf8')).turn_id, 'turn');
  rmSync(join(root, '.io/runtime/executions/requirements-1/output.json'));
  delete state.stages.requirements.native_agent_id; save();
  writeFileSync(join(dir, 'next-pending.json'), JSON.stringify({ code: 'USER_DECISION_REQUIRED' }));
  assert.equal(continuation(event), null);
});

test('continues a stage that an answer of the user started in this turn', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'harness-continuation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, '.io/runtime/orchestrator'); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ status: 'running', orchestrator_provider: 'codex', orchestrator_session_id: 'session', current_stage: 'discover', stages: { discover: { status: 'running', native_managed: true, execution_id: 'discover-2', started_at: '2026-12-12T03:00:35Z' } } }));
  const transcript = join(root, 'transcript'), event = { hook_event_name: 'Stop', cwd: root, session_id: 'session', turn_id: 'turn', transcript_path: transcript };
  const row = (second, payload) => JSON.stringify({ timestamp: `2026-12-12T03:00:${second}Z`, type: 'response_item', payload: { ...payload, internal_chat_message_metadata_passthrough: { turn_id: 'turn' } } });
  const user = (second) => row(second, { type: 'message', role: 'user', content: [{ type: 'input_text', text: '맞음' }] });
  const call = (second, command) => row(second, { type: 'custom_tool_call', input: `node .harness/scripts/${command}` });
  const stop = (...rows) => { rmSync(join(dir, 'stop-hook-blocks.json'), { force: true }); writeFileSync(transcript, rows.join('\n')); return continuation(event)?.decision ?? null; };
  assert.equal(stop(user('20'), call('30', 'harness.mjs reply --text 맞음 --intent recommended')), 'block');
  assert.equal(stop(user('20'), call('30', 'harness.mjs reply --text 맞음'), user('40')), null, 'the user spoke after the start');
  assert.equal(stop(user('20'), call('50', 'harness.mjs next')), null, 'the stage was not started by this turn');
  assert.equal(stop(user('20'), call('30', 'harness-progress.mjs')), null);
});

test('installer registers continuation hook and reports missing trust', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'harness-continuation-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  await syncCodexSubagentHook({ CODEX_HOME: home });
  const hooks = JSON.parse(readFileSync(join(home, 'hooks.json'), 'utf8'));
  assert.deepEqual(hooks.hooks.Stop[0].hooks[0], codexOrchestratorStopHook());
  assert.equal((await inspectCodexHookTrust({ CODEX_HOME: home })).continuation_guard, 'untrusted');
});
