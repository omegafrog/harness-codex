import { appendFile, readFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

// Provider-neutral, append-only record of the stage transitions the runner itself performed (ADR-015 step 2a).
// Events carry runner-known facts only: ids, statuses, codes, references. Never transcript text or gap prose.
// Writing is best-effort: a failed append never fails the state transition. The miss is counted and reported as a
// `log_gap` event on the next successful append, so replayStages can say the log is incomplete.
export const STAGE_EVENTS_FILE = 'runtime/orchestrator/events.jsonl';
export const STAGE_EVENT_SCHEMA_VERSION = 1;

const missedByPath = new Map();

export const stageEventsPath = (sessionDirectory) => join(sessionDirectory, STAGE_EVENTS_FILE);

function parseLines(text) {
  const events = [];
  let damaged = false;
  const lines = text.split('\n');
  const endsClean = text === '' || text.endsWith('\n');
  lines.forEach((line, index) => {
    if (line === '') return;
    try {
      const event = JSON.parse(line);
      if (!event || typeof event !== 'object' || Array.isArray(event) || !Number.isSafeInteger(event.seq)) throw new Error('not an event');
      events.push(event);
    } catch { damaged = true; }
    if (index === lines.length - 1 && !endsClean) damaged = true;
  });
  return { events, damaged, endsClean };
}

export async function readStageEvents(path) {
  let text;
  try { text = await readFile(path, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return { events: [], damaged: false }; throw error; }
  const { events, damaged } = parseLines(text);
  return { events, damaged };
}

async function appendEvents(path, drafts) {
  await mkdir(dirname(path), { recursive: true });
  let text = '';
  try { text = await readFile(path, 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const { events, endsClean } = parseLines(text);
  let seq = events.reduce((max, event) => Math.max(max, event.seq), 0);
  const missed = missedByPath.get(path) || 0;
  const at = new Date().toISOString();
  const all = missed > 0 ? [{ kind: 'log_gap', missed }, ...drafts] : drafts;
  const lines = all.map((draft) => JSON.stringify({ schema_version: STAGE_EVENT_SCHEMA_VERSION, seq: ++seq, at, ...draft }) + '\n').join('');
  // A truncated last line has no newline; start on a fresh line so the new event stays parseable.
  await appendFile(path, (endsClean ? '' : '\n') + lines, { mode: 0o600 });
  missedByPath.delete(path);
}

export async function appendStageEvent(sessionDirectory, event) {
  await appendEvents(stageEventsPath(sessionDirectory), [event]);
}

// Used by the state transition: never throws, counts what it could not write.
export async function appendStageEventsBestEffort(sessionDirectory, drafts) {
  if (!drafts.length) return;
  const path = stageEventsPath(sessionDirectory);
  try { await appendEvents(path, drafts); }
  catch { missedByPath.set(path, (missedByPath.get(path) || 0) + drafts.length); }
}

// Reconstructs each stage's projection from events only. `complete` is false when the log shows it missed events.
export function replayStages(events) {
  const stages = {};
  let complete = true;
  let last = null;
  const at = (id) => (stages[id] ||= { status: null, code: null, execution_id: null, native_agent_id: null, attempts_count: 0, stale_reopened_for: null });
  for (const event of events) {
    if (last !== null && event.seq !== last + 1) complete = false;
    last = event.seq;
    switch (event.kind) {
      case 'log_gap': complete = false; break;
      case 'stage_started': case 'worker_bound': {
        const stage = at(event.stage);
        if (stage.execution_id !== null && stage.execution_id !== event.execution_id) stage.attempts_count += 1;
        stage.status = event.status; stage.code = event.code ?? null; stage.execution_id = event.execution_id; stage.native_agent_id = event.native_agent_id ?? null;
        break;
      }
      case 'stage_finished': {
        const stage = at(event.stage);
        stage.status = event.status; stage.code = event.code ?? null; stage.execution_id = event.execution_id;
        break;
      }
      case 'stage_reopened': for (const id of event.stage_ids || []) at(id).stale_reopened_for = event.reopened_for ?? null; break;
      case 'stage_released': for (const id of event.stage_ids || []) at(id).stale_reopened_for = null; break;
      default: break;
    }
  }
  return { stages, complete };
}

const staleMarks = (stages) => Object.fromEntries(Object.entries(stages || {}).filter(([, entry]) => entry?.stale).map(([id, entry]) => [id, entry.stale]));

export const staleSnapshot = staleMarks;

// Builds the events one recordExecutionState transition produced. `before` is staleSnapshot taken before the transition.
export function transitionEvents({ stage, entry, state, before, nativeAgentBound, blockedExecutionId = null }) {
  const events = [];
  const common = { stage, execution_id: entry.execution_id, status: entry.status, code: entry.code ?? null };
  if (entry.status === 'running') events.push({ kind: nativeAgentBound ? 'worker_bound' : 'stage_started', ...common, native_agent_id: entry.native_agent_id ?? null, native_managed: entry.native_managed === true });
  else events.push({ kind: 'stage_finished', ...common, result_ref: entry.result_ref ?? null });
  const after = staleMarks(state.stages);
  const marked = new Map();
  for (const [id, mark] of Object.entries(after)) {
    if (before[id]?.reopened_for === mark.reopened_for) continue;
    const group = marked.get(mark.reopened_for) || { owner_stage: mark.owner_stage, reason: mark.reason ?? null, ids: [] };
    group.ids.push(id);
    marked.set(mark.reopened_for, group);
  }
  for (const [reopenedFor, group] of marked) events.push({ kind: 'stage_reopened', owner_stage: group.owner_stage, blocked_execution_id: blockedExecutionId, reopened_for: reopenedFor, reason: group.reason, stage_ids: group.ids });
  const released = Object.keys(before).filter((id) => !after[id]);
  if (released.length) events.push({ kind: 'stage_released', stage_ids: released });
  return events;
}
