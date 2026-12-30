import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CODEX_STAGE_DISPATCH_DIRECTORY,
  STAGE_DISPATCH_DIRECTORY,
  bindStageWorker,
  readRecords,
  reserveCodexStageWorker,
} from '../.harness/src/workflow/claude-stage-dispatch.mjs';

// A Codex launch leaves one reservation in the Codex directory; the Claude directory is never touched.
test('a Codex launch reserves its worker in the Codex dispatch directory only', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'codex-dispatch-'));
  await mkdir(join(root, ".io"), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  await reserveCodexStageWorker(root, { execution_id: 'exec-1', stage_id: 'tactical-code', agent_profile: 'workflow_stage', binding: { provider: 'codex' } });
  const codex = readRecords(root, CODEX_STAGE_DISPATCH_DIRECTORY);
  assert.equal(codex.length, 1);
  assert.equal(codex[0].status, 'dispatched');
  assert.equal(codex[0].execution_id, 'exec-1');
  assert.equal(codex[0].agent_profile, 'workflow_stage');
  assert.equal(codex[0].session_id, null);
  assert.deepEqual(readRecords(root, STAGE_DISPATCH_DIRECTORY), []);
});

// A SubagentStart for a Codex worker that cannot be bound is recorded in the Codex directory, not the Claude one.
test('a failed Codex bind is recorded as bind_failed in the Codex directory', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'codex-bind-'));
  await mkdir(join(root, ".io"), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  await reserveCodexStageWorker(root, { execution_id: 'exec-2', stage_id: 'tactical-code', agent_profile: 'workflow_stage', binding: { provider: 'codex' } });
  await assert.rejects(bindStageWorker({ hook_event_name: 'SubagentStart', session_id: 'parent-session', agent_id: 'worker-1', agent_type: 'workflow_stage', cwd: root }, CODEX_STAGE_DISPATCH_DIRECTORY));
  const [record] = readRecords(root, CODEX_STAGE_DISPATCH_DIRECTORY);
  assert.equal(record.status, 'bind_failed');
  assert.deepEqual(await readdir(join(root, '.io', STAGE_DISPATCH_DIRECTORY)).catch(() => []), []);
});

// The Codex reservation matches only its agent profile, so a worker of another profile is not bound to it.
test('a Codex start with another agent profile is not bound', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'codex-profile-'));
  await mkdir(join(root, ".io"), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  await reserveCodexStageWorker(root, { execution_id: 'exec-3', stage_id: 'tactical-code', agent_profile: 'workflow_stage', binding: { provider: 'codex' } });
  assert.equal(await bindStageWorker({ hook_event_name: 'SubagentStart', session_id: 'parent-session', agent_id: 'other', agent_type: 'other_profile', cwd: root }, CODEX_STAGE_DISPATCH_DIRECTORY), null);
  assert.equal(readRecords(root, CODEX_STAGE_DISPATCH_DIRECTORY)[0].status, 'dispatched');
});

// The SubagentStart hook binds the single pending reservation itself; a second same-profile reservation is ambiguous.
test('a Codex reservation reports ambiguity only when a same-profile worker is already pending', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'codex-ambiguous-'));
  await mkdir(join(root, '.io'), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = await reserveCodexStageWorker(root, { execution_id: 'exec-a', stage_id: 'tactical-code', agent_profile: 'workflow_stage', binding: { provider: 'codex' } });
  const second = await reserveCodexStageWorker(root, { execution_id: 'exec-b', stage_id: 'tactical-code', agent_profile: 'workflow_stage', binding: { provider: 'codex' } });
  assert.notEqual(first?.ambiguous, true);
  assert.equal(second?.ambiguous, true);
});

test('the SubagentStart hook targets the single pending Codex reservation without an explicit bind', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'codex-autobind-'));
  await mkdir(join(root, '.io'), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  await reserveCodexStageWorker(root, { execution_id: 'exec-c', stage_id: 'tactical-code', agent_profile: 'workflow_stage', binding: { provider: 'codex' } });
  // Without a real execution the bind itself fails, but the single reservation is chosen with no ambiguity error.
  await assert.rejects(bindStageWorker({ hook_event_name: 'SubagentStart', session_id: 'parent', agent_id: 'worker-9', agent_type: 'workflow_stage', cwd: root }, CODEX_STAGE_DISPATCH_DIRECTORY), (error) => /exec-c/.test(error.message) && !/more than one|ambiguous/i.test(error.message));
});

test('reservations of ended, replaced or bound executions do not hold back the next worker', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'codex-leftover-'));
  await mkdir(join(root, '.io/runtime/orchestrator'), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const reserve = (execution_id, stage_id) => reserveCodexStageWorker(root, { execution_id, stage_id, agent_profile: 'workflow_stage', binding: { provider: 'codex' } });
  const state = (stages) => writeFile(join(root, '.io/runtime/orchestrator/state.json'), JSON.stringify({ stages }));
  const running = { execution_id: 'exec-new', status: 'running' };
  await reserve('exec-old', 'discover');
  await reserve('exec-done', 'interface');
  await reserve('exec-bound', 'requirements');
  await state({ discover: running, interface: { execution_id: 'exec-done', status: 'completed' }, requirements: { execution_id: 'exec-bound', status: 'running', native_agent_id: 'worker-0' } });
  assert.equal((await reserve('exec-new', 'discover')).ambiguous, false);
  await assert.rejects(bindStageWorker({ hook_event_name: 'SubagentStart', session_id: 'parent', agent_id: 'worker-1', agent_type: 'workflow_stage', cwd: root }, CODEX_STAGE_DISPATCH_DIRECTORY), /Could not bind exec-new/);
  // Two executions that really wait are still told apart by an explicit bind.
  await state({ discover: { execution_id: 'exec-two', status: 'running' }, interface: { execution_id: 'exec-done', status: 'running' } });
  assert.equal((await reserve('exec-two', 'discover')).ambiguous, true);
});
