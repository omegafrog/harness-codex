import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { consumerWorkflow } from './support/consumer-workflow.mjs';

// A `start` that claimed the stage but whose process died before the launch was stored must not leave `next` without a worker.
async function started(t) {
  const flow = await consumerWorkflow(t, '게시글 삭제 기능을 추가해줘', { provider: 'claude-code' });
  const { workspace, tree } = flow;
  const run = (script, args) => spawnSync(process.execPath, [join(workspace, '.harness/scripts', script), ...args], { cwd: workspace, encoding: 'utf8' });
  const prepared = JSON.parse(run('harness-prepare-input.mjs', ['--verbose', '--stage-id', 'discover']).stdout.trim().split('\n').pop());
  const id = prepared.input.execution_id;
  const base = ['--root', workspace, '--worktree-ref', tree.worktree_ref, '--execution-id', id];
  const start = run('harness-native-stage.mjs', ['start', ...base]);
  assert.equal(start.status, 0, start.stderr);
  const record = () => run('harness-native-stage.mjs', ['spawn-record', ...base]);
  return { flow, workspace, id, base, run, record, startedPath: join(workspace, '.io/runtime/executions', id, 'started.json'), start: JSON.parse(start.stdout.trim().split('\n').pop()) };
}

test('start stores its launch record and spawn-record returns it without changing state', async (t) => {
  const s = await started(t);
  const stored = JSON.parse(await readFile(s.startedPath, 'utf8'));
  assert.equal(stored.execution_id, s.id);
  assert.ok(stored.binding && stored.guide && stored.schema_path && stored.output_path && stored.agent_profile);
  const stateBefore = await readFile(join(s.workspace, '.io/runtime/orchestrator/state.json'), 'utf8');
  const out = s.record();
  assert.equal(out.status, 0, out.stderr);
  const launched = JSON.parse(out.stdout.trim().split('\n').pop());
  assert.equal(launched.status, 'launched');
  assert.equal(launched.execution_id, s.id);
  assert.equal(launched.stage_id, 'discover');
  assert.equal(launched.agent_profile, stored.agent_profile);
  assert.equal(typeof launched.next.spawn, 'string');
  assert.equal(await readFile(join(s.workspace, '.io/runtime/orchestrator/state.json'), 'utf8'), stateBefore);
});

test('spawn-record recomputes the record when an older Harness did not store it', async (t) => {
  const s = await started(t);
  const stored = JSON.parse(await readFile(s.startedPath, 'utf8'));
  await rm(s.startedPath);
  const out = s.record();
  assert.equal(out.status, 0, out.stderr);
  const launched = JSON.parse(out.stdout.trim().split('\n').pop());
  for (const field of ['execution_id', 'agent_profile', 'guide', 'schema_path', 'output_path', 'input_path']) assert.equal(launched[field], stored[field], field);
  assert.deepEqual(launched.binding, stored.binding);
  assert.equal(existsSync(s.startedPath), false, 'recomputing writes nothing');
});

test('spawn-record is refused once a worker is bound', async (t) => {
  const s = await started(t);
  const bind = s.run('harness-native-stage.mjs', ['bind', ...s.base, '--agent-id', 'agent-1']);
  assert.equal(bind.status, 0, bind.stderr);
  const out = s.record();
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /already bound/);
});
