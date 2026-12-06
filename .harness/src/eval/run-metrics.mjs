// Pure counters over a plan-set stage state (the `state` object stage-reopen.mjs mutates). No I/O, no model calls.
// Limit: state.reopen_counts is cleared when the blocked stage later finishes OK (clearReopenCounts), so
// `pending_reopens` only sees unresolved handbacks; `stage_reruns` (attempts beyond the first) is the durable signal.
const finite = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : 0);

export function summarizeStageState(state) {
  const stages = Object.values(state?.stages ?? {}).filter((s) => s && typeof s === 'object');
  const attempts = stages.map((s) => (Array.isArray(s.attempts) ? s.attempts.length : 0));
  return {
    stages_total: stages.length,
    stages_completed: stages.filter((s) => s.status === 'completed').length,
    stage_attempts: attempts.reduce((a, b) => a + b, 0),
    stage_reruns: attempts.reduce((a, b) => a + Math.max(0, b - 1), 0),
    pending_reopens: Object.values(state?.reopen_counts ?? {}).reduce((a, e) => a + finite(e?.count), 0),
    stale_stages: stages.filter((s) => s.stale).length,
  };
}
