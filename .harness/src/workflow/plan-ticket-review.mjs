// Per-ticket review of a plan set. The independent plan review reads one consolidated admission, which cannot carry every
// ticket in full; plan_ticket_reviewer helpers each review a few tickets against the requirements and the tactical design,
// and their results are kept per ticket so they carry across executions while a ticket and the design lines about it stay unchanged.
import { designRowsForTicket } from './design-refs.mjs';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { assertWorkspaceTarget } from '../eval/case-workspace.mjs';
import { sessionOutputPath } from './session-output.mjs';
import { normalizeQuoteText } from './design-consistency-sweep.mjs';
import { createdText, implementedTicketFacts } from './implemented-tickets.mjs';
import { committedText, ticketCarry } from './plan-ticket-carry.mjs';
import { documentLocations, locationsText, LOCATIONS_INSTRUCTION } from './id-locations.mjs';
import { LEGACY_TACTICAL_DESIGN_DOCUMENT, TACTICAL_DESIGN_DOCUMENT } from './worktree-stages.mjs';

export const PLAN_TICKET_SHARD_BYTES = 40000;
export const PLAN_TICKET_SHARD_TICKETS = 4;
export const MAX_TICKET_REVISE_STREAK = 3;
export const PLAN_TICKET_GUIDE = '.harness/internal-skills/plan-review/GUIDE.md';
const CITED_ID = /\b(?:BIZ|INV|EX|AC|AS)-\d+\b/g;
const BLOCKING = new Set(['blocker', 'major']);
const sha = (text) => createHash('sha256').update(text).digest('hex');
const byId = (a, b) => a.localeCompare(b, 'en', { numeric: true });
const ownKey = (planSetId, ticket) => `docs/plans/${planSetId}/${ticket}.md`;
// Results stored before opinions and revise_streak existed count as one opinion and, when revise, one edited version.
const opinionsOf = (result) => (Number.isInteger(result?.opinions) ? result.opinions : (['pass', 'revise'].includes(result?.verdict) ? 1 : 0));
const streakOf = (result) => (Number.isInteger(result?.revise_streak) ? result.revise_streak : (result?.verdict === 'revise' ? 1 : 0));
const blockingOf = (findings) => (Array.isArray(findings) ? findings : []).filter((f) => f && BLOCKING.has(f.severity));
// Blocking findings an earlier review gave this ticket: its own, or those an incomplete review in between carried over.
const earlierFindingsOf = (result) => blockingOf(result?.verdict === 'revise' ? result.findings : result?.previous_findings);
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
  const carry = ticketCarry({ root, current: (path) => readFile(join(root, path), 'utf8') });
  for (const plan of [...snapshot.plans].sort((a, b) => byId(a.id, b.id))) {
    const result = await readResult(root, snapshot.plan_set_id, plan.id);
    const inputs = ticketInputs(snapshot, plan.id);
    const current = result && sameMap(result.inputs, inputs);
    // Only a pass is carried over a design change: an open finding may be what the change settled.
    const carried = !current && result?.verdict === 'pass' ? await carry({ plan, recorded: result.inputs, inputs }).catch(() => null) : null;
    if (carried || (current && ['pass', 'revise'].includes(result.verdict))) reviewed.push({ ticket: plan.id, verdict: result.verdict, findings: result.findings ?? [], reviewer_id: result.reviewer_id ?? null, opinions: opinionsOf(result), revise_streak: streakOf(result), ...(carried ? { unrelated_changes: carried } : {}) });
    else { pending.push(plan.id); if (current && result.incomplete_count > 0) incomplete[plan.id] = result.incomplete_count; }
  }
  return { reviewed, pending, incomplete };
}

// Tickets whose current review is revise and that were edited fewer than MAX_TICKET_REVISE_STREAK times since; they block the full review.
export const openTicketFindings = (status) => status.reviewed.filter((item) => item.verdict === 'revise' && (item.revise_streak ?? 1) < MAX_TICKET_REVISE_STREAK);
const secondOpinionTickets = (status) => openTicketFindings(status).filter((item) => (item.opinions ?? 1) < 2).map((item) => item.ticket);
const clip = (value, max) => { const text = String(value ?? '').replace(/\s+/g, ' ').trim(); return text.length > max ? `${text.slice(0, max - 1)}…` : text; };

// Every ticket whose last review asked for a revision and that has not passed for its current inputs, pending ones included
// (their findings were given for an earlier version of the ticket or of a design document).
export async function unresolvedTicketFindings({ root, snapshot }) {
  const passed = new Set((await ticketReviewStatus({ root, snapshot })).reviewed.filter((item) => item.verdict === 'pass').map((item) => item.ticket));
  const unresolved = [];
  for (const plan of [...snapshot.plans].sort((a, b) => byId(a.id, b.id))) {
    const findings = passed.has(plan.id) ? [] : earlierFindingsOf(await readResult(root, snapshot.plan_set_id, plan.id));
    if (findings.length) unresolved.push({ ticket: plan.id, findings });
  }
  return unresolved;
}

// One text block per ticket within `maxChars` in total; `left` names the tickets that did not fit.
export function ticketFindingLines(open, maxChars) {
  const lines = []; const left = []; let used = 0;
  for (const item of open) {
    const findings = blockingOf(item.findings);
    const body = `- ${item.ticket}:\n${(findings.length ? findings : [{ severity: 'major', description: '(no blocking finding text stored)' }])
      .map((f) => `    [${f.severity}] ${clip(f.description, 500)}${f.evidence ? ` (evidence: ${clip(f.evidence, 300)})` : ''}`).join('\n')}`;
    if (used + body.length > maxChars && lines.length) left.push(item.ticket);
    else { lines.push(body); used += body.length; }
  }
  return { lines, left };
}

export function openTicketFindingsMessage(open, { root = null, planSetId = null, snapshot = null, maxChars = 6000 } = {}) {
  const { lines, left } = ticketFindingLines(open, maxChars);
  let where = '';
  if (left.length) {
    let path = planSetId ? resultRelative(planSetId, '<ticket>') : 'runtime/reviews/plan-<plan-set>-tickets/<ticket>.json';
    if (root && planSetId) { try { path = sessionOutputPath(root, resultRelative(planSetId, '<ticket>'), { create: false }); } catch { /* relative path stays */ } }
    where = `\nFindings of ${left.join(', ')} are left out here; read them in the stored results at ${path}.`;
  }
  const second = open.filter((item) => (item.opinions ?? 1) < 2).map((item) => item.ticket);
  return `Plan review is not started because ticket reviews returned revise with blocking findings; no review round was used. Open findings:\n${lines.join('\n')}${where}\n`
    + 'Edit the plan documents to fix the findings you own (an edited ticket alone is reviewed again). For a finding only a design document can settle, return blocked/DEPENDENCY_INCOMPLETE with the owning design stage. '
    + `If you believe a finding is wrong after checking the document it cites, leave that ticket unchanged${second.length ? `, fix the other tickets first, and when no ticket is pending start ${snapshot ? planTicketShards(snapshot, second).length : 1} plan_ticket_reviewer for one second opinion: Harness hands it the unchanged open tickets (allowed for: ${second.join(', ')})` : ' only if its text can be made clearer; every open ticket already has two opinions, so it must be edited'}. Then begin again.`;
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

const MAX_DIFF_BYTES = 12000;
// Changed lines between two ticket texts: the common head and tail are dropped, 2 lines of context are kept.
export function ticketDiff(before, after, maxBytes = MAX_DIFF_BYTES) {
  const a = before.split('\n'); const b = after.split('\n');
  let head = 0; while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0; while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  if (head === a.length && head === b.length) return '';
  const ctx = a.slice(Math.max(0, head - 2), head).map((l) => `  ${l}`);
  const out = [...ctx, ...a.slice(head, a.length - tail).map((l) => `- ${l}`), ...b.slice(head, b.length - tail).map((l) => `+ ${l}`),
    ...a.slice(a.length - tail, a.length - tail + 2).map((l) => `  ${l}`)].join('\n');
  return Buffer.byteLength(out) > maxBytes ? `${Buffer.from(out).subarray(0, maxBytes).toString('utf8')}\n(diff cut at ${maxBytes} bytes; read the ticket for the rest)` : out;
}

const NAME = /\b[A-Z][A-Za-z0-9]*(?:Service|Port|Gateway|Repository|Controller|Adapter|Handler|Policy|Factory|Client|Entity|Aggregate)\b(?:\.[a-z][A-Za-z0-9]*)?|\b[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+(?:\.[a-z][A-Za-z0-9]*)?\b/g;
const ENDPOINT = /\b(?:GET|POST|PUT|PATCH|DELETE)\s+\/[\w\-./{}:]*/g;
const sectionOf = (text, title) => new RegExp(`^##[ \\t]+${title}[^\\n]*\\n([\\s\\S]*?)(?=^##[ \\t]|(?![\\s\\S]))`, 'm').exec(text)?.[1] ?? '';
const MAX_OWNERS_PER_NAME = 8;
// Names, endpoints, owned paths and owned ids mapped to the tickets that name them, so a reviewer need not search the tickets.
export function ownersIndex(plans) {
  const maps = { paths: new Map(), names: new Map(), endpoints: new Map(), ids: new Map() };
  const add = (map, key, id) => { if (!map.has(key)) map.set(key, new Set()); map.get(key).add(id); };
  for (const plan of plans) {
    const body = String(plan.body ?? '');
    for (const line of sectionOf(body, '읽기 범위').split('\n')) {
      if (!/^\s*[-*]\s*(?:\*\*)?\s*소유/.test(line)) continue;
      const ticks = [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
      for (const t of ticks) for (const part of t.split(/[;,]/)) { const path = part.trim().replace(/^\.\//, ''); if (path) add(maps.paths, path, plan.id); }
    }
    for (const name of body.match(NAME) || []) add(maps.names, name, plan.id);
    for (const endpoint of body.match(ENDPOINT) || []) add(maps.endpoints, endpoint.replace(/\s+/g, ' '), plan.id);
    for (const id of sectionOf(body, '소유 규칙과 검증').match(/\b(?:AS|INV|EX|AC)-\d+\b/g) || []) add(maps.ids, id, plan.id);
  }
  const out = {};
  for (const [kind, map] of Object.entries(maps)) {
    out[kind] = Object.fromEntries([...map].filter(([, set]) => kind === 'ids' || set.size <= MAX_OWNERS_PER_NAME).sort(([x], [y]) => (x < y ? -1 : 1)).map(([key, set]) => [key, [...set].sort(byId)]));
  }
  return out;
}

export async function planTicketAssignment({ root, snapshot, shard }) {
  const shards = Array.isArray(shard) ? [shard] : null;
  const ids = shards ? shard : shard.ids;
  const number = shards ? 1 : shard.number;
  const count = shards ? 1 : shard.count;
  const tickets = snapshot.plans.filter((plan) => ids.includes(plan.id)).sort((a, b) => byId(a.id, b.id))
    .map((plan) => ({ id: plan.id, path: plan.path, content: plan.body }));
  for (const ticket of tickets) {
    const previous = await readResult(root, snapshot.plan_set_id, ticket.id);
    const earlier = earlierFindingsOf(previous);
    if (previous?.verdict === 'revise' && (previous.findings ?? []).length) {
      const plan = snapshot.plans.find((item) => item.id === ticket.id);
      const digest = previous.inputs?.[plan.path];
      const before = digest ? committedText(root, plan.path, digest) : null;
      ticket.follow_up = { diff: before === null ? null : ticketDiff(before, plan.body ?? '') };
    }
    if (earlier.length) ticket.earlier_findings = earlier.map((f) => ({ severity: f.severity, description: clip(f.description, 600), evidence: clip(f.evidence, 300) }));
  }
  for (const fact of implementedTicketFacts({ root, planSetId: snapshot.plan_set_id, ticketIds: tickets.map((t) => t.id) })) {
    const ticket = tickets.find((t) => t.id === fact.ticket);
    if (ticket) ticket.implemented = { commits: fact.commits, created: fact.created };
  }
  for (const ticket of tickets) {
    const rows = await designRowsForTicket({ root, planSetId: snapshot.plan_set_id, body: ticket.content });
    if (rows) ticket.design_rows = rows;
  }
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
  const tickets = assignment.tickets.map((ticket) => `--- ticket ${ticket.id} (${ticket.path}) ---\n${ticket.content}`
    + (ticket.implemented ? `\nAlready implemented in this workflow (commits ${ticket.implemented.commits.join(', ')}), which created: ${createdText(ticket.implemented.created)}. These files exist because of that implementation: check that the ticket describes them as existing code to keep or extend, and do not report their existence as a conflict.` : '')
    + (ticket.design_rows ? `\nDesign rows the ticket references in 설계 참조 (current design text, resolved by Harness): check that the references are the right ones for what the ticket implements; do not compare them with copies.\n${ticket.design_rows}` : '')
    + (ticket.earlier_findings?.length ? `\nEarlier blocking findings on ${ticket.id}, claims of another reviewer and not facts: check each against the current ticket and documents, report it again only if it still holds, with evidence${ticket.follow_up && ticket.follow_up.diff !== null ? "" : "; also do the normal review"}.\n${ticket.earlier_findings.map((f) => `  - [${f.severity}] ${f.description}${f.evidence ? ` (evidence: ${f.evidence})` : ''}`).join('\n')}` : '')).join('\n');
  const followUp = assignment.tickets.filter((ticket) => ticket.follow_up);
  const followText = followUp.length ? `Follow-up review of ${followUp.map((t) => t.id).join(', ')}. This is a follow-up review. Check whether each previous finding is resolved and review the changed lines and what they affect; do not re-review unchanged parts of the ticket unless a change makes them wrong.\n`
    + followUp.map((t) => (t.follow_up.diff === null ? `Ticket ${t.id}: the previous ticket text could not be recovered, so no diff is given.`
      : `Ticket ${t.id} changed since the previous review (- removed, + added):\n${t.follow_up.diff || '(no change in the ticket text; only the design documents may have changed)'}`)).join('\n') + '\n' : '';
  const ownersText = assignment.owners_path ? `To find which ticket owns or produces a path, name or endpoint, search ${assignment.owners_path} for that key (a JSON map of paths, names, endpoints and ids to ticket ids) with one Grep instead of searching the tickets.\n` : '';
  return `Harness assignment for this plan_ticket_reviewer (it completes the caller's prompt). Rules: ${assignment.guide}, section "Ticket review (plan_ticket_reviewer)".\n`
    + `Review only these tickets of plan set ${assignment.plan_set_id} (share ${assignment.shard} of ${assignment.shard_count}; other shares go to other reviewers); an identical copy is saved at ${path} for Harness: do not read it, everything is here.\n`
    + `Tickets (inline, drafts included):\n${tickets}\n`
    + followText + ownersText
    + `Ids cited by these tickets: ${JSON.stringify(assignment.ids)}.\n`
    + (assignment.locations.length ? `${LOCATIONS_INSTRUCTION}\n${locationsText(assignment.locations)}\n` : '')
    + (assignment.decision_documents.length ? `Other design documents, to consult only where a ticket depends on them: ${JSON.stringify(assignment.decision_documents)}\n` : '')
    + 'Return only one JSON object {"verdict":"pass"|"revise"|"incomplete","findings":[{"ticket","severity","description","evidence"}]} with no markdown fence or prose. '
    + 'When the approved documents (requirements, tactical design, technology/ui/api/data) disagree with each other on what a ticket needs, also when the referenced design rows of a ticket disagree with another document, add `"design_statements":[{"path","quote"},{"path","quote"}]` to that finding with the disagreeing sentences copied verbatim: Harness then gives it to the design stage. Report every such disagreement you see for the tickets in this pass. '
    + 'Every finding names its `ticket` (one of the tickets above). Use `incomplete` only when you could not read what the review needs; never report "could not review" as a finding.';
}

// SubagentStart of a plan_ticket_reviewer: claims a shard and writes its assignment. Returns the fields for the hook record.
export async function startPlanTicketReview({ root, session, executionId, planSetId, agentId, snapshotPlanSet }) {
  const snapshot = await snapshotPlanSet({ root, planSetId, executionId });
  const status = await ticketReviewStatus({ root, snapshot });
  const second = status.pending.length ? [] : secondOpinionTickets(status);
  const pending = status.pending.length ? status.pending : (second.length ? second : snapshot.plans.map((plan) => plan.id));
  const shards = planTicketShards(snapshot, pending);
  // A second opinion has the same ids and inputs as the first review, so it needs its own claim directory.
  const key = `${planTicketKey(snapshot, pending)}${second.length ? '-second' : ''}`;
  const number = await claimPlanTicketShard({ session, executionId, agentId, shards, key, stillPending: second.length ? second : status.pending });
  const assignment = await planTicketAssignment({ root, snapshot, shard: { ids: shards[number - 1], number, count: shards.length } });
  const relative = `runtime/executions/${executionId}/plan-ticket-review-${number}.json`;
  const ownersRelative = `runtime/executions/${executionId}/plan-ticket-owners.json`;
  await assertWorkspaceTarget(session, ownersRelative);
  const ownersText = `${JSON.stringify(ownersIndex(snapshot.plans), null, 1)}\n`;
  if (await readFile(join(session, ownersRelative), 'utf8').catch(() => null) !== ownersText) await mkdir(join(session, dirname(ownersRelative)), { recursive: true }).then(() => writeFile(join(session, ownersRelative), ownersText, { mode: 0o600 }));
  assignment.owners_path = join(session, ownersRelative);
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
// The approved documents a ticket is copied from, with the stage that owns each.
async function designStatementTexts(root, planSetId) {
  const owners = { [`docs/specs/${planSetId}/requirements.md`]: 'requirements', [`docs/specs/${planSetId}/${TACTICAL_DESIGN_DOCUMENT}`]: 'tactical-design', ...Object.fromEntries(['technology', 'ui', 'api', 'data'].map((name) => [`docs/implementation/${planSetId}/${name}.md`, `tactical-${name}`])) };
  return Object.fromEntries(await Promise.all(Object.entries(owners).map(async ([path, owner]) => [path, { owner, text: normalizeQuoteText(await readFile(join(root, path), 'utf8').catch(() => '')) }])));
}

// `design_statements` quotes places of the approved documents that disagree with each other. When two different quotes are really
// there, no ticket text can settle the finding, whatever stage the reviewer wrote: the most upstream quoted design document owns it.
export function ownedFinding(finding, texts) {
  const { design_statements: statements, owner_stage: _claimed, ...rest } = finding;
  if (!Array.isArray(statements)) return finding;
  const placed = statements.map((item) => {
    const quote = normalizeQuoteText(item?.quote ?? '');
    const path = quote.length >= 8 && [item?.path, ...Object.keys(texts)].find((candidate) => texts[candidate]?.text.includes(quote));
    return path ? { path, quote } : null;
  }).filter(Boolean);
  const owners = placed.map((item) => texts[item.path].owner).filter((owner) => owner !== 'requirements');
  if (new Set(placed.map((item) => item.quote)).size < 2 || !owners.length) return rest;
  return { ...rest, owner_stage: Object.values(texts).map((item) => item.owner).find((owner) => owners.includes(owner)), design_statements: placed };
}

export async function recordPlanTicketReview({ root, planSetId, executionId, start, resultText, agentId }) {
  const parsed = parseJson(resultText);
  const tickets = Array.isArray(start?.tickets) ? start.tickets : [];
  const recorded_at = new Date().toISOString();
  const valid = parsed && typeof parsed === 'object' && ['pass', 'revise'].includes(parsed.verdict) && Array.isArray(parsed.findings);
  const designTexts = valid ? await designStatementTexts(root, planSetId) : {};
  for (const ticket of tickets) {
    const inputs = start.ticket_inputs?.[ticket] ?? {};
    const existing = await readResult(root, planSetId, ticket);
    const key = ownKey(planSetId, ticket);
    const existingValid = ['pass', 'revise'].includes(existing?.verdict);
    const previousSha = existingValid ? existing.inputs?.[key] : existing?.streak_ticket_sha;
    const carriedFindings = earlierFindingsOf(existing);
    const carriedSha = existing?.verdict === 'revise' ? existing.inputs?.[key] : existing?.previous_findings_ticket_sha;
    if (!valid) {
      if (existing && sameMap(existing.inputs, inputs) && ['pass', 'revise'].includes(existing.verdict)) continue;
      const count = existing && sameMap(existing.inputs, inputs) ? (existing.incomplete_count || 0) + 1 : 1;
      await writeResult(root, planSetId, ticket, {
        ticket, inputs, verdict: 'incomplete', findings: [], reviewer_id: agentId, execution_id: executionId, recorded_at, incomplete_count: count,
        opinions: 0, revise_streak: streakOf(existing), streak_ticket_sha: previousSha ?? null,
        previous_findings: carriedFindings, previous_findings_ticket_sha: carriedFindings.length ? (carriedSha ?? null) : null,
      });
      continue;
    }
    // Two reviewers already asked for a revision of exactly this version: only an edit reopens the question, not a third reviewer.
    if (existing?.verdict === 'revise' && opinionsOf(existing) >= 2 && sameMap(existing.inputs, inputs)) continue;
    const known = new Set(tickets);
    const findings = parsed.findings.filter((f) => f && typeof f === 'object' && (f.ticket === ticket || !known.has(f.ticket))).map((f) => ownedFinding(f, designTexts));
    const verdict = findings.some((f) => BLOCKING.has(f.severity)) ? 'revise' : 'pass';
    const sameInputs = existingValid && sameMap(existing.inputs, inputs);
    const opinions = sameInputs && existing.reviewer_id !== agentId ? opinionsOf(existing) + 1 : (sameInputs ? opinionsOf(existing) : 1);
    const before = streakOf(existing);
    const revise_streak = verdict === 'pass' ? 0 : (inputs[key] !== previousSha ? before + 1 : Math.max(before, 1));
    await writeResult(root, planSetId, ticket, { ticket, inputs, verdict, findings, reviewer_id: agentId, execution_id: executionId, recorded_at, incomplete_count: 0, opinions, revise_streak, streak_ticket_sha: inputs[key] ?? null });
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
