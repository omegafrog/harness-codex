import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { consumerWorkflow } from './support/consumer-workflow.mjs';
import { childRollout, parentRollout, rolloutPath, writeRollout } from './support/codex-subagent-rollout.mjs';

test('a worker the start hook bound first still gets its assignment, and another worker does not', async (t) => {
  const { workspace } = await consumerWorkflow(t, '게시글 삭제 기능을 추가해줘');
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const state = () => JSON.parse(readFileSync(statePath, 'utf8'));
  const parentId = state().orchestrator_session_id;
  const next = (...args) => {
    const run = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness.mjs'), 'next', ...args], { cwd: workspace, encoding: 'utf8', env: { ...process.env, CODEX_THREAD_ID: parentId } });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    return JSON.parse(run.stdout);
  };
  const launched = next();
  const childId = '019e0000-0000-7000-8000-00000000c0f1';
  const agentPath = '/root/prose_worker';
  const sessions = join(process.env.CODEX_HOME, 'sessions');
  await writeRollout(rolloutPath(sessions, parentId), parentRollout({ parentId, childId, cwd: workspace, agentPath }));
  const child = childRollout({ parentId, childId, cwd: workspace, agentPath });
  await writeRollout(rolloutPath(sessions, childId), child.stoppedRows);
  const bound = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-native-stage.mjs'), 'bind', '--execution-id', launched.execution_id, '--agent-id', childId], { cwd: workspace, encoding: 'utf8', env: { ...process.env, CODEX_THREAD_ID: parentId } });
  assert.equal(bound.status, 0, bound.stderr);
  const step = next('--bind-worker', agentPath);
  assert.equal(step.kind, 'worker_return', JSON.stringify(step));
  assert.deepEqual([step.agent_id, Boolean(step.assignment_path)], [agentPath, true]);
  assert.match(step.receive_command, new RegExp(childId));
  assert.equal(next('--bind-worker', '/root/other_worker').code, 'WORKER_BIND_REFUSED');
});
