// Per-ticket review of a plan set. The independent plan review reads one consolidated admission, which cannot carry every
// ticket in full; plan_ticket_reviewer helpers each review a few tickets against the requirements and the tactical design,
// and their results are kept per ticket so they carry across executions while a ticket and the design stay unchanged.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assertWorkspaceTarget } from '../eval/case-workspace.mjs';
import { sessionOutputPath } from './session-output.mjs';
import { documentLocations, locationsText, LOCATIONS_INSTRUCTION } from './id-locations.mjs';
import { LEGACY_TACTICAL_DESIGN_DOCUMENT, TACTICAL_DESIGN_DOCUMENT } from './worktree-stages.mjs';

export const PLAN_TICKET_SHARD_BYTES = 40000;
export const PLAN_TICKET_SHARD_TICKETS = 4;
export const PLAN_TICKET_GUIDE = '.harness/internal-skills/plan-review/GUIDE.md';
const CITED_ID = /\b(?:BIZ|INV|EX|AC|AS)-\d+\b/g;
const BLOCKING = new Set(['blocker', 'major']);
const sha = (text) => createHash('sha256').update(text).digest('hex');
const byId = (a, b) => a.localeCompare(b, 'en', { numeric: true });
const resultRelative = (planSetId, ticket) => `runtime/reviews/plan-${planSetId}-tickets/${ticket}.json`;

// The tactical flow's plan sets are the ones whose tickets are reviewed one by one.
export const requiresTicketReviews = (snapshot) => [TACTICAL_DESIGN_DOCUMENT, LEGACY_TACTICAL_DESIGN_DOCUMENT]
  .some((name) => snapshot.design_paths.includes(`docs/specs/${snapshot.plan_set_id}/${name}`));

// Hashes a ticket review depends on: the ticket itself plus every input of the snapshot that is neither a ticket nor plans.md.
export function ticketInputs(snapshot, ticketId) {
  const plan = snapshot.plans.find((item) => item.id === ticketId);
  const own = new Set([`${snapshot.base}/plans.md`, ...snapshot.plans.map((item) => item.path)]);
  const inputs = { [plan.path]: plan.sha256 };
  for (const [path, digest] of Object.entries(snapshot.inputs)) if (!own.has(path)) inputs[path] = digest;
  return Object.fromEntries(Object.entries(inputs).sort(([a], [b]) => (a < b ? -1 : 1)));
}
const sameMap = (a, b) => JSON.stringify(Object.entries(a || {}).sort()) === JSON.stringify(Object.entries(b || {}).sort());

async function readResult(root, planSetId, ticket) {
  try {
    const path = sessionOutputPath(root, resultRelative(planSetId, ticket), { create: false });
    const value = JSON.parse(await readFile(path, 'utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch { return null; }
}

export async function ticketReviewStatus({ root, snapshot }) {
  const reviewed = []; const pending = []; const incomplete = {};
  for (const plan of [...snapshot.plans].sort((a, b) => byId(a.id, b.id))) {
    const result = await readResult(root, snapshot.plan_set_id, plan.id);
    const current = result && sameMap(result.inputs, ticketInputs(snapshot, plan.id));
    if (current && ['pass', 'revise'].includes(result.verdict)) reviewed.push({ ticket: plan.id, verdict: result.verdict, findings: result.findings ?? [], reviewer_id: result.reviewer_id ?? null });
    else { pending.push(plan.id); if (current && result.incomplete_count > 0) incomplete[plan.id] = result.incomplete_count; }
  }
  return { reviewed, pending, incomplete };
}

// Tickets in id order, packed while the shard's ticket bodies stay within the byte and ticket limits; a larger ticket is alone.
export function planTicketShards(snapshot, pending) {
  const wanted = new Set(pending);
  const plans = snapshot.plans.filter((plan) => wanted.has(plan.id)).sort((a, b) => byId(a.id, b.id));
  const shards = []; let bytes = 0;
  for (const plan of plans) {
    const size = Buffer.byteLength(plan.body ?? '');
    const last = shards.at(-1);
    if (last && last.length < PLAN_TICKET_SHARD_TICKETS && bytes + size <= PLAN_TICKET_SHARD_BYTES) { last.push(plan.id); bytes += size; }
    else { shards.push([plan.id]); bytes = size; }
  }
  return shards;
}

export const planTicketKey = (snapshot, pending) => sha(JSON.stringify(pending.map((id) => [id, ticketInputs(snapshot, id)]))).slice(0, 16);

// Parallel helpers get distinct shards through exclusive-create claim files. When every shard is claimed, the first shard whose
// tickets are still pending (`stillPending`, default: all) is handed out again.
export async function claimPlanTicketShard({ session, executionId, agentId, shards, key, stillPending = null }) {
  const dir = join(session, 'runtime/executions', executionId, 'plan-ticket-shards', key);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (let n = 1; n <= shards.length; n += 1) {
    try { await writeFile(join(dir, `shard-${n}.json`), JSON.stringify({ agent_id: agentId }), { flag: 'wx', mode: 0o600 }); return n; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const open = stillPending && new Set(stillPending);
  const again = shards.findIndex((ids) => !open || ids.some((id) => open.has(id)));
  return (again < 0 ? 0 : again) + 1;
}

export async function planTicketAssignment({ root, snapshot, shard }) {
  const shards = Array.isArray(shard) ? [shard] : null;
  const ids = shards ? shard : shard.ids;
  const number = shards ? 1 : shard.number;
  const count = shards ? 1 : shard.count;
  const tickets = snapshot.plans.filter((plan) => ids.includes(plan.id)).sort((a, b) => byId(a.id, b.id))
    .map((plan) => ({ id: plan.id, path: plan.path, content: plan.body }));
  const cited = [...new Set(tickets.flatMap((ticket) => ticket.content.match(CITED_ID) || []))].sort(byId);
  const base = `docs/specs/${snapshot.plan_set_id}`;
  const tactical = snapshot.design_paths.find((path) => [TACTICAL_DESIGN_DOCUMENT, LEGACY_TACTICAL_DESIGN_DOCUMENT].some((name) => path === `${base}/${name}`));
  const documents = {};
  for (const path of [`${base}/requirements.md`, tactical]) if (path && snapshot.design_paths.includes(path)) documents[path] = join(root, path);
  const locations = await documentLocations({ documents, ids: cited });
  const decision_documents = snapshot.design_paths.filter((path) => !documents[path]);
  return { plan_set_id: snapshot.plan_set_id, shard: number, shard_count: count, tickets, ids: cited, locations, decision_documents, guide: PLAN_TICKET_GUIDE };
}

export function planTicketAssignmentText(assignment, path) {
  const tickets = assignment.tickets.map((ticket) => `--- ticket ${ticket.id} (${ticket.path}) ---\n${ticket.content}`).join('\n');
  return `Harness assignment for this plan_ticket_reviewer (it completes the caller's prompt). Rules: ${assignment.guide}, section "Ticket review (plan_ticket_reviewer)".\n`
    + `Review only these tickets of plan set ${assignment.plan_set_id} (share ${assignment.shard} of ${assignment.shard_count}; other shares go to other reviewers); the full assignment is also saved at ${path}.\n`
    + `Tickets (inline, drafts included):\n${tickets}\n`
    + `Ids cited by these tickets: ${JSON.stringify(assignment.ids)}.\n`
    + (assignment.locations.length ? `${LOCATIONS_INSTRUCTION}\n${locationsText(assignment.locations)}\n` : '')
    + (assignment.decision_documents.length ? `Other design documents, to consult only where a ticket depends on them: ${JSON.stringify(assignment.decision_documents)}\n` : '')
    + 'Return only one JSON object {"verdict":"pass"|"revise"|"incomplete","findings":[{"ticket","severity","description","evidence"}]} with no markdown fence or prose. '
    + 'Every finding names its `ticket` (one of the tickets above). Use `incomplete` only when you could not read what the review needs; never report "could not review" as a finding.';
}

// SubagentStart of a plan_ticket_reviewer: claims a shard and writes its assignment. Returns the fields for the hook record.
export async function startPlanTicketReview({ root, session, executionId, planSetId, agentId, snapshotPlanSet }) {
  const snapshot = await snapshotPlanSet({ root, planSetId, executionId });
  const status = await ticketReviewStatus({ root, snapshot });
  const pending = status.pending.length ? status.pending : snapshot.plans.map((plan) => plan.id);
  const shards = planTicketShards(snapshot, pending);
  const key = planTicketKey(snapshot, pending);
  const number = await claimPlanTicketShard({ session, executionId, agentId, shards, key, stillPending: status.pending });
  const assignment = await planTicketAssignment({ root, snapshot, shard: { ids: shards[number - 1], number, count: shards.length } });
  const relative = `runtime/executions/${executionId}/plan-ticket-review-${number}.json`;
  await assertWorkspaceTarget(session, relative);
  await writeFile(join(session, relative), `${JSON.stringify(assignment, null, 2)}\n`, { mode: 0o600 });
  return {
    fields: { plan_ticket_shard: number, plan_ticket_shard_count: shards.length, tickets: shards[number - 1], ticket_inputs: Object.fromEntries(shards[number - 1].map((id) => [id, ticketInputs(snapshot, id)])) },
    context: planTicketAssignmentText(assignment, join(session, relative)),
  };
}

const parseJson = (text) => { const body = String(text ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''); try { return JSON.parse(body); } catch { return null; } };

async function writeResult(root, planSetId, ticket, value) {
  const relative = resultRelative(planSetId, ticket);
  await writeFile(sessionOutputPath(root, relative), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

// SubagentStop of a plan_ticket_reviewer. `start` is its SubagentStart record. Returns whether valid ticket results were recorded.
export async function recordPlanTicketReview({ root, planSetId, executionId, start, resultText, agentId }) {
  const parsed = parseJson(resultText);
  const tickets = Array.isArray(start?.tickets) ? start.tickets : [];
  const recorded_at = new Date().toISOString();
  const valid = parsed && typeof parsed === 'object' && ['pass', 'revise'].includes(parsed.verdict) && Array.isArray(parsed.findings);
  for (const ticket of tickets) {
    const inputs = start.ticket_inputs?.[ticket] ?? {};
    if (!valid) {
      const existing = await readResult(root, planSetId, ticket);
      if (existing && sameMap(existing.inputs, inputs) && ['pass', 'revise'].includes(existing.verdict)) continue;
      const count = existing && sameMap(existing.inputs, inputs) ? (existing.incomplete_count || 0) + 1 : 1;
      await writeResult(root, planSetId, ticket, { ticket, inputs, verdict: 'incomplete', findings: [], reviewer_id: agentId, execution_id: executionId, recorded_at, incomplete_count: count });
      continue;
    }
    const known = new Set(tickets);
    const findings = parsed.findings.filter((f) => f && typeof f === 'object' && (f.ticket === ticket || !known.has(f.ticket)));
    const verdict = findings.some((f) => BLOCKING.has(f.severity)) ? 'revise' : 'pass';
    await writeResult(root, planSetId, ticket, { ticket, inputs, verdict, findings, reviewer_id: agentId, execution_id: executionId, recorded_at, incomplete_count: 0 });
  }
  return Boolean(valid && tickets.length);
}

export function pendingTicketsMessage(status, count) {
  const stuck = status.pending.filter((id) => (status.incomplete?.[id] ?? 0) >= 2);
  const reviewed = status.reviewed.map((r) => r.ticket);
  return `Plan review needs a ticket review of every ticket first; no review round was used. Start ${count} plan_ticket_reviewer helpers in parallel now (Harness hands each its tickets; already reviewed for unchanged inputs: ${reviewed.length ? reviewed.join(', ') : 'none'}), wait for all of them, then begin again. Pending tickets: ${status.pending.join(', ')}.`
    + (stuck.length ? ` The reviewers of ${stuck.join(', ')} could not finish twice; split or shorten ${stuck.length > 1 ? 'those tickets' : 'that ticket'}.` : '');
}

export async function assertTicketReviews({ root, snapshot }) {
  const status = await ticketReviewStatus({ root, snapshot });
  if (status.pending.length) throw new Error(pendingTicketsMessage(status, planTicketShards(snapshot, status.pending).length));
  return status;
}
