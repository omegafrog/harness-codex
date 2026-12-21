// What the to-ticket stage still has to fix in its own plan documents: the structure findings `begin` refuses on, and the
// blocking findings of ticket reviews. The launch hands it to the worker and the submission gate checks a hand-back against it.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { planStructureFindings, snapshotPlanSet } from './plan-review.mjs';
import { requiresTicketReviews, ticketFindingLines, unresolvedTicketFindings } from './plan-ticket-review.mjs';
import { changedSinceBaseline } from './stage-document-ownership.mjs';
import { stageExecutionPaths } from './session-output.mjs';

const clean = (value) => String(value).replace(/\s+/g, ' ').trim().slice(0, 600);

// null when there is no plan set to judge yet (first split, or a document the snapshot needs is missing).
export async function openPlanWork({ root, planSetId, executionId = null }) {
  if (!existsSync(join(root, 'docs/plans', String(planSetId), 'plans.md'))) return null;
  try {
    const snapshot = await snapshotPlanSet({ root, planSetId, executionId });
    const structure = await planStructureFindings({ root, snapshot, executionId });
    const tickets = requiresTicketReviews(snapshot) ? await unresolvedTicketFindings({ root, snapshot }) : [];
    return { structure: structure.map(clean), tickets };
  } catch { return null; }
}

export function openPlanWorkText(work, { maxChars = 12000 } = {}) {
  if (!work || (!work.structure.length && !work.tickets.length)) return '';
  const { lines, left } = ticketFindingLines(work.tickets, maxChars);
  return [
    ...(work.structure.length ? [`Structure findings (fix all of them; they cost no review round):\n${work.structure.map((item) => `- ${item}`).join('\n')}`] : []),
    ...(lines.length ? [`Blocking findings of the last ticket reviews (check each against the current documents; fix the ones that still hold):\n${lines.join('\n')}${left.length ? `\nMore findings, not shown here: ${left.join(', ')} (runtime/reviews/plan-<plan-set>-tickets/<ticket>.json in the session directory).` : ''}`] : []),
    'Which ticket implements an Application Service, and the order of tickets, is decided only in tickets.json and the tickets: where a design document names tickets differently, tickets.json wins and it is not a design gap. The runner counts Application Services per ticket; do not split an implemented ticket because an earlier finding asked for it.',
  ].join('\n\n');
}

// The note a relaunched to-ticket worker receives, so that it starts by editing instead of finding out the same state again.
export async function openPlanWorkNote({ root, planSetId }) {
  const text = openPlanWorkText(await openPlanWork({ root, planSetId }));
  if (!text) return '';
  let implemented = [];
  try {
    const { ticketReadiness } = await import('./tactical-tickets.mjs');
    implemented = (await ticketReadiness({ root, planSetId })).filter((ticket) => ticket.status === 'completed' || ticket.refresh).map((ticket) => ticket.plan_id);
  } catch { /* the list is a convenience */ }
  return `Runner note, open work in the plan documents you own. Start by editing these documents now, ticket by ticket; the amount of work is not a reason to return failed or blocked:\n\n${text}${implemented.length ? `\n\nTickets that already have an implementation commit (keep their ids; do not split or remove them): ${implemented.join(', ')}.` : ''}`;
}

// A finding whose reviewer named a design stage as `owner_stage` is not the plan's to fix.
const planOwned = (finding) => { const owner = String(finding?.description ?? '').match(/owner_stage:\s*`?([a-z][a-z-]*)/)?.[1]; return !owner || owner === 'to-ticket'; };

// Work that must be done before to-ticket hands a gap to a design stage: every structure finding, and, while plan-owned
// ticket findings are open, at least one plan document edited in this execution. '' when the hand-back may go on.
export async function workBeforeHandback({ root, planSetId, executionId }) {
  const work = await openPlanWork({ root, planSetId, executionId });
  if (!work) return '';
  const tickets = work.tickets.map((item) => ({ ...item, findings: item.findings.filter(planOwned) })).filter((item) => item.findings.length);
  const changed = changedSinceBaseline(root, join(stageExecutionPaths(root, executionId).directory, 'document-baseline.json'));
  const edited = changed === null || changed.some((path) => path.startsWith(`docs/plans/${planSetId}/`));
  if (!work.structure.length && (!tickets.length || edited)) return '';
  return openPlanWorkText({ structure: work.structure, tickets: edited ? [] : tickets });
}
