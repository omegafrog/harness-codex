#!/usr/bin/env node
// Continue only a verified, unbound native execution created in this turn: after a direct worker returned, or by this turn's own next|reply call.
// Missing or unrecognised evidence never prevents the user's turn from ending.
import { readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const read = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };

const MAX_BLOCKS = 30;
const PAUSE_HINT = ' If the user asked to stop, run node .harness/scripts/harness.mjs next --pause instead.';
const isRunnerCall = (row) => ['function_call', 'custom_tool_call'].includes(row.payload?.type)
  && /harness\.mjs\s+(?:next|reply)\b/.test(String(row.payload.arguments ?? row.payload.input ?? ''));
// True only when this turn's transcript shows a `harness.mjs next|reply` tool call after `since`; an unreadable transcript counts as not run, so the hook does not block again.
function ranNextSince(event, since) {
  try {
    const after = Date.parse(since);
    const rows = readFileSync(event.transcript_path, 'utf8').split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
    return rows.some((row) => row.payload?.internal_chat_message_metadata_passthrough?.turn_id === event.turn_id
      && isRunnerCall(row) && Date.parse(row.timestamp) > after);
  } catch { return false; }
}

// Counts blocks per (session, turn); only the current turn's entry is kept. Any file problem fails open (never blocks past the cap logic).
// `submission`: the submitted result this block is about. Sent back once for each: when `next` did not record it, another call is refused the same way.
function countBlock(event, base, submission = null) {
  try {
    const file = join(base, 'stop-hook-blocks.json');
    const prev = read(file);
    if (prev?.session_id === event.session_id && prev?.turn_id === event.turn_id && prev.last_block_at && !ranNextSince(event, prev.last_block_at)) return false;
    const count = prev?.session_id === event.session_id && prev?.turn_id === event.turn_id ? (Number(prev.count) || 0) : 0;
    if (count >= MAX_BLOCKS || (submission && count && prev.submission === submission)) return false;
    mkdirSync(base, { recursive: true });
    writeFileSync(file, JSON.stringify({ session_id: event.session_id, turn_id: event.turn_id, count: count + 1, last_block_at: new Date().toISOString(), ...(submission ? { submission } : {}) }));
    return true;
  } catch { return false; }
}

// Bound-worker branch, independent of stop_hook_active (Codex keeps it on for later stops of the same turn).
// Returns undefined when the event is not a bound-worker stop, so the caller continues with the unbound logic.
function stopBound(event, base) {
  const raw = read(join(base, 'state.json'));
  const state = raw?.state || raw;
  if (!state || state.orchestrator_provider !== 'codex' || state.orchestrator_session_id !== event.session_id || state.status !== 'running' || read(join(base, 'next-pending.json'))) return undefined;
  const stage = state.stages?.[state.current_stage];
  if (!stage || stage.status !== 'running' || !stage.native_managed || !stage.execution_id || !stage.native_agent_id) return undefined;
  const dir = join(event.cwd, '.io/runtime/executions', stage.execution_id);
  if (read(join(dir, 'result.json'))) return null;
  const submitted = Boolean(read(join(dir, 'output.json')));
  if (!countBlock(event, base, submitted ? `${stage.execution_id}:${statSync(join(dir, 'output.json')).mtimeMs}` : null)) return null;
  return { decision: 'block', reason: (submitted
    ? 'The worker submitted output.json but the stage result is not recorded yet. Do not send a status message. Run node .harness/scripts/harness.mjs next, which records the result, and follow the returned kind. If the user asked to stop after this stage, run node .harness/scripts/harness.mjs next --pause instead: it records the submitted result and starts nothing.'
    : 'The stage has no submitted result yet. Do not send a status message. Run node .harness/scripts/harness.mjs next and follow the returned kind: it says wait while the worker is still running, and relaunches the stage when the worker ended without a result.') + (submitted ? '' : PAUSE_HINT) };
}

// Codex records the reason of an earlier block as a user message of the same turn; it is not the user speaking.
const fromUser = (row) => row.payload?.role === 'user' && !(row.payload.content || []).every((item) => String(item.text || '').startsWith('<hook_prompt '));

// stop_hook_active is not read: one turn can start many stages, and an earlier block must not switch the guard off. countBlock caps it.
export function continuation(event) {
  if (event.hook_event_name !== 'Stop' || !event.cwd || !event.session_id || !event.turn_id || !event.transcript_path) return null;
  const base = join(event.cwd, '.io/runtime/orchestrator');
  const bound = stopBound(event, base);
  if (bound !== undefined) return bound;
  const raw = read(join(base, 'state.json'));
  const state = raw?.state || raw;
  if (!state || state.orchestrator_provider !== 'codex' || state.orchestrator_session_id !== event.session_id || state.status !== 'running' || read(join(base, 'next-pending.json'))) return null;
  const stage = state.stages?.[state.current_stage];
  if (!stage || stage.status !== 'running' || !stage.native_managed || !stage.execution_id) return null;
  if (stage.native_agent_id) return null;
  let rows;
  // A crash can leave a damaged line (NUL bytes) in the transcript; skip it so one bad line does not turn the guard off for the session.
  const parse = (line) => { try { return JSON.parse(line); } catch { return null; } };
  try { rows = readFileSync(event.transcript_path, 'utf8').split('\n').filter(Boolean).map(parse).filter(Boolean); } catch { return null; }
  const turn = rows.filter((row) => row.payload?.internal_chat_message_metadata_passthrough?.turn_id === event.turn_id);
  const worker = turn.findLastIndex((row) => ['event_msg', 'response_item'].includes(row.type) && row.payload?.type === 'agent_message' && /^\/root\/[^/]+$/.test(row.payload.author || '') && (row.payload.content || []).some((item) => item.type === 'input_text' && item.text?.includes('Message Type: FINAL_ANSWER')));
  const started = Date.parse(stage.started_at);
  // An answer of the user opens a new turn, so no worker returned in it: the call that started the stage is the evidence then.
  const call = turn.findLastIndex((row) => isRunnerCall(row) && Date.parse(row.timestamp) <= started);
  const from = Math.max(worker, call);
  if (from < 0 || turn.slice(from + 1).some(fromUser)) return null;
  if (!Number.isFinite(started) || !(started >= Date.parse(turn[from].timestamp))) return null;
  if (!countBlock(event, base)) return null;
  return { decision: 'block', reason: 'Harness started a new stage, but no worker is bound to it, so nothing is running. Do not send a status message. Run node .harness/scripts/harness.mjs next and follow the returned kind. Continue until ask, done, or an actual blocker.' + PAUSE_HINT };
}

if (process.argv[1]?.endsWith('harness-orchestrator-stop.mjs')) {
  try {
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    process.stdout.write(`${JSON.stringify(continuation(JSON.parse(input)) || {})}\n`);
  } catch { process.stdout.write('{}\n'); }
}
