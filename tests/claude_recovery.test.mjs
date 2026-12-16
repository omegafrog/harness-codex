import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { writeRecord } from '../.harness/src/workflow/claude-stage-dispatch.mjs';
import { failedWorker } from '../.harness/src/providers/claude-recovery.mjs';

const entry = { execution_id: 'exec-1', native_agent_id: 'agent-1', status: 'running' };
const base = { schema_version: 1, tool_use_id: 't1', session_id: 's1', stage_id: 'st', agent_profile: 'p', repairs: 0 };
const root = () => { const r = mkdtempSync(join(tmpdir(), 'claude-recovery-')); mkdirSync(join(r, '.io')); return r; };

test('a failed record for the running stage worker is a failure', async () => {
  const r = root();
  await writeRecord(r, { ...base, execution_id: 'exec-1', agent_id: 'agent-1', status: 'failed' });
  const failure = failedWorker({ root: r, entry });
  assert.match(failure.reason, /could not accept/);
  await failure.recordFailure();
});

test('failed records of another agent or execution are ignored', async () => {
  const r = root();
  await writeRecord(r, { ...base, tool_use_id: 'a', execution_id: 'exec-1', agent_id: 'other', status: 'failed' });
  await writeRecord(r, { ...base, tool_use_id: 'b', execution_id: 'exec-2', agent_id: 'agent-1', status: 'failed' });
  assert.equal(failedWorker({ root: r, entry }), null);
});

test('a freshly bound record with no transcript stays unfailed', async () => {
  const r = root();
  await writeRecord(r, { ...base, execution_id: 'exec-1', agent_id: 'agent-1', status: 'bound' });
  assert.equal(failedWorker({ root: r, entry }), null);
  await writeRecord(r, { ...base, execution_id: 'exec-1', agent_id: 'agent-1', status: 'bound', agent_returned_at: 'now' });
  assert.match(failedWorker({ root: r, entry }).reason, /ended without recording/);
});
