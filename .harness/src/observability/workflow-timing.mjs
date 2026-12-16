import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { sessionOutputPath } from '../workflow/session-output.mjs';
import { STAGE_EVENTS_FILE, readStageEvents } from '../workflow/stage-events.mjs';

export const WORKFLOW_TIMING_FILE = 'runtime/orchestrator/timing.jsonl';
export const WORKFLOW_TIMING_PREFERENCE = 'runtime/orchestrator/timing-preference.json';
const TAG = /^[A-Za-z0-9_-]{1,160}$/;
const PHASES = new Set(['next_to_spawn', 'local_runner', 'local_gate', 'ticket_readiness', 'user_wait']);
const WAIT_CODES = new Set(['USER_DECISION_REQUIRED', 'REVIEW_REQUIRED', 'USER_APPROVAL_REQUIRED']);
const label = (s) => typeof s === 'string' && TAG.test(s) ? s : null;
const timestamp = (s) => typeof s === 'string' ? Date.parse(s) : NaN;
const noop = () => {};

function timingWorktree(root) {
  const path = sessionOutputPath(root, 'worktree.json', { create: false });
  const record = JSON.parse(readFileSync(path, 'utf8'));
  if (record?.schema_version !== 1 || record.state !== 'active' || !/^[0-9a-f-]{36}$/i.test(record.worktree_id || '') ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(record.plan_set_id || '') || realpathSync(record.workspace) !== realpathSync(root)) throw new Error('An active workflow worktree is required for persistent timing');
  return { worktree_id: record.worktree_id, plan_set_id: record.plan_set_id };
}

// A worktree's explicit selection wins over shell defaults; a new run in another worktree has no inherited setting.
export function workflowTimingPreference(root, env = process.env) {
  try {
    const saved = JSON.parse(readFileSync(sessionOutputPath(root, WORKFLOW_TIMING_PREFERENCE, { create: false }), 'utf8'));
    const scope = timingWorktree(root);
    if (saved?.schema_version === 1 && typeof saved.enabled === 'boolean' && saved.worktree_id === scope.worktree_id && saved.plan_set_id === scope.plan_set_id) {
      return { enabled: saved.enabled, source: 'workflow' };
    }
  } catch { /* Absent/invalid/other worktree preference cannot enable measurement. */ }
  return env.HARNESS_E2E_TELEMETRY === '1' || env.HARNESS_E2E_TELEMETRY === '0'
    ? { enabled: env.HARNESS_E2E_TELEMETRY === '1', source: 'environment' }
    : { enabled: false, source: 'default' };
}

export function setWorkflowTimingPreference(root, mode) {
  if (!['on', 'off'].includes(mode)) throw new Error('Expected timing on or off');
  const scope = timingWorktree(root);
  const file = sessionOutputPath(root, WORKFLOW_TIMING_PREFERENCE);
  const temp = sessionOutputPath(root, WORKFLOW_TIMING_PREFERENCE + '.' + randomUUID() + '.tmp');
  try {
    writeFileSync(temp, JSON.stringify({ schema_version: 1, ...scope, enabled: mode === 'on' }) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(temp, file);
  } finally {
    try { unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return workflowTimingPreference(root);
}

// Only next owns these flags; skip over verbatim values, which may be identical to an option token.
export function parseWorkflowTimingOptions(args) {
  const rest = [];
  let mode = null, timingOnly = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (['--request', '--plan-set-id', '--bind-worker', '--cancel-execution'].includes(arg)) {
      rest.push(arg);
      if (i + 1 < args.length) rest.push(args[++i]);
    } else if (arg === '--timing') {
      if (mode !== null || !['on', 'off'].includes(args[i + 1])) throw new Error('Pass --timing on or --timing off once');
      mode = args[++i];
    } else if (arg === '--timing-only') {
      if (timingOnly) throw new Error('Pass --timing-only only once');
      timingOnly = true;
    } else rest.push(arg);
  }
  if (timingOnly && (mode === null || rest.length)) throw new Error('--timing-only requires --timing on|off and no workflow action');
  if (mode !== null && rest.length) {
    const flags = rest.filter((_, i) => i % 2 === 0);
    if (rest.length % 2 !== 0 || !flags.includes('--request') || !flags.every((flag) => ['--request', '--plan-set-id'].includes(flag)) || flags.length !== new Set(flags).size) {
      throw new Error('--timing can accompany --request or be used alone in an active worktree');
    }
  }
  return { args: rest, mode, timingOnly: mode !== null && !rest.length };
}

function record(root, row) {
  try {
    appendFileSync(sessionOutputPath(root, WORKFLOW_TIMING_FILE), JSON.stringify(row) + '\n', { mode: 0o600 });
  } catch { /* Telemetry is strictly best-effort. */ }
}

export function startWorkflowSpan(root, phase) {
  if (!PHASES.has(phase) || phase === 'user_wait' || !workflowTimingPreference(root).enabled) return noop;
  const at = new Date().toISOString(), start = performance.now();
  let closed = false;
  return ({ execution_id, stage } = {}) => {
    if (closed) return;
    closed = true;
    record(root, { phase, started_at: at, duration_ms: Math.round(performance.now() - start), execution_id: label(execution_id), stage: label(stage) });
  };
}

export function recordWorkflowUserWait(root, askedAt, replyAt, stage) {
  if (!workflowTimingPreference(root).enabled) return;
  const start = timestamp(askedAt), end = timestamp(replyAt);
  if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
    record(root, { phase: 'user_wait', started_at: new Date(start).toISOString(), duration_ms: end - start, stage: label(stage) });
  }
}

// Capture the worker hook boundary before a successful finish makes the worker no longer running.
export function recordWorkflowWorkerBoundary(root, event, executionId, at) {
  if (!at || !label(executionId) || !['SubagentStart', 'SubagentStop'].includes(event) || !workflowTimingPreference(root).enabled) return;
  if (Number.isFinite(timestamp(at))) record(root, { phase: 'worker_boundary', event, execution_id: executionId, started_at: at });
}

const newBucket = () => ({ samples: 0, total_ms: null, max_ms: null });
const add = (bucket, ms) => {
  if (!Number.isFinite(ms) || ms < 0) return;
  bucket.samples += 1;
  bucket.total_ms = (bucket.total_ms ?? 0) + ms;
  bucket.max_ms = Math.max(bucket.max_ms ?? 0, ms);
};

function parseRows(text) {
  const rows = [];
  let damaged = Boolean(text && !text.endsWith('\n'));
  for (const line of text.split('\n')) {
    if (!line) continue;
    try { const row = JSON.parse(line); if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(); rows.push(row); }
    catch { damaged = true; }
  }
  return { rows, damaged };
}

async function readRows(root, relative) {
  try { return parseRows(await readFile(sessionOutputPath(root, relative, { create: false }), 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return { rows: [], damaged: false };
    return { rows: [], damaged: true };
  }
}

function pairedIntervals(rows, include, field) {
  const starts = new Map(), intervals = [];
  for (const row of rows) {
    if (!include(row) || !row.agent_id) continue;
    const key = JSON.stringify([row.session_id, row.agent_id, row.agent_type]);
    const at = timestamp(row[field]);
    if (!Number.isFinite(at)) continue;
    if (row.event === 'SubagentStart') starts.set(key, at);
    if (row.event === 'SubagentStop' && starts.has(key)) {
      const start = starts.get(key);
      starts.delete(key);
      if (at >= start) intervals.push([start, at]);
    }
  }
  return intervals;
}

const isReviewer = (row) => typeof row.agent_type === 'string' && /(?:^|_)reviewer$/.test(row.agent_type);
const finalResult = (event) => event.status === 'completed' && event.code === 'OK';

// All durations are observed intervals/samples, not a sum that should equal workflow wall time.
// Reviewer calls can run inside a provider-worker interval; local instrumentation can nest too.
export async function summarizeWorkflowTiming(root, since = null) {
  let eventLog;
  try { eventLog = await readStageEvents(sessionOutputPath(root, STAGE_EVENTS_FILE, { create: false })); }
  catch { eventLog = { events: [], damaged: true }; }
  const measured = await readRows(root, WORKFLOW_TIMING_FILE);
  const buckets = Object.fromEntries([...PHASES, 'dispatch_to_binding', 'provider_worker', 'independent_review'].map((name) => [name, newBucket()]));
  const inWindow = (at) => Number.isFinite(at) && (since === null || at >= since);
  const counters = { stage_executions: 0, stage_repeats: 0, retries_after_failure: 0, finished_executions: 0, first_pass_accepted: 0, first_pass_rejected: 0, first_pass_unavailable: 0 };
  let damaged = eventLog.damaged || measured.damaged, previousSeq = null;

  const waits = new Set();
  const workerStarts = new Map(), workerObserved = new Set();
  for (const row of measured.rows) {
    const at = timestamp(row.started_at);
    if (row.phase === 'worker_boundary' && label(row.execution_id) && inWindow(at)) {
      if (row.event === 'SubagentStart') workerStarts.set(row.execution_id, at);
      const start = workerStarts.get(row.execution_id);
      if (row.event === 'SubagentStop' && start !== undefined && at >= start) {
        workerStarts.delete(row.execution_id);
        workerObserved.add(row.execution_id);
        add(buckets.provider_worker, at - start);
      }
    }
    if (!PHASES.has(row.phase) || !inWindow(timestamp(row.started_at)) || !Number.isFinite(row.duration_ms) || row.duration_ms < 0) continue;
    if (row.phase === 'user_wait') {
      const key = JSON.stringify([row.stage, row.started_at]);
      if (waits.has(key)) continue;
      waits.add(key);
    }
    add(buckets[row.phase], row.duration_ms);
  }
  const history = new Map(), attempts = new Map();
  for (const event of eventLog.events) {
    if (event.kind === 'log_gap' || (previousSeq !== null && event.seq !== previousSeq + 1)) damaged = true;
    previousSeq = event.seq;
    const at = timestamp(event.at);
    if (!inWindow(at) || !label(event.execution_id) || !label(event.stage)) continue;
    if (event.kind === 'stage_started' && !attempts.has(event.execution_id)) {
      const prior = history.get(event.stage);
      counters.stage_executions += 1;
      if (prior) counters.stage_repeats += 1;
      if (prior?.finish?.status === 'failed' || (prior?.finish?.status === 'blocked' && !WAIT_CODES.has(prior.finish.code))) counters.retries_after_failure += 1;
      const entry = { start: at, bound: null, finish: null, earlyFailure: false };
      attempts.set(event.execution_id, entry);
      history.set(event.stage, entry);
    }
    const entry = attempts.get(event.execution_id);
    if (!entry) continue;
    if (event.kind === 'worker_bound' && entry.bound === null) {
      entry.bound = at;
      add(buckets.dispatch_to_binding, at - entry.start);
    }
    if (event.kind === 'stage_finished') {
      if (['failed', 'blocked'].includes(entry.finish?.status) && !WAIT_CODES.has(entry.finish.code)) entry.earlyFailure = true;
      entry.finish = event;
    }
  }

  for (const [executionId, attempt] of attempts) {
    const prefix = `runtime/executions/${executionId}/`;
    const [subagents, native] = await Promise.all([readRows(root, prefix + 'subagents.jsonl'), readRows(root, prefix + 'native-observations.jsonl')]);
    damaged ||= subagents.damaged || native.damaged;
    for (const [start, stop] of pairedIntervals(subagents.rows, isReviewer, 'recorded_at')) {
      if (inWindow(start)) add(buckets.independent_review, stop - start);
    }
    for (const [start, stop] of workerObserved.has(executionId) ? [] : pairedIntervals(native.rows, (row) => !isReviewer(row), 'observed_at')) {
      if (inWindow(start)) add(buckets.provider_worker, stop - start);
    }
    if (!attempt.finish) continue;
    counters.finished_executions += 1;
    if (!finalResult(attempt.finish)) {
      if (['failed', 'blocked'].includes(attempt.finish.status) && !WAIT_CODES.has(attempt.finish.code)) counters.first_pass_rejected += 1;
      else if (!['waiting', 'action_required'].includes(attempt.finish.status) && !WAIT_CODES.has(attempt.finish.code)) counters.first_pass_unavailable += 1;
      continue;
    }
    if (attempt.earlyFailure) { counters.first_pass_rejected += 1; continue; }
    try {
      const feedback = JSON.parse(await readFile(sessionOutputPath(root, prefix + 'feedback.json', { create: false }), 'utf8'));
      const rows = feedback?.gate_rejections ?? [];
      if (!Array.isArray(rows) || rows.some((row) => !row || typeof row !== 'object' || !row.execution_id)) counters.first_pass_unavailable += 1;
      else if (rows.some((row) => row.execution_id === executionId)) counters.first_pass_rejected += 1;
      else counters.first_pass_accepted += 1;
    } catch (error) {
      if (error.code === 'ENOENT') counters.first_pass_accepted += 1;
      else { counters.first_pass_unavailable += 1; damaged = true; }
    }
  }
  const rootReviews = await readRows(root, 'runtime/orchestrator/subagents.jsonl');
  damaged ||= rootReviews.damaged;
  for (const [start, stop] of pairedIntervals(rootReviews.rows, isReviewer, 'recorded_at')) {
    if (inWindow(start)) add(buckets.independent_review, stop - start);
  }
  const judged = counters.first_pass_accepted + counters.first_pass_rejected;
  const evidence = counters.stage_executions || Object.values(buckets).some((bucket) => bucket.samples > 0);
  return {
    status: damaged ? 'partial' : evidence ? 'recorded' : 'not_recorded',
    scope: 'workspace_since', since: since === null ? null : new Date(since).toISOString(),
    durations: buckets, ...counters, first_pass_judged: judged,
    first_pass_acceptance_rate: judged ? counters.first_pass_accepted / judged : null,
  };
}
