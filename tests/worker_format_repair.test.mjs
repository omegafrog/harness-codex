import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finishStageWorker, readRecords, writeRecord, MAX_WORKER_REPAIRS } from '../.harness/src/workflow/claude-stage-dispatch.mjs';
import { DEAD_WORKER_FEEDBACK, workerFailureFeedback } from '../.harness/src/workflow/stage-worker-policy.mjs';

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'format-repair-'));
  mkdirSync(join(root, '.io'));
  mkdirSync(join(root, '.harness/scripts'), { recursive: true });
  const refusal = { status: 'format_error', code: 'FORMAT_ERROR', errors_text: '$.summary: unexpected field', schema_path: '/s.json' };
  writeFileSync(join(root, '.harness/scripts/harness-native-stage.mjs'), `process.stderr.write(${JSON.stringify(JSON.stringify(refusal))}); process.exit(1);\n`);
  return root;
}
const bind = (root, repairs) => writeRecord(root, { schema_version: 1, tool_use_id: 't1', session_id: 's1', stage_id: 'tactical-code', execution_id: 'e1', agent_id: 'a1', agent_profile: 'p', status: 'bound', repairs });
const stop = (root) => finishStageWorker({ hook_event_name: 'SubagentStop', session_id: 's1', agent_id: 'a1', cwd: root, last_assistant_message: JSON.stringify({ summary: 'done', commit_request: {} }) });

test('a flat JSON submission refused as FORMAT_ERROR blocks the same worker with the errors', async () => {
  const root = workspace();
  await bind(root, 0);
  const result = await stop(root);
  assert.match(result.block, /\$\.summary: unexpected field/);
  assert.match(result.block, /whole corrected JSON object/);
  const [record] = readRecords(root);
  assert.equal(record.status, 'bound');
  assert.equal(record.repairs, 1);
});

test('format repairs are bounded and then recorded as repair_exhausted', async () => {
  const root = workspace();
  await bind(root, MAX_WORKER_REPAIRS);
  const result = await stop(root);
  assert.equal(result.recorded.status, 'repair_exhausted');
  assert.match(result.recorded.error, /unexpected field/);
  assert.equal(readRecords(root)[0].status, 'repair_exhausted');
});

test('relaunch feedback names the refusal or the API error and keeps the original task', () => {
  const rejected = workerFailureFeedback({ failure: { rejected_result: { errors: '$.summary: unexpected field' } }, original: 'Fix the E2E failure' });
  assert.match(rejected, /refused/);
  assert.match(rejected, /unexpected field/);
  assert.match(rejected, /Fix the E2E failure/);
  assert.ok(!rejected.includes(DEAD_WORKER_FEEDBACK));
  const dead = workerFailureFeedback({ failure: {}, original: 'Fix the E2E failure' });
  assert.ok(dead.startsWith(DEAD_WORKER_FEEDBACK));
  assert.match(dead, /Fix the E2E failure/);
  assert.equal(workerFailureFeedback({ failure: {} }), DEAD_WORKER_FEEDBACK);
});
