// What the to-ticket stage still has to fix in its own plan documents: the structure findings `begin` refuses on, and the
// blocking findings of ticket reviews. The launch hands it to the worker and the submission gate checks a hand-back against it.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { planStructureFindings, snapshotPlanSet } from './plan-review.mjs';
import { requiresTicketReviews, ticketFindingLines, unresolvedTicketFindings } from './plan-ticket-review.mjs';
import { changedSinceBaseline } from './stage-document-ownership.mjs';
import { stageExecutionPaths } from './session-output.mjs';
import { DESIGN_OWNER_STAGES } from './design-consistency-sweep.mjs';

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

// The design stage that owns a finding, or null when the plan owns it. The stage Harness derived from quoted documents wins over
// the one the reviewer wrote, and a name that is no design stage (for example `implementation`) leaves the finding with the plan.
const designOwner = (finding) => {
  const owner = finding?.owner_stage ?? String(finding?.description ?? '').match(/owner_stage:\s*`?([a-z][a-z-]*)/)?.[1];
  return DESIGN_OWNER_STAGES.includes(owner) ? owner : null;
};
const planOwned = (finding) => !designOwner(finding);
const withFindings = (tickets, keep) => tickets.map((item) => ({ ...item, findings: item.findings.filter(keep) })).filter((item) => item.findings.length);

// The text of the blocking ticket findings a reviewer gave to a design stage; '' when there are none.
export async function designOwnedFindingsText({ root, planSetId }) {
  const work = await openPlanWork({ root, planSetId });
  return withFindings(work?.tickets ?? [], (finding) => !planOwned(finding)).flatMap((item) => item.findings.map((finding) => `${finding.description ?? ''}\n${finding.evidence ?? ''}`)).join('\n');
}

export function openPlanWorkText(work, { maxChars = 12000 } = {}) {
  if (!work || (!work.structure.length && !work.tickets.length)) return '';
  const { lines, left } = ticketFindingLines(withFindings(work.tickets, planOwned), maxChars);
  const design = ticketFindingLines(withFindings(work.tickets, (finding) => !planOwned(finding)), maxChars);
  return [
    ...(work.structure.length ? [`Structure findings (fix all of them; they cost no review round):\n${work.structure.map((item) => `- ${item}`).join('\n')}`] : []),
    ...(lines.length ? [`Blocking findings of the last ticket reviews (check each against the current documents; fix the ones that still hold):\n${lines.join('\n')}${left.length ? `\nMore findings, not shown here: ${left.join(', ')} (runtime/reviews/plan-<plan-set>-tickets/<ticket>.json in the session directory).` : ''}`] : []),
    ...(design.lines.length ? [`Findings the reviewers gave to a design stage (check each against the design document; when it holds, finish your own work first, then return blocked/DEPENDENCY_INCOMPLETE once for all of them together: owner_stage is the earliest owner, missing_contracts the exact rule ids or contracts of every finding, dependency_gap one sentence for each; do not settle it in a ticket):\n${design.lines.join('\n')}${design.left.length ? `\nMore, not shown here: ${design.left.join(', ')}.` : ''}`] : []),
    'Which ticket implements an Application Service, and the order of tickets, is decided only in tickets.json and the tickets: where a design document names tickets differently, tickets.json wins and it is not a design gap. The runner counts Application Services per ticket; do not split an implemented ticket because an earlier finding asked for it.',
  ].join('\n\n');
}

// The note a relaunched to-ticket worker receives, so that it starts by editing instead of finding out the same state again.
export async function openPlanWorkNote({ root, planSetId }) {
  const work = await openPlanWork({ root, planSetId });
  const text = openPlanWorkText(work);
  if (!text) return '';
  let implemented = [];
  try {
    const { ticketReadiness } = await import('./tactical-tickets.mjs');
    implemented = (await ticketReadiness({ root, planSetId })).filter((ticket) => ticket.status === 'completed' || ticket.refresh).map((ticket) => ticket.plan_id);
  } catch { /* the list is a convenience */ }
  return `Runner note, open work of the plan. ${work.structure.length || withFindings(work.tickets, planOwned).length ? 'Start by editing the plan documents now, ticket by ticket; the amount of work is not a reason to return failed or blocked' : 'Your own documents have no open finding; only a design stage can settle what is left'}:\n\n${text}${implemented.length ? `\n\nTickets that already have an implementation commit (keep their ids; do not split or remove them): ${implemented.join(', ')}.` : ''}`;
}

// Design-owned findings a hand-back does not mention: a design stage that is reopened for one of them has to come back for the rest.
export async function designFindingsLeftOut({ root, planSetId, executionId, result }) {
  // A result without either field is refused by the hand-back format check.
  if (!result?.dependency_gap && !Array.isArray(result?.missing_contracts)) return '';
  const work = await openPlanWork({ root, planSetId, executionId });
  if (!work) return '';
  const said = [result.dependency_gap, result.summary, ...(Array.isArray(result.missing_contracts) ? result.missing_contracts : [])].join('\n');
  const named = (id) => new RegExp(`(?<![A-Za-z0-9_-])${id}(?![A-Za-z0-9_])`).test(said);
  const missing = withFindings(work.tickets, (finding) => !planOwned(finding)).map((item) => ({ ...item, findings: item.findings.filter((finding) => {
    if (finding.severity === 'minor') return false;
    const ids = [...new Set(`${finding.description ?? ''}\n${finding.evidence ?? ''}`.match(/\b(?:INV|EX|AS)-\d+\b/g) ?? [])];
    const rules = ids.filter((id) => !id.startsWith('AS-'));
    return !(rules.length ? rules : ids.length ? ids : [item.ticket]).some(named);
  }) })).filter((item) => item.findings.length);
  return ticketFindingLines(missing, 8000).lines.join('\n');
}

// Work that must be done before to-ticket hands a gap to a design stage: every structure finding, and, while plan-owned
// ticket findings are open, at least one plan document edited in this execution. '' when the hand-back may go on.
export async function workBeforeHandback({ root, planSetId, executionId }) {
  const work = await openPlanWork({ root, planSetId, executionId });
  if (!work) return '';
  const tickets = withFindings(work.tickets, planOwned);
  const changed = changedSinceBaseline(root, join(stageExecutionPaths(root, executionId).directory, 'document-baseline.json'));
  const edited = changed === null || changed.some((path) => path.startsWith(`docs/plans/${planSetId}/`));
  if (!work.structure.length && (!tickets.length || edited)) return '';
  return openPlanWorkText({ structure: work.structure, tickets: edited ? [] : tickets });
}
