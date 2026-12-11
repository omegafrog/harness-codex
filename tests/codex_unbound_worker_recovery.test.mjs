import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findUnboundWorker } from '../.harness/src/providers/codex-recovery.mjs';

test('finds a unique unbound assignment worker across previous owners using its agent path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-unbound-'));
  const oldHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = join(root, 'codex');
  const sessions = join(process.env.CODEX_HOME, 'sessions');
  const oldParent = '11111111-1111-4111-8111-111111111111';
  const currentParent = '22222222-2222-4222-8222-222222222222';
  const id = '33333333-3333-4333-8333-333333333333';
  const entry = { execution_id: 'requirements-test', started_at: '2026-12-11T00:00:00Z' };
  const state = { orchestrator_session_id: currentParent, previous_orchestrator_session_ids: [oldParent] };
  const assignment = join(root, '.io/runtime/executions', entry.execution_id, 'assignment.md');
  const transcript = (thread) => [
    { type: 'session_meta', payload: { id: thread, cwd: root, timestamp: '2026-12-11T01:00:00Z', parent_thread_id: oldParent, source: { subagent: { thread_spawn: { parent_thread_id: oldParent, depth: 1, agent_path: '/root/requirements' } } } } },
    { type: 'response_item', payload: { role: 'user', content: [{ text: assignment }] } },
  ].map(JSON.stringify).join('\n') + '\n';
  try {
    await mkdir(sessions, { recursive: true });
    await writeFile(join(sessions, 'one.jsonl'), transcript(id));
    assert.equal(await findUnboundWorker({ root, state, entry }), '/root/requirements');
    await writeFile(join(sessions, 'two.jsonl'), transcript('44444444-4444-4444-8444-444444444444'));
    assert.equal(await findUnboundWorker({ root, state, entry }), null);
  } finally {
    if (oldHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldHome;
    await rm(root, { recursive: true, force: true });
  }
});
