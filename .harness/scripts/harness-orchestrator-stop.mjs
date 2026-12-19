#!/usr/bin/env node
// Continue only a verified, unbound native execution created in this turn after a direct worker returned.
// Missing or unrecognised evidence never prevents the user's turn from ending.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };

export function continuation(event) {
  if (event.hook_event_name !== 'Stop' || event.stop_hook_active || !event.cwd || !event.session_id || !event.turn_id || !event.transcript_path) return null;
  const base = join(event.cwd, '.io/runtime/orchestrator');
  const raw = read(join(base, 'state.json'));
  const state = raw?.state || raw;
  if (!state || state.orchestrator_provider !== 'codex' || state.orchestrator_session_id !== event.session_id || state.status !== 'running' || read(join(base, 'next-pending.json'))) return null;
  const stage = state.stages?.[state.current_stage];
  if (!stage || stage.status !== 'running' || !stage.native_managed || !stage.execution_id) return null;
  if (stage.native_agent_id) {
    // A bound worker with no submitted result is still working: ending the turn here abandons it.
    if (read(join(event.cwd, '.io/runtime/executions', stage.execution_id, 'result.json'))) return null;
    return { decision: 'block', reason: 'The stage has no submitted result yet. Do not send a status message. Run node .harness/scripts/harness.mjs next and follow the returned kind: it says wait while the worker is still running, and relaunches the stage when the worker ended without a result.' };
  }
  let rows;
  try { rows = readFileSync(event.transcript_path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)); } catch { return null; }
  const turn = rows.filter((row) => row.payload?.internal_chat_message_metadata_passthrough?.turn_id === event.turn_id);
  const worker = turn.findLastIndex((row) => ['event_msg', 'response_item'].includes(row.type) && row.payload?.type === 'agent_message' && /^\/root\/[^/]+$/.test(row.payload.author || '') && (row.payload.content || []).some((item) => item.type === 'input_text' && item.text?.includes('Message Type: FINAL_ANSWER')));
  if (worker < 0 || turn.slice(worker + 1).some((row) => row.payload?.role === 'user')) return null;
  const started = Date.parse(stage.started_at), returned = Date.parse(turn[worker].timestamp);
  if (!Number.isFinite(started) || !Number.isFinite(returned) || started < returned) return null;
  return { decision: 'block', reason: 'Harness started a new stage after a worker returned, but no worker is bound. Run node .harness/scripts/harness.mjs next and follow the returned kind. Continue until ask, done, or an actual blocker.' };
}

if (process.argv[1]?.endsWith('harness-orchestrator-stop.mjs')) {
  try {
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    process.stdout.write(`${JSON.stringify(continuation(JSON.parse(input)) || {})}\n`);
  } catch { process.stdout.write('{}\n'); }
}
