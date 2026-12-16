// next --transfer-owner moves a workflow waiting on the user to the calling provider.
import './support/trusted-codex-home.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { consumerWorkflow } from './support/consumer-workflow.mjs';

const REQUEST = '게시글 삭제 기능을 추가해줘';
const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CLAUDE|CODEX_THREAD_ID|CODEX_SESSION_ID|HARNESS_PROVIDER_ID|HARNESS_STAGE_EXECUTION_ID)/.test(key)));
const run = (workspace, args, env = {}) => {
  const out = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness.mjs'), ...args], { cwd: workspace, encoding: 'utf8', env: { ...clean, ...env } });
  assert.equal(out.status, 0, out.stderr || out.stdout);
  return JSON.parse(out.stdout);
};
const stateFile = (workspace) => join(workspace, '.io/runtime/orchestrator/state.json');
const read = async (workspace) => { const raw = JSON.parse(await readFile(stateFile(workspace), 'utf8')); return raw.state || raw; };
const edit = async (workspace, change) => {
  const raw = JSON.parse(await readFile(stateFile(workspace), 'utf8'));
  const target = raw.state || raw;
  change(target);
  await writeFile(stateFile(workspace), JSON.stringify(raw, null, 2));
};
// A workflow recorded as owned by claude-code whose current stage is not running.
async function waiting(t, status = 'pending') {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  await edit(workspace, (s) => { s.orchestrator_provider = 'claude-code'; s.stages[s.current_stage].status = status; });
  return workspace;
}

test('a waiting claude-code workflow moves to the calling codex session and keeps its records', async (t) => {
  const workspace = await waiting(t);
  const before = await read(workspace);
  const fresh = randomUUID();
  const moved = run(workspace, ['next', '--transfer-owner'], { CODEX_THREAD_ID: fresh });
  assert.notEqual(moved.code, 'TAKEOVER_REQUIRED', JSON.stringify(moved));
  assert.notEqual(moved.code, 'TRANSFER_REFUSED', JSON.stringify(moved));
  const after = await read(workspace);
  assert.equal(after.orchestrator_provider, 'codex');
  assert.equal(after.orchestrator_session_id, fresh);
  assert.ok(after.previous_orchestrator_session_ids.includes(before.orchestrator_session_id));
  assert.equal(after.orchestrator_transfers.at(-1).from_provider, 'claude-code');
  assert.equal(after.orchestrator_transfers.at(-1).to_session_id, fresh);
  assert.deepEqual(Object.keys(after.stages), Object.keys(before.stages));
  const events = (await readFile(join(workspace, '.io/runtime/orchestrator/events.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(events.some((event) => event.kind === 'orchestrator_provider_transferred'));
  const record = JSON.parse(await readFile(join(workspace, '.io/worktree.json'), 'utf8'));
  assert.equal(record.agent_sessions.orchestrator.session_id, fresh);
  assert.equal(record.agent_sessions.orchestrator.provider, 'codex');
  const again = run(workspace, ['next'], { CODEX_THREAD_ID: fresh });
  assert.notEqual(again.code, 'TAKEOVER_REQUIRED', JSON.stringify(again));
});

test('transfer is refused while a stage worker runs', async (t) => {
  const workspace = await waiting(t, 'running');
  const refused = run(workspace, ['next', '--transfer-owner'], { CODEX_THREAD_ID: randomUUID() });
  assert.equal(refused.code, 'TRANSFER_REFUSED');
  assert.equal((await read(workspace)).orchestrator_provider, 'claude-code');
});

test('transfer to the current owner is not needed', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const refused = run(workspace, ['next', '--transfer-owner'], { CODEX_THREAD_ID: randomUUID() });
  assert.equal(refused.code, 'TRANSFER_NOT_NEEDED', JSON.stringify(refused));
});

test('transfer is refused for a completed workflow', async (t) => {
  const workspace = await waiting(t);
  await edit(workspace, (s) => { s.status = 'completed'; });
  const refused = run(workspace, ['next', '--transfer-owner'], { CODEX_THREAD_ID: randomUUID() });
  assert.equal(refused.code, 'TRANSFER_REFUSED', JSON.stringify(refused));
});

test('a stage worker cannot transfer ownership', async (t) => {
  const workspace = await waiting(t);
  const refused = run(workspace, ['next', '--transfer-owner'], { CODEX_THREAD_ID: randomUUID(), HARNESS_STAGE_EXECUTION_ID: 'x-1' });
  assert.notEqual(refused.kind, 'spawn', JSON.stringify(refused));
  assert.equal((await read(workspace)).orchestrator_provider, 'claude-code');
});
