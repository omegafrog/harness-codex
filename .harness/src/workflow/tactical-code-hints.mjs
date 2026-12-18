// Best-effort inputs the tactical-code worker gets beside the ticket: earlier code research of the same ticket and a
// compact brief for implementation helpers. Every failure yields no hints; input preparation never breaks here.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { readExecutionInput } from './stage-runtime.mjs';
import { sessionOutputPath } from './session-output.mjs';
import { readScope } from './read-scope.mjs';

const run = promisify(execFile);
export const PRIOR_RESEARCH_ITEM = 3000, PRIOR_RESEARCH_TOTAL = 9000, PRIOR_RESEARCH_COUNT = 3, CHANGED_CAP = 30;
export const HELPER_BRIEF_PATH = '.harness/internal-skills/tactical-code/helper-brief.md';
export const PRIOR_RESEARCH_NOTE = 'UNVERIFIED hints from earlier executions of this ticket: spot-check them against the code. Skip a fresh code_researcher when hints are present and changed_since touches nothing the ticket will change; otherwise research only the changed paths (changed_since "unknown": research normally).';

async function changedSince(root, commit) {
  if (!commit) return 'unknown';
  try {
    const { stdout } = await run('git', ['diff', '--name-only', `${commit}`, 'HEAD', '--'], { cwd: root, maxBuffer: 8 * 1024 * 1024 });
    return stdout.split('\n').filter(Boolean).slice(0, CHANGED_CAP);
  } catch { return 'unknown'; }
}

async function executionResearch(root, executionId) {
  try {
    const log = await readFile(sessionOutputPath(root, `runtime/executions/${executionId}/subagents.jsonl`, { create: false }), 'utf8');
    const found = [];
    for (const line of log.split('\n').filter(Boolean)) {
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (e?.agent_type === 'code_researcher' && e.event === 'SubagentStop' && typeof e.result === 'string' && e.result.trim()) found.push({ execution_id: executionId, recorded_at: e.recorded_at ?? null, result: e.result.trim() });
    }
    return found;
  } catch { return []; }
}

// Code research recorded by earlier single-ticket tactical-code executions of this plan_id in this plan set, newest first.
export async function priorCodeResearch({ root, state, planSetId, planId, currentExecutionId }) {
  try {
    const entry = state?.stages?.['tactical-code'];
    const ids = [...new Set([...(entry?.attempts || []), ...(entry ? [entry] : [])].map((a) => a?.execution_id).filter((id) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id) && id !== currentExecutionId))];
    const records = [];
    for (const id of ids) {
      try {
        const input = await readExecutionInput({ root, execution_id: id });
        if (input.context?.plan_id !== planId || input.context?.plan_set_id !== planSetId || input.context?.plan_ids) continue;
        records.push(...await executionResearch(root, id));
      } catch { /* skip this execution */ }
    }
    records.sort((a, b) => String(b.recorded_at).localeCompare(String(a.recorded_at)));
    const out = []; let left = PRIOR_RESEARCH_TOTAL;
    for (const r of records.slice(0, PRIOR_RESEARCH_COUNT)) {
      if (left <= 0) break;
      const t = r.result.slice(0, Math.min(PRIOR_RESEARCH_ITEM, left));
      left -= t.length;
      const commit = /Inspected commit:\**\s*`?([0-9a-f]{7,40})\b/i.exec(r.result)?.[1] ?? null;
      out.push({ execution_id: r.execution_id, recorded_at: r.recorded_at, ...(commit ? { inspected_commit: commit } : {}), changed_since: await changedSince(root, commit), text: t.length < r.result.length ? `${t}...[truncated]` : t });
    }
    return out;
  } catch { return []; }
}

export async function helperBrief(root) {
  try { const text = (await readFile(join(root, HELPER_BRIEF_PATH), 'utf8')).trim(); return text || null; } catch { return null; }
}

// Adds prior_code_research (array for one ticket, object by plan_id for a batch) and helper_brief to a tactical-code context.
export async function addTacticalCodeHints({ root, state, context, planSetId, batch, executionId, session = null }) {
  const ids = batch.length > 1 ? batch : [context.plan_id];
  // The prerequisites already implemented in HEAD, with their commits: a worker that cannot see them assumes they are missing.
  try {
    const { ticketDependencies, implementedTickets } = await import('./tactical-tickets.mjs');
    const needs = await ticketDependencies({ root, planSetId, planIds: ids.filter(Boolean) });
    const done = session ? await implementedTickets({ root, session, planSetId, anyRevision: true }) : new Map();
    const completed = Object.fromEntries([...new Set([...needs.values()].flat())].filter((id) => done.has(id)).sort().map((id) => [id, done.get(id)]));
    if (Object.keys(completed).length) {
      context.completed_prerequisites = completed;
      context.completed_prerequisites_note = 'These prerequisite tickets are implemented and committed in HEAD (plan id: commit). Their code is in this workspace: read it there and build on it; never block because their result is not in your input.';
    }
  } catch { /* no prerequisite summary */ }
  const per = {};
  for (const planId of ids) {
    if (!planId) continue;
    const hints = await priorCodeResearch({ root, state, planSetId, planId, currentExecutionId: executionId });
    if (hints.length) per[planId] = hints;
  }
  if (Object.keys(per).length) {
    context.prior_code_research = batch.length > 1 ? per : per[ids[0]];
    context.prior_code_research_note = PRIOR_RESEARCH_NOTE;
  }
  const brief = await helperBrief(root);
  if (brief) context.helper_brief = brief;
  try {
    const scopes = {};
    for (const planId of ids) {
      if (!planId) continue;
      const scope = await readScope({ root, planSetId, planId });
      if (scope) scopes[planId] = scope;
    }
    if (Object.keys(scopes).length) context.read_scope = batch.length > 1 ? scopes : scopes[ids[0]];
  } catch { /* no read_scope */ }
}
