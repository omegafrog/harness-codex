import { readFileSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { readRolloutMetadata } from './native-context.mjs';
import { readExecutionInput } from './stage-runtime.mjs';

// Another tool can rewrite the Codex hook configuration while Codex is running: the process then silently stops running the
// Harness SubagentStart/SubagentStop hook although the files on disk agree. Only the worker's own helpers show it.
export const HOOK_NOT_RUNNING_GATE = 'subagent_hook_not_running';
export const HOOK_NOT_RUNNING_INSTRUCTION = 'Codex is not running the Harness subagent hook in this session (hooks.json or its trust changed after this Codex process started). Do not start more helpers and do not retry reviews. Submit status blocked, code ENVIRONMENT_UNAVAILABLE, with this reason, so the user restarts the Codex session.';

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_FOUND = 20;

// Written by the runner when it accepts the blocked submission, so later guidance does not depend on the worker's wording.
export const hookDownMarker = (root, executionId) => join(root, '.io/runtime/executions', executionId, 'hook-liveness.json');
export function hookWasDown(root, executionId) {
  try { return JSON.parse(readFileSync(hookDownMarker(root, executionId), 'utf8')).gate === HOOK_NOT_RUNNING_GATE; } catch { return false; }
}

// Codex files rollouts under sessions/YYYY/MM/DD; one day of margin on both sides covers the time zone.
function dayDirectories(sessions, since, now) {
  const days = new Set();
  for (let time = now + DAY_MS; time >= since - DAY_MS; time -= DAY_MS) {
    const date = new Date(time);
    days.add(join(sessions, String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')));
  }
  return [...days];
}

export async function unrecordedChildAgents({ root, executionId, workerThreadId, since, now = Date.now(), graceMs = 60000 }) {
  try {
    if (!workerThreadId) return [];
    const input = await readExecutionInput({ root, execution_id: executionId });
    const log = join(input.session_directory, 'runtime/executions', executionId, 'subagents.jsonl');
    let text = '';
    try { text = readFileSync(log, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') return []; }
    const entries = text.split('\n').flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
    const recorded = new Set(entries.filter((entry) => entry.event === 'SubagentStart').map((entry) => entry.agent_id));
    // An event recorded after a helper started proves that Codex still runs the hook: only that helper's own start hook failed or ran out of
    // time. Its review does not count, and the review gate asks for the one that is missing.
    const lastRecorded = Math.max(0, ...entries.map((entry) => Date.parse(entry.recorded_at) || 0));
    const sessions = join(resolve(process.env.CODEX_HOME || join(process.env.HOME || '', '.codex')), 'sessions');
    const started = Date.parse(since);
    const from = Number.isFinite(started) ? Math.max(started, now - 30 * DAY_MS) : now - DAY_MS;
    const found = [];
    for (const directory of dayDirectories(sessions, from, now)) {
      const names = await readdir(directory).catch(() => []);
      for (const name of names.filter((item) => item.startsWith('rollout-') && item.endsWith('.jsonl')).sort().reverse()) {
        try {
          const path = join(directory, name);
          // A rollout last written before the execution started cannot belong to it.
          if ((await stat(path)).mtimeMs < from) continue;
          const metadata = await readRolloutMetadata(path);
          const spawn = metadata?.source?.subagent?.thread_spawn;
          if (spawn?.depth !== 2 || spawn.parent_thread_id !== workerThreadId || metadata.parent_thread_id !== workerThreadId) continue;
          const at = Date.parse(metadata.timestamp);
          if (!(at >= from && at < now - graceMs) || recorded.has(metadata.id) || lastRecorded > at) continue;
          found.push({ id: metadata.id, role: spawn.agent_role || metadata.agent_role || null });
          if (found.length >= MAX_FOUND) return found;
        } catch { /* one unreadable rollout says nothing about the others */ }
      }
    }
    return found;
  } catch { return []; }
}
