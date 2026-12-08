import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDir } from './support/temp-dir.mjs';
import { recordExecutionState } from '../.harness/src/workflow/execution-state.mjs';
import { appendStageEvent, readStageEvents, replayStages, stageEventsPath } from '../.harness/src/workflow/stage-events.mjs';

const binding = { model: 'example', reasoning_effort: 'low' };

async function workspace() {
  const root = await tempDir('stage-events-');
  execFileSync('git', ['init', '-q'], { cwd: root });
  const session = join(root, '.io');
  await mkdir(join(session, 'runtime/orchestrator'), { recursive: true });
  return { root, session, statePath: join(session, 'runtime/orchestrator/state.json') };
}

const record = (ws, skill, executionId, status, extra = {}) => recordExecutionState({
  root: ws.root, binding, status, ...extra,
  input: { skill, execution_id: executionId, session_directory: ws.session, context: extra.context },
});
const readState = async (ws) => JSON.parse(await readFile(ws.statePath, 'utf8'));

// The projection of a stored entry that the log must reproduce.
const project = (entry) => ({ status: entry.status, code: entry.code ?? null, execution_id: entry.execution_id, native_agent_id: entry.native_agent_id ?? null, attempts_count: entry.attempts?.length ?? 0, stale_reopened_for: entry.stale?.reopened_for ?? null });

async function assertReplayMatchesState(ws) {
  const state = await readState(ws);
  const { events, damaged } = await readStageEvents(stageEventsPath(ws.session));
  const replay = replayStages(events);
  assert.equal(damaged, false);
  assert.equal(replay.complete, true);
  for (const [id, entry] of Object.entries(state.stages)) assert.deepEqual(replay.stages[id], project(entry), id);
  assert.deepEqual(Object.keys(replay.stages).sort(), Object.keys(state.stages).sort());
  return { state, events, replay };
}

const isStageEvent = (event) => !event.kind.startsWith('state_');

test('start then finish reproduces the stored entry and records the log with mode 0600', async () => {
  const ws = await workspace();
  await record(ws, 'workflow-compose', 'e1', 'running');
  await assertReplayMatchesState(ws);
  await record(ws, 'workflow-compose', 'e1', 'completed', { code: 'OK' });
  const { events } = await assertReplayMatchesState(ws);
  // ADR-016 D4: state events share the log; the stage audit events keep their order and schema.
  assert.deepEqual(events.filter(isStageEvent).map((event) => [event.kind, event.schema_version]), [['stage_started', 1], ['stage_finished', 1]]);
  assert.deepEqual(events.map((event) => event.seq), events.map((_, index) => index + 1));
  assert.match(events[0].at, /^\d{4}-\d\d-\d\dT/);
  assert.equal((await import('node:fs')).statSync(stageEventsPath(ws.session)).mode & 0o777, 0o600);
});

test('failure then a new execution counts an attempt', async () => {
  const ws = await workspace();
  await record(ws, 'workflow-compose', 'e1', 'running');
  await record(ws, 'workflow-compose', 'e1', 'failed', { code: 'EXECUTION_ERROR', reason: 'boom prose must not be logged' });
  await record(ws, 'workflow-compose', 'e2', 'running');
  const { state, replay, events } = await assertReplayMatchesState(ws);
  assert.equal(state.stages['workflow-compose'].attempts.length, 1);
  assert.equal(replay.stages['workflow-compose'].attempts_count, 1);
  assert.ok(!JSON.stringify(events.filter(isStageEvent)).includes('boom prose'));
});

test('a native agent bind is recorded', async () => {
  const ws = await workspace();
  await record(ws, 'workflow-compose', 'e1', 'running', { nativeClaim: true });
  await record(ws, 'workflow-compose', 'e1', 'running', { nativeAgentId: 'agent-1' });
  const { replay, events } = await assertReplayMatchesState(ws);
  assert.equal(replay.stages['workflow-compose'].native_agent_id, 'agent-1');
  assert.deepEqual(events.filter(isStageEvent).map((event) => event.kind), ['stage_started', 'worker_bound']);
});

test('reopen marks stale stages and a rerun releases them', async () => {
  const ws = await workspace();
  const done = (id) => ({ status: 'completed', code: 'OK', execution_id: id, result_ref: 'r.json', model: 'm', skill: id });
  const stages = { discover: done('sa1'), requirements: done('rq1'), 'tactical-design': done('td1') };
  await writeFile(ws.statePath, JSON.stringify({ schema_version: 1, workflow_ref: null, stages, current_stage: 'tactical-design', status: 'waiting' }));
  await record(ws, 'discover', 'sa2', 'running', { nativeClaim: true, context: { user_revision: true, requirements_revision_from: 'sa1', revision_directives: {} } });
  let events = (await readStageEvents(stageEventsPath(ws.session))).events;
  const reopened = events.find((event) => event.kind === 'stage_reopened');
  assert.deepEqual([reopened.owner_stage, reopened.reopened_for, reopened.stage_ids], ['discover', 'sa2', ['requirements', 'tactical-design']]);
  assert.equal(replayStages(events).stages['tactical-design'].stale_reopened_for, 'sa2');
  await record(ws, 'discover', 'sa2', 'completed', { code: 'OK' });
  await record(ws, 'requirements', 'rq2', 'running', { nativeClaim: true, context: { revalidation_mark: 'sa2' } });
  await record(ws, 'requirements', 'rq2', 'completed', { code: 'OK' });
  events = (await readStageEvents(stageEventsPath(ws.session))).events;
  assert.ok(events.some((event) => event.kind === 'stage_released' && event.stage_ids.includes('requirements')));
  const state = await readState(ws);
  const replay = replayStages(events);
  assert.equal(replay.stages['requirements'].stale_reopened_for, null);
  assert.equal(replay.stages['tactical-design'].stale_reopened_for, 'sa2');
  for (const id of ['discover', 'requirements']) assert.deepEqual({ ...replay.stages[id], attempts_count: 0 }, { ...project(state.stages[id]), attempts_count: 0 }, id); // seeded history predates the log
});

test('a truncated final line is skipped and reported, and the next append stays parseable', async () => {
  const ws = await workspace();
  await appendStageEvent(ws.session, { kind: 'stage_started', stage: 'a', execution_id: 'x', status: 'running' });
  await appendFile(stageEventsPath(ws.session), '{"schema_version":1,"seq":2,"kind":"stage_fin');
  let read = await readStageEvents(stageEventsPath(ws.session));
  assert.equal(read.damaged, true);
  assert.equal(read.events.length, 1);
  await appendStageEvent(ws.session, { kind: 'stage_finished', stage: 'a', execution_id: 'x', status: 'completed', code: 'OK' });
  read = await readStageEvents(stageEventsPath(ws.session));
  assert.deepEqual(read.events.map((event) => event.seq), [1, 2]);
  assert.equal((await readStageEvents(join(ws.session, 'missing.jsonl'))).events.length, 0);
});

test('a seq discontinuity or log_gap makes the replay incomplete', () => {
  assert.equal(replayStages([{ seq: 1, kind: 'stage_started', stage: 'a', execution_id: 'x', status: 'running' }, { seq: 3, kind: 'stage_finished', stage: 'a', execution_id: 'x', status: 'completed' }]).complete, false);
  assert.equal(replayStages([{ seq: 1, kind: 'log_gap', missed: 2 }]).complete, false);
});

test('a failing append fails the transition because state is the log replay (ADR-016 D4)', async () => {
  const ws = await workspace();
  await record(ws, 'workflow-compose', 'e1', 'running');
  const path = stageEventsPath(ws.session);
  const saved = await readFile(path, 'utf8');
  await rm(path);
  await mkdir(path); // reading or appending to a directory fails
  await assert.rejects(record(ws, 'workflow-compose', 'e1', 'failed', { code: 'EXECUTION_ERROR' }));
  await rm(path, { recursive: true });
  await writeFile(path, saved, { mode: 0o600 });
  assert.equal((await readState(ws)).stages['workflow-compose'].status, 'running');
  await record(ws, 'workflow-compose', 'e1', 'failed', { code: 'EXECUTION_ERROR' });
  await assertReplayMatchesState(ws);
});

test('a workspace without a log keeps working and nothing requires the file', async () => {
  const ws = await workspace();
  assert.deepEqual(await readStageEvents(stageEventsPath(ws.session)), { events: [], damaged: false });
  assert.deepEqual(replayStages([]), { stages: {}, complete: true });
});
