import { completedPlanIds } from './ticket-batch.mjs';
import { execFile } from 'node:child_process';
import { readFile, readdir, writeFile, mkdir } from 'node:fs/promises';
import { prerequisiteCodeGaps } from './prerequisite-code-check.mjs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { assertWorkspaceTarget } from '../eval/case-workspace.mjs';
import { readPlanSetTicketStatuses } from '../tracker/lifecycle.mjs';
import { planDependencies as indexDependencies } from '../tracker/publication.mjs';
import { readExecutionInput, readSkillSessionJson, readStageResult, resolveSkillSession } from './stage-runtime.mjs';
import { sessionDirectory } from './session-output.mjs';
import { dependencySection } from './plan-set-structure.mjs';
import { REQUIREMENTS_REVISION_STAGES, canonicalStageId } from './worktree-stages.mjs';
import { readRequirementsJson, readTicketsJson, ticketDone } from './tickets-json.mjs';
import { deferredPlanIds } from './deferred-design-gaps.mjs';
import { readRequirementIdDiff } from './requirements-id-diff.mjs';

const git = async (root, ...args) => (await promisify(execFile)('git', args, { cwd: root, encoding: 'utf8' })).stdout.trim();

// The published plan set's tickets, one `docs/plans/<plan-set-id>/<ticket>.md` per ticket next to the `plans.md` index.
// When tickets.json exists (ADR-016 D14) it is the source of ids, in file order.
export async function ticketIds({ root, planSetId }) {
  await assertWorkspaceTarget(root, `docs/plans/${planSetId}`);
  const tickets = await readTicketsJson(root, planSetId);
  if (Array.isArray(tickets?.tickets)) return tickets.tickets.map((ticket) => ticket.id);
  return (await readdir(join(root, 'docs/plans', planSetId), { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'plans.md')
    .map((entry) => entry.name.slice(0, -3)).sort();
}

// Tickets that stay completed across the latest user requirements revision because the runner-recorded id diff proves
// the revision did not touch them. Fail closed on a missing diff or added ids; fail open (empty set) on any error.
export async function retainedTickets({ root, session, planSetId, planIds, statuses, tickets }) {
  try {
    const diff = await readRequirementIdDiff({ root, planSetId });
    if (!diff || diff.added_ids.length) return new Set();
    const touched = new Set([...diff.changed_ids, ...diff.removed_ids]);
    const ids = planIds ?? await ticketIds({ root, planSetId });
    const tracker = statuses ?? new Map((await readPlanSetTicketStatuses({ workspace_root: root, plan_set_id: planSetId, plan_ids: ids })).map((ticket) => [ticket.plan_id, ticket.status]));
    const json = tickets === undefined ? await readTicketsJson(root, planSetId) : tickets;
    const everImplemented = await implementedTickets({ root, session, planSetId, anyRevision: true });
    const completed = ids.filter((id) => tracker.get(id) === 'completed' || everImplemented.has(id));
    const dependencies = await ticketDependencies({ root, planSetId, planIds: ids });
    const stale = new Set();
    for (const id of completed) {
      const biz = json?.tickets?.find((ticket) => ticket.id === id)?.biz_ids || [];
      const text = await readFile(join(root, 'docs/plans', planSetId, `${id}.md`), 'utf8').catch(() => null);
      if (text === null || biz.some((item) => touched.has(item)) || (text.match(/\b(?:BIZ|INV|EX|AC|NG|HS|EVT)-\d+\b/g) || []).some((item) => touched.has(item))) stale.add(id);
    }
    for (let grew = true; grew;) {
      grew = false;
      for (const id of completed) if (!stale.has(id) && (dependencies.get(id) || []).some((need) => stale.has(need))) { stale.add(id); grew = true; }
    }
    return new Set(completed.filter((id) => everImplemented.has(id) && !stale.has(id)));
  } catch { return new Set(); }
}

// A ticket's prerequisites: the dependency column of the plan index and the prerequisite sentences ("선행 ...") of the
// ticket's own `## 의존성` section, as backticked ticket IDs of the same plan set.
export async function ticketDependencies({ root, planSetId, planIds }) {
  const tickets = await readTicketsJson(root, planSetId);
  if (Array.isArray(tickets?.tickets)) return new Map(tickets.tickets.filter((ticket) => planIds.includes(ticket.id)).map((ticket) => [ticket.id, [...ticket.depends_on].sort()]));
  const dependencies = new Map([...await indexDependencies(root, planSetId, planIds)].map(([id, needs]) => [id, new Set(needs)]));
  for (const id of planIds) {
    const text = await readFile(join(root, 'docs/plans', planSetId, `${id}.md`), 'utf8');
    const section = dependencySection(text) ?? '';
    const prerequisite = section.split(/(?<=[.。])\s+|\n+/).filter((sentence) => sentence.includes('선행')).join(' ');
    for (const [, named] of prerequisite.matchAll(/`([A-Za-z0-9][A-Za-z0-9._-]*)`/g)) if (named !== id && planIds.includes(named)) dependencies.get(id).add(named);
  }
  return new Map([...dependencies].map(([id, needs]) => [id, [...needs].sort()]));
}

// Each ticket with its tracker status and whether it can start: not completed, and every prerequisite completed.
export async function ticketReadiness({ root, planSetId, run }) {
  const planIds = await ticketIds({ root, planSetId });
  const statuses = new Map((await readPlanSetTicketStatuses({ workspace_root: root, plan_set_id: planSetId, plan_ids: planIds, ...(run ? { run } : {}) })).map((ticket) => [ticket.plan_id, ticket.status]));
  // Tracker completion is historical across a requirements revision. A ticket is complete for this plan only if its
  // implementation commit was produced while revalidating the latest requirements revision.
  const session = sessionDirectory(root, { create: false });
  const revisionState = await readSkillSessionJson({ root, session_directory: session, path: 'runtime/orchestrator/state.json' }).catch(() => null);
  const revisionId = await latestRequirementsRevision({ root, state: revisionState });
  // ADR-016 D14: with tickets.json and requirements.json, a ticket is completed by its implementation commit or when
  // all its BIZ items pass; the tracker status alone does not complete it.
  const tickets = await readTicketsJson(root, planSetId);
  const requirements = tickets ? await readRequirementsJson(root, planSetId) : null;
  const judged = Array.isArray(tickets?.tickets) && requirements;
  const implemented = revisionId || judged ? await implementedTickets({ root, session, planSetId }) : new Map();
  const retained = revisionId ? await retainedTickets({ root, session, planSetId, planIds, statuses, tickets }) : new Set();
  if (revisionId) for (const id of planIds) if (statuses.get(id) === 'completed' && !implemented.has(id) && !retained.has(id)) statuses.set(id, 'planned');
  if (judged) {
    for (const ticket of tickets.tickets) statuses.set(ticket.id, implemented.has(ticket.id) || retained.has(ticket.id) || ticketDone(ticket, requirements) ? 'completed' : (statuses.get(ticket.id) === 'completed' ? 'planned' : statuses.get(ticket.id)));
  }
  // A completed ticket whose document changed after its implementation is kept in the code but rerun once, update-forward.
  const refresh = await staleTickets({ root, session, planSetId, ids: planIds.filter((id) => statuses.get(id) === 'completed'), implemented });
  for (const id of refresh.keys()) statuses.set(id, 'planned');
  const dependencies = await ticketDependencies({ root, planSetId, planIds });
  // A ticket blocked on a deferred design gap is not startable; its dependents are not ready because it is incomplete.
  const deferred = deferredPlanIds(root, planSetId);
  return planIds.map((id) => {
    const incomplete = dependencies.get(id).filter((need) => statuses.get(need) !== 'completed');
    return { plan_id: id, status: statuses.get(id), ...(refresh.has(id) ? { refresh: refresh.get(id) } : {}), depends_on: dependencies.get(id), incomplete, ready: statuses.get(id) !== 'completed' && !incomplete.length && !deferred.has(id) };
  });
}

// tactical-code implements one ticket per execution, in dependency order. A ticket that is already completed is only
// reopened by an explicit continuation (`resume`: the stage's own feedback or answer).
export async function assertTicketStartable({ root, planSetId, planId, resume = false, run }) {
  const tickets = await ticketReadiness({ root, planSetId, run });
  const ticket = tickets.find((item) => item.plan_id === planId);
  if (!ticket) throw new Error(`Ticket ${planId} is not part of plan set ${planSetId}`);
  if (ticket.incomplete.length) throw new Error(`tactical-code ${planId} cannot start before its prerequisite ticket${ticket.incomplete.length > 1 ? 's' : ''} ${ticket.incomplete.join(', ')} ${ticket.incomplete.length > 1 ? 'are' : 'is'} completed; ready tickets: ${tickets.filter((item) => item.ready).map((item) => item.plan_id).join(', ') || 'none'}`);
  if (!resume && ticket.status !== 'completed') await redirectToIncompletePrerequisite({ root, planSetId, planId, ticket });
  if (ticket.status === 'completed' && !resume) throw new Error(`Ticket ${planId} is already completed; ready tickets: ${tickets.filter((item) => item.ready).map((item) => item.plan_id).join(', ') || 'none'}`);
  return ticket;
}

// True when ticket planId is completed and some other incomplete ticket depends on it: a prerequisite-gap resume.
export async function isPrerequisiteGapResume({ root, planSetId, planId, run }) {
  try {
    const tickets = await ticketReadiness({ root, planSetId, run });
    if (tickets.find((item) => item.plan_id === planId)?.status !== 'completed') return false;
    return tickets.some((item) => item.plan_id !== planId && item.status !== 'completed' && item.depends_on.includes(planId));
  } catch { return false; }
}

// A completed prerequisite whose promised public symbols are missing from the code is resumed before its dependents
// start. Bounded: one redirect per prerequisite per plan set, then dependents launch normally. Fail-open.
export async function redirectToIncompletePrerequisite({ root, planSetId, planId, ticket }) {
  try {
    const pendingPath = join(root, '.io/runtime/orchestrator/pending-ticket-gaps.json');
    const pending = await readFile(pendingPath, 'utf8').then(JSON.parse, () => ({}));
    const queue = pending[`${planSetId}/${planId}`];
    if (Array.isArray(queue) && queue.length) {
      const at = Math.max(0, queue.findIndex((entry) => ticket.depends_on.includes(entry.owner_ticket)));
      const [entry] = queue.splice(at, 1);
      if (queue.length) pending[`${planSetId}/${planId}`] = queue; else delete pending[`${planSetId}/${planId}`];
      await writeFile(pendingPath, JSON.stringify(pending, null, 2));
      const gapText = String(entry.gap).replace(/\(/g, '[').replace(/\)/g, ']').replace(/\s*\n\s*/g, ' ').slice(0, 600);
      throw new Error(`tactical-code ${planId} cannot start: prerequisite ticket ${entry.owner_ticket} is completed but its code lacks 1 of 1 promised symbols (${gapText}); resume ${entry.owner_ticket} with --plan ${entry.owner_ticket} --feedback naming the missing code, then launch ${planId}`);
    }
  } catch (error) { if (/prerequisite ticket .* is completed but its code lacks/.test(error?.message || '')) throw error; }
  try {
    const path = join(root, '.io/runtime/orchestrator/prerequisite-redirects.json');
    const done = await readFile(path, 'utf8').then(JSON.parse, () => ({}));
    for (const need of ticket.depends_on) {
      const key = `${planSetId}/${need}`;
      if (done[key]) continue;
      const text = await readFile(join(root, 'docs/plans', planSetId, `${need}.md`), 'utf8').catch(() => null);
      const { checked, missing } = text ? prerequisiteCodeGaps({ root, ticketText: text }) : { checked: [], missing: [] };
      if (!missing.length) continue;
      await mkdir(join(root, '.io/runtime/orchestrator'), { recursive: true });
      await writeFile(path, JSON.stringify({ ...done, [key]: missing }, null, 2));
      throw new Error(`tactical-code ${planId} cannot start: prerequisite ticket ${need} is completed but its code lacks ${missing.length} of ${checked.length} promised symbols (${missing.join(', ')}); resume ${need} with --plan ${need} --feedback naming the missing symbols, then launch ${planId}`);
    }
  } catch (error) { if (/prerequisite ticket .* is completed but its code lacks/.test(error?.message || '')) throw error; }
}

// The tickets whose tactical-code execution finished completed/OK with a commit that HEAD contains, read from the
// workflow state and the stored executions only.
export async function implementedTickets({ root, session, planSetId, anyRevision = false }) {
  const state = await readSkillSessionJson({ root, session_directory: session, path: 'runtime/orchestrator/state.json' }).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
  const entry = state?.stages?.['tactical-code'];
  const revisionId = await latestRequirementsRevision({ root, state });
  const done = new Map();
  for (const attempt of [...(entry?.attempts || []), ...(entry ? [entry] : [])]) {
    if (attempt.status !== 'completed' || attempt.code !== 'OK' || !attempt.result_ref) continue;
    const input = await readExecutionInput({ root, execution_id: attempt.execution_id });
    const result = await readStageResult({ root, session_directory: session, executionId: attempt.execution_id, resultRef: attempt.result_ref });
    if ((!planSetId || input.context?.plan_set_id === planSetId) && input.context?.plan_id
      && (anyRevision || !revisionId || input.context?.requirements_revision_id === revisionId)
      && /^[0-9a-f]{40}$/.test(result.commit_sha || '')) {
      const reachable = await git(root, 'merge-base', '--is-ancestor', result.commit_sha, 'HEAD').then(() => true, () => false);
      if (reachable) for (const id of completedPlanIds(input, result)) done.set(id, result.commit_sha);
    }
  }
  return done;
}

// The commits the runner recorded for completed/OK tactical-code executions of this plan set that HEAD contains.
export async function implementationCommits({ root, planSetId, state }) {
  const entry = state?.stages?.['tactical-code'];
  const commits = [];
  for (const attempt of [...(entry?.attempts || []), ...(entry ? [entry] : [])]) {
    if (attempt.status !== 'completed' || attempt.code !== 'OK' || !attempt.result_ref) continue;
    const input = await readExecutionInput({ root, execution_id: attempt.execution_id });
    if (input.context?.plan_set_id !== planSetId) continue;
    const session = await resolveSkillSession(root, attempt.result_session_directory || null);
    const result = await readStageResult({ root, session_directory: session, executionId: attempt.execution_id, resultRef: attempt.result_ref });
    if (/^[0-9a-f]{40}$/.test(result.commit_sha || '') && await git(root, 'merge-base', '--is-ancestor', result.commit_sha, 'HEAD').then(() => true, () => false)) commits.push(result.commit_sha);
  }
  return commits;
}

export async function latestRequirementsRevision({ root, state }) {
  const revisions = [];
  // Legacy state may still key a revision under a merged-away id (e.g. requirements-fix); canonicalize it.
  const stages = Object.keys(state?.stages || {}).filter((id) => REQUIREMENTS_REVISION_STAGES.includes(id) || REQUIREMENTS_REVISION_STAGES.includes(canonicalStageId(id)));
  for (const stage of stages) {
    const entry = state?.stages?.[stage];
    for (const attempt of [...(entry?.attempts || []), ...(entry ? [entry] : [])]) {
      if (!attempt.execution_id) continue;
      const input = await readExecutionInput({ root, execution_id: attempt.execution_id }).catch(() => null);
      if (input?.context?.user_revision) revisions.push({ id: attempt.execution_id, at: Date.parse(attempt.started_at || attempt.finished_at || 0) || 0 });
    }
  }
  return revisions.sort((a, b) => a.at - b.at).at(-1)?.id ?? null;
}

// Final tactical-to-code outcome: every ticket is completed in the tracker and was implemented by a tactical-code run.
export async function deriveTacticalOutcome({ root, planSetId, session, run }) {
  const pass = (reason, details) => ({ status: 'pass', reason, violations: [], ...(details ? { details } : {}) });
  const blocked = (reason, details) => ({ status: 'blocked', reason, violations: [], details });
  if (!planSetId) return blocked('tactical_outcome_plan_set_missing');
  const tickets = await ticketReadiness({ root, planSetId, run });
  if (!tickets.length) return blocked('tickets_missing');
  const open = tickets.filter((ticket) => ticket.status !== 'completed').map((ticket) => ticket.plan_id);
  if (open.length) return blocked('tickets_not_completed', { open_tickets: open });
  const implemented = await implementedTickets({ root, session, planSetId });
  const revisionState = await readSkillSessionJson({ root, session_directory: session, path: 'runtime/orchestrator/state.json' }).catch(() => null);
  const retained = await latestRequirementsRevision({ root, state: revisionState }) ? await retainedTickets({ root, session, planSetId }) : new Set();
  const earlier = retained.size ? await implementedTickets({ root, session, planSetId, anyRevision: true }) : new Map();
  const missing = tickets.filter((ticket) => !implemented.has(ticket.plan_id) && !retained.has(ticket.plan_id)).map((ticket) => ticket.plan_id);
  if (missing.length) return blocked('tickets_without_implementation_commit', { missing_tickets: missing });
  return pass('every_ticket_implemented', { tickets: tickets.map((ticket) => ({ plan_id: ticket.plan_id, commit: implemented.get(ticket.plan_id) ?? earlier.get(ticket.plan_id) })) });
}

export const ticketDocPath = (planSetId, id) => `docs/plans/${planSetId}/${id}.md`;

// Git blob hash of a ticket document without its tracker `status:` line, which the runner rewrites on completion.
const normalizedBlobHash = async (root, text) => {
  const body = text.replace(/^(---\r?\n[\s\S]*?)^status:[ \t]*[^\r\n]*\r?\n/m, '$1');
  const child = promisify(execFile)('git', ['hash-object', '--stdin'], { cwd: root, encoding: 'utf8' });
  child.child.stdin.end(`${body.trimEnd()}\n`);
  return (await child).stdout.trim();
};
export const ticketDocHash = async (root, planSetId, id) => {
  const text = await readFile(join(root, ticketDocPath(planSetId, id)), 'utf8').catch(() => null);
  return text === null ? null : normalizedBlobHash(root, text).catch(() => null);
};

// Tickets counted completed whose document changed after the latest completed/OK tactical-code run that covered them.
// The baseline is the ticket-document hash recorded in that run's input (a run without a commit still refreshes it);
// a legacy run without a recorded hash is stale when the document has commits after its implementation commit.
export async function staleTickets({ root, session, planSetId, ids, implemented }) {
  const stale = new Map();
  if (!ids.length) return stale;
  try {
    const state = await readSkillSessionJson({ root, session_directory: session, path: 'runtime/orchestrator/state.json' }).catch(() => null);
    const entry = state?.stages?.['tactical-code'];
    const baseline = new Map();
    const unfinished = new Map();
    for (const attempt of [...(entry?.attempts || []), ...(entry ? [entry] : [])]) {
      if (attempt.status !== 'completed' || attempt.code !== 'OK' || !attempt.result_ref || !attempt.execution_id) continue;
      const input = await readExecutionInput({ root, execution_id: attempt.execution_id }).catch(() => null);
      if (!input || input.context?.plan_set_id !== planSetId) continue;
      const result = await readStageResult({ root, session_directory: session, executionId: attempt.execution_id, resultRef: attempt.result_ref }).catch(() => null);
      if (!result) continue;
      for (const id of completedPlanIds(input, result)) {
        // Accepted as completed although the worker itself reported a remaining item: the ticket's code is kept, but that run settles nothing.
        if ((result.ticket_progress || []).some((entry) => entry?.ticket === id && entry.state === 'remaining')) { unfinished.set(id, result.commit_sha || null); continue; }
        unfinished.delete(id);
        baseline.set(id, { hash: input.context?.ticket_doc_hashes?.[id] ?? null, commit: /^[0-9a-f]{40}$/.test(result.commit_sha || '') ? result.commit_sha : baseline.get(id)?.commit ?? null });
      }
    }
    for (const id of ids) {
      if (unfinished.has(id)) {
        const from = baseline.get(id)?.commit ?? implemented.get(id) ?? unfinished.get(id);
        if (from) stale.set(id, { since_commit: from, ticket_path: ticketDocPath(planSetId, id), unfinished: true });
        continue;
      }
      const since = implemented.get(id) ?? baseline.get(id)?.commit;
      const recorded = baseline.get(id)?.hash;
      if (!since || (!recorded && !implemented.has(id))) continue;
      const path = ticketDocPath(planSetId, id);
      let changed;
      if (recorded) changed = (await ticketDocHash(root, planSetId, id)) !== recorded;
      else {
        // Legacy run without a recorded hash: compare the document at the implementation commit with the current one.
        const old = await git(root, 'show', `${since}:${path}`).catch(() => null);
        changed = old !== null && await git(root, 'log', '--format=%H', `${since}..HEAD`, '--', path).then((log) => Boolean(log), () => false)
          && (await normalizedBlobHash(root, old).catch(() => null)) !== (await ticketDocHash(root, planSetId, id));
      }
      if (changed) stale.set(id, { since_commit: since, ticket_path: path });
    }
  } catch { /* fail open: freshness is advisory */ }
  return stale;
}
