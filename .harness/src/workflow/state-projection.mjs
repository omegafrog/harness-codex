import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { dirname, join } from 'node:path';
import { appendStageEvent, readStageEvents } from './stage-events.mjs';
import { legacyMergedStages } from './worktree-stages.mjs';

// ADR-016 D4: workflow state is a projection of the event log. Every state change appends a `state_changed` event
// (structural set/unset operations) to runtime/orchestrator/events.jsonl, and state.json (or the `state` of
// workflow.json) is written only as projectState(events). A state written before the log existed is migrated once
// through a `state_imported` event. The stage events (stage_started, stage_finished, ...) stay as the audit trail
// replayStages reads; projectState ignores them.
export const STATE_IMPORTED = 'state_imported';
export const STATE_CHANGED = 'state_changed';

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

// Operations that turn `before` into `after`. Plain objects are compared key by key; everything else is replaced.
export function diffState(before, after, path = []) {
  if (isDeepStrictEqual(before, after)) return [];
  if (!isRecord(before) || !isRecord(after)) return [{ op: 'set', path, value: clone(after) }];
  const ops = [];
  for (const key of Object.keys(before)) if (!(key in after)) ops.push({ op: 'unset', path: [...path, key] });
  for (const key of Object.keys(after)) {
    if (!(key in before)) ops.push({ op: 'set', path: [...path, key], value: clone(after[key]) });
    else ops.push(...diffState(before[key], after[key], [...path, key]));
  }
  return ops;
}

export function applyStateOps(state, ops) {
  let root = state;
  for (const { op, path, value } of ops) {
    if (!path.length) { root = op === 'set' ? clone(value) : null; continue; }
    let node = root;
    for (const key of path.slice(0, -1)) node = node[key];
    const key = path[path.length - 1];
    if (op === 'set') node[key] = clone(value);
    else delete node[key];
  }
  return root;
}

// The one projection: replays state events in order. `state` is null when the log holds no state events.
export function projectState(events) {
  let state = null;
  for (const event of events) {
    if (event.kind === STATE_IMPORTED) state = clone(event.state);
    else if (event.kind === STATE_CHANGED && state !== null) state = applyStateOps(state, event.ops || []);
  }
  return state;
}

const readJsonIfPresent = async (path) => {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
};

// The only state.json/workflow.json writer. `file` is the state file; `document` is what the caller wants it to hold:
// a state, or a workflow wrapper `{ ...workflow, state }`. The state part is recorded as events, then the file is written
// from the projection, so the file always equals the log replay.
export async function writeProjectedState(file, document, { reason = null } = {}) {
  const wrapped = isRecord(document) && isRecord(document.state);
  const target = wrapped ? document.state : document;
  const eventsPath = join(dirname(file), 'events.jsonl');
  const session = dirname(dirname(dirname(eventsPath)));
  const { events } = await readStageEvents(eventsPath);
  let projected = projectState(events);
  if (projected === null) {
    // Migration: a state written before the log existed (or by an older runner) becomes the log's starting point.
    const existing = await readJsonIfPresent(file);
    const prior = isRecord(existing?.state) ? existing.state : existing;
    projected = isRecord(prior) ? prior : {};
    if (isRecord(projected.stages)) projected.stages = legacyMergedStages(projected.stages);
    await appendStageEvent(session, { kind: STATE_IMPORTED, state: projected });
  }
  const ops = diffState(projected, clone(target));
  if (ops.length) await appendStageEvent(session, { kind: STATE_CHANGED, reason, ops });
  const state = projectState((await readStageEvents(eventsPath)).events);
  if (!isDeepStrictEqual(state, clone(target))) throw new Error('State projection does not reproduce the recorded state');
  const temporary = join(dirname(file), `.state-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(wrapped ? { ...document, state } : state, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temporary, file);
  } finally { await unlink(temporary).catch((error) => { if (error.code !== 'ENOENT') throw error; }); }
  return state;
}

// Rolls a state file back to text captured before a failed transition, through the log like any other change.
export async function restoreProjectedState(file, originalText, options) {
  return writeProjectedState(file, JSON.parse(originalText), options);
}
