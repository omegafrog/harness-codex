import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDir } from './support/temp-dir.mjs';
import { readStageEvents, stageEventsPath } from '../.harness/src/workflow/stage-events.mjs';
import { applyStateOps, diffState, projectState, restoreProjectedState, writeProjectedState } from '../.harness/src/workflow/state-projection.mjs';

// A state carrying the merged-stage fields the writers produce today.
const recorded = () => ({
  schema_version: 1, status: 'waiting', current_stage: 'to-ticket', workflow_ref: null,
  orchestrator_session_id: 's2', orchestrator_provider: 'codex', previous_orchestrator_session_ids: ['s1'],
  rerun_order: ['interface', 'to-ticket'], reopen_counts: { 'interface>requirements': 1 },
  requirements_approval: { status: 'approved', execution_id: 'e-req', digest: 'abc' },
  stages: {
    requirements: { status: 'completed', code: 'OK', execution_id: 'e-req', attempts: [{ execution_id: 'e0' }] },
    interface: { status: 'completed', code: 'OK', execution_id: 'e-if', stale: { reopened_for: 'r1', owner_stage: 'requirements', reason: null } },
    'to-ticket': { status: 'waiting', code: null, execution_id: 'e-tt', publication: { status: 'completed', items: [{ id: 'T1', issue: 7 }] } },
  },
  updated_at: '2026-12-08T00:00:00.000Z',
});

async function session() {
  const root = await tempDir('state-projection-');
  const io = join(root, '.io');
  await mkdir(join(io, 'runtime/orchestrator'), { recursive: true });
  return { io, file: join(io, 'runtime/orchestrator/state.json') };
}

test('diff and apply reproduce every field, including removals and merged-stage fields', () => {
  const before = recorded();
  const after = recorded();
  delete after.reopen_counts;
  delete after.stages.interface.stale;
  after.stages['to-ticket'].publication.items.push({ id: 'T2', issue: 8 });
  after.rerun_order = [];
  after.current_stage = 'interface';
  after.extra = null;
  assert.deepEqual(applyStateOps(structuredClone(before), diffState(before, after)), after);
  assert.deepEqual(diffState(after, structuredClone(after)), []);
});

test('projectState folds the import and the changes and ignores stage audit events', () => {
  const state = recorded();
  const next = { ...recorded(), status: 'running' };
  const events = [
    { seq: 1, kind: 'state_imported', state },
    { seq: 2, kind: 'stage_started', stage: 'interface', execution_id: 'x', status: 'running' },
    { seq: 3, kind: 'state_changed', ops: diffState(state, next) },
  ];
  assert.deepEqual(projectState(events), next);
  assert.equal(projectState([{ seq: 1, kind: 'stage_started' }]), null);
});

test('a legacy state.json without events is imported once, then every write equals the log replay', async () => {
  const ws = await session();
  const legacy = recorded();
  await writeFile(ws.file, JSON.stringify(legacy));
  const next = { ...recorded(), status: 'running', current_stage: 'interface' };
  await writeProjectedState(ws.file, next);
  const { events } = await readStageEvents(stageEventsPath(ws.io));
  assert.deepEqual(events.map((event) => event.kind), ['state_imported', 'state_changed']);
  assert.deepEqual(JSON.parse(await readFile(ws.file, 'utf8')), next);
  assert.deepEqual(projectState(events), next);
  const original = JSON.stringify(legacy);
  await restoreProjectedState(ws.file, original);
  assert.deepEqual(JSON.parse(await readFile(ws.file, 'utf8')), legacy);
  assert.deepEqual(projectState((await readStageEvents(stageEventsPath(ws.io))).events), legacy);
});

test('a workflow wrapper keeps its other fields and holds the projected state', async () => {
  const ws = await session();
  const file = join(ws.io, 'runtime/orchestrator/workflow.json');
  const workflow = { schema_version: 1, stages: [{ id: 'interface' }], state: recorded() };
  await writeProjectedState(file, workflow);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), workflow);
  assert.deepEqual(projectState((await readStageEvents(stageEventsPath(ws.io))).events), workflow.state);
});
