import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { helperResultText, helperResultSendBackReason, helperResultRelative, HELPER_RESULT_TYPES } from '../.harness/src/workflow/helper-result.mjs';

const script = fileURLToPath(new URL('../.harness/scripts/harness-agent-event.mjs', import.meta.url));
const executionId = 'exec-1';

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'helper-result-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const session = join(root, '.io');
  mkdirSync(join(session, 'runtime/executions', executionId), { recursive: true });
  const fire = (name, agent_id, extra = {}, agent_type = 'code_researcher') => spawnSync('node', [script], {
    input: JSON.stringify({ hook_event_name: name, session_id: 's1', agent_id, agent_type, cwd: root, ...extra }), encoding: 'utf8', timeout: 20000,
    env: { ...process.env, HARNESS_SESSION_DIR: session, HARNESS_STAGE_EXECUTION_ID: executionId },
  });
  const records = () => readFileSync(join(session, 'runtime/executions', executionId, 'subagents.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { session, fire, records };
}

test('SubagentStart assigns a result path, records it and injects the instruction', (t) => {
  const { session, fire, records } = setup(t);
  const out = fire('SubagentStart', 'a1');
  assert.equal(out.status, 0, out.stderr);
  const start = records()[0];
  assert.equal(start.result_path, 'runtime/executions/exec-1/helper-results/a1.txt');
  assert.match(JSON.parse(out.stdout).hookSpecificOutput.additionalContext, /helper-results\/a1\.txt/);
  assert.equal(statSync(join(session, 'runtime/executions/exec-1/helper-results')).mode & 0o777, 0o700);
});

test('SubagentStop records the file content as the result and keeps the short final message', (t) => {
  const { session, fire, records } = setup(t);
  fire('SubagentStart', 'a1');
  const full = 'x'.repeat(30000);
  writeFileSync(join(session, 'runtime/executions/exec-1/helper-results/a1.txt'), full);
  const out = fire('SubagentStop', 'a1', { last_assistant_message: '{"result_path":"p","summary":"s","findings":[]}' });
  assert.equal(out.status, 0, out.stderr);
  const stop = records().at(-1);
  assert.equal(stop.result, full);
  assert.match(stop.final_message, /result_path/);
  assert.equal(stat(session), 0o600);
  function stat(s) { return statSync(join(s, 'runtime/executions/exec-1/helper-results/a1.txt')).mode & 0o777; }
});

test('a missing result file is recorded and the final message stays the result; a legacy run without a path uses the final message', (t) => {
  const { fire, records } = setup(t);
  fire('SubagentStart', 'a1');
  fire('SubagentStop', 'a1', { last_assistant_message: 'short' });
  const missing = records().at(-1);
  assert.equal(missing.result_file_status, 'missing_final_message_used');
  assert.equal(missing.result, 'short');
  fire('SubagentStop', 'legacy', { last_assistant_message: 'old complete reply' });
  const legacy = records().at(-1);
  assert.equal(legacy.result, 'old complete reply');
  assert.equal(legacy.result_path, undefined);
});

test('an invalid JSON file and an oversize final message are flagged by the shared reader', async (t) => {
  const { session } = setup(t);
  const event = { agent_id: 'r1', agent_type: 'tactical_contract_reviewer' };
  const relative = helperResultRelative({ session, executionId, agentId: 'r1', agentType: event.agent_type });
  mkdirSync(join(session, 'runtime/executions/exec-1/helper-results'), { recursive: true });
  const start = { result_path: relative };
  assert.equal((await helperResultText({ session, executionId, event, start, finalText: '{}' })).status, 'missing');
  writeFileSync(join(session, relative), 'not json');
  const invalid = await helperResultText({ session, executionId, event, start, finalText: '{}' });
  assert.equal(invalid.status, 'invalid');
  assert.match(helperResultSendBackReason(invalid), new RegExp(relative));
  writeFileSync(join(session, relative), '{"verdict":"pass"}');
  const big = await helperResultText({ session, executionId, event, start, finalText: 'y'.repeat(5000) });
  assert.deepEqual([big.status, big.oversize], ['ok', true]);
  assert.match(helperResultSendBackReason(big), /over 4096/);
  assert.equal((await helperResultText({ session, executionId, event, start: { result_path: '../x.json' }, finalText: '{}' })).status, 'unsafe');
  assert.equal((await helperResultText({ session, executionId, event, start: {}, finalText: '{}' })).status, 'legacy');
  assert.ok(HELPER_RESULT_TYPES.has('tactical_contract_reviewer') && !HELPER_RESULT_TYPES.has('plan_reviewer'));
});

test('a helper that could not write its result file but returned the complete result is accepted, not sent back', async (t) => {
  const { fire, records } = setup(t);
  fire('SubagentStart', 'a2');
  const full = JSON.stringify({ verdict: 'pass', findings: [], checked: [{ id: 'AS-01', result: 'ok', evidence: 'x', paths: ['src/A.java'] }] });
  fire('SubagentStop', 'a2', { last_assistant_message: full });
  const stop = records().at(-1);
  assert.equal(stop.result, full);
  assert.equal(stop.result_file_status, 'missing_final_message_used');
  const reply = await helperResultText({ session: '/nonexistent', executionId, event: { agent_id: 'a2', agent_type: 'tactical_contract_reviewer' }, start: { result_path: helperResultRelative({ session: '/nonexistent', executionId, agentId: 'a2', agentType: 'tactical_contract_reviewer' }) }, finalText: full });
  assert.equal(reply.status, 'final_message');
  assert.equal(helperResultSendBackReason(reply), null);
  const short = await helperResultText({ session: '/nonexistent', executionId, event: { agent_id: 'a2', agent_type: 'tactical_contract_reviewer' }, start: { result_path: helperResultRelative({ session: '/nonexistent', executionId, agentId: 'a2', agentType: 'tactical_contract_reviewer' }) }, finalText: '{"result_path":"x","verdict":"pass"}' });
  assert.equal(short.status, 'missing');
});
