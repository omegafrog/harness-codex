// E2E addendum: a plan set implemented before the final-E2E rule gets e2e-scenarios.json and one `e2e` ticket without
// touching the existing tickets. A runner-owned marker (never edited by a worker) switches to-ticket, plan review,
// publication and the approval chain into addendum mode.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { E2E_TICKET_ID, e2eScenariosPath } from './e2e-scenarios.mjs';
import { e2eContractFindings } from './plan-review.mjs';
import { gateError } from './gate-error.mjs';
import { writeProjectedState } from './state-projection.mjs';

export const ADDENDUM_MARKER = '.io/runtime/orchestrator/e2e-addendum.json';
export const E2E_ADDENDUM_REASON = 'e2e_addendum';
const readJson = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };

export const readAddendum = (root) => readJson(join(root, ADDENDUM_MARKER));
export const addendumActive = (root, planSetId = null) => { const m = readAddendum(root); return Boolean(m && (!planSetId || m.plan_set_id === planSetId)); };
export const clearAddendum = (root) => rmSync(join(root, ADDENDUM_MARKER), { force: true });

// Due: an approved last ticket (or a completed workflow) with every ticket done and no scenarios file yet.
export function addendumDue({ root, state, planSetId, nextReady = () => '' }) {
  if (!planSetId || addendumActive(root) || existsSync(join(root, e2eScenariosPath(planSetId)))) return false;
  const tickets = readJson(join(root, `docs/plans/${planSetId}/tickets.json`));
  if (!tickets?.tickets?.length || tickets.tickets.some((t) => t.id === E2E_TICKET_ID)) return false;
  const toTicket = state?.stages?.['to-ticket'];
  if (toTicket?.publication?.status !== 'completed') return false;
  return state?.status === 'completed' || nextReady(root, planSetId) === '';
}

const sha = (text) => createHash('sha256').update(text).digest('hex');
const ticketDocNames = (root, dir) => { try { return readdirSync(join(root, dir)).filter((n) => /\.md$/.test(n) && n !== 'plans.md').sort(); } catch { return []; } };
// Snapshot taken at reopen time: plan documents are usually gitignored, so git cannot be the baseline.
export function ticketSnapshot({ root, planSetId, tickets = readJson(join(root, `docs/plans/${planSetId}/tickets.json`)) }) {
  const dir = `docs/plans/${planSetId}`;
  return {
    entries: Object.fromEntries((tickets?.tickets ?? []).map((t) => [t.id, sha(JSON.stringify(t))])),
    docs: Object.fromEntries(ticketDocNames(root, dir).map((n) => [`${dir}/${n}`, sha(readFileSync(join(root, dir, n)))])),
  };
}

const gitOut = (root, args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// Reopens through the state event log (never a direct state.json edit) and records the marker with the base commit.
export async function reopenForAddendum({ root, planSetId, now = new Date().toISOString() }) {
  const tickets = readJson(join(root, `docs/plans/${planSetId}/tickets.json`));
  const marker = { plan_set_id: planSetId, base_ref: gitOut(root, ['rev-parse', 'HEAD']).trim(), existing_ticket_ids: tickets.tickets.map((t) => t.id), snapshot: ticketSnapshot({ root, planSetId, tickets }), retries: 0, reopened_at: now };
  mkdirSync(dirname(join(root, ADDENDUM_MARKER)), { recursive: true });
  writeFileSync(join(root, ADDENDUM_MARKER), `${JSON.stringify(marker, null, 2)}\n`);
  let written = false;
  for (const name of ['workflow.json', 'state.json']) {
    const file = join(root, '.io/runtime/orchestrator', name);
    const raw = readJson(file);
    const state = raw?.state || raw;
    const entry = state?.stages?.['to-ticket'];
    if (!entry) continue;
    state.status = 'running'; state.current_stage = 'to-ticket';
    state.stages['to-ticket'] = { ...entry, publication: { ...entry.publication, addendum: { status: 'pending', plan_set_id: planSetId, base_ref: marker.base_ref } } };
    await writeProjectedState(file, raw, { reason: E2E_ADDENDUM_REASON });
    written = true;
  }
  if (!written) { clearAddendum(root); throw new Error('No orchestrator state with a to-ticket entry was found'); }
  return marker;
}

export const addendumFeedback = (planSetId) => `E2E addendum for plan set ${planSetId}: write only docs/plans/${planSetId}/e2e-scenarios.json and the \`e2e\` ticket (plan doc, tickets.json entry, plans.md row). Do not change any existing ticket document or tickets.json entry.`;

// Existing ticket documents and tickets.json entries must equal the reopen-time snapshot; only the `e2e` entry/document is new.
// A marker without a snapshot (older version) falls back to the current ids: no existing id removed, at most one added `e2e`.
export function existingTicketsUnchanged({ root, planSetId, marker = readAddendum(root) }) {
  const errors = [], dir = `docs/plans/${planSetId}`, path = `${dir}/tickets.json`;
  const after = readJson(join(root, path));
  const ids = (after?.tickets ?? []).map((t) => t.id);
  const before = marker?.snapshot;
  const existing = before ? Object.keys(before.entries) : marker?.existing_ticket_ids ?? [];
  for (const id of existing) if (!ids.includes(id)) errors.push(`${path} entry ${id} was removed`);
  const added = ids.filter((id) => !existing.includes(id));
  if (added.some((id) => id !== E2E_TICKET_ID) || added.length > 1) errors.push(`${path} adds tickets other than one ${E2E_TICKET_ID}: ${added.filter((id) => id !== E2E_TICKET_ID).join(', ')}`);
  if (!before) return errors;
  for (const t of after?.tickets ?? []) if (before.entries[t.id] !== undefined && before.entries[t.id] !== sha(JSON.stringify(t))) errors.push(`${path} entry ${t.id} changed`);
  for (const [file, hash] of Object.entries(before.docs)) {
    if (!existsSync(join(root, file))) errors.push(`${file} was removed`);
    else if (sha(readFileSync(join(root, file))) !== hash) errors.push(`${file} differs from the snapshot taken when the addendum was reopened`);
  }
  return errors;
}

// Gate used by the to-ticket stage finish: null outside addendum mode.
export function addendumGate({ root, planSetId }) {
  const marker = readAddendum(root);
  if (!marker || marker.plan_set_id !== planSetId) return null;
  const path = `docs/plans/${planSetId}/tickets.json`;
  let errors;
  try { errors = existingTicketsUnchanged({ root, planSetId, marker }); } catch (error) { errors = [`cannot compare with the addendum snapshot: ${error.message}`]; }
  return { ok: !errors.length, stage: 'to-ticket', errors: errors.map((why) => gateError({ code: 'E2E_ADDENDUM_EXISTING_CHANGED', path, why, fix: `Restore the existing ticket documents and tickets.json entries to their state when the addendum was reopened; change only e2e-scenarios.json and the e2e ticket.` })) };
}

// Scoped plan review: only e2e-scenarios.json, the `e2e` ticket and coverage; unchanged tickets carry their earlier pass.
export async function addendumScopedReview({ root, planSetId }) {
  const marker = readAddendum(root);
  if (!marker || marker.plan_set_id !== planSetId) return null;
  const tickets = readJson(join(root, `docs/plans/${planSetId}/tickets.json`)) ?? { tickets: [] };
  const findings = await e2eContractFindings({ root, planSetId, tickets });
  try { findings.push(...existingTicketsUnchanged({ root, planSetId, marker })); } catch (error) { findings.push(error.message); }
  return { status: findings.length ? 'blocked' : 'pass', reason: findings.length ? findings.join('; ') : 'e2e_addendum_review_current', violations: findings, carried: marker.existing_ticket_ids };
}

export const ADDENDUM_MAX_RETRIES = 2;
// A failed addendum to-ticket may be relaunched (bounded, counted in the marker) as the addendum to-ticket.
export function isAddendumRetry({ root, state, stageId }) {
  const marker = readAddendum(root), entry = state?.stages?.['to-ticket'];
  return stageId === 'to-ticket' && Boolean(marker?.plan_set_id) && entry?.status === 'failed' && entry.code === 'EXECUTION_ERROR' && (marker.retries ?? 0) <= ADDENDUM_MAX_RETRIES;
}
export const addendumRetriesLeft = (root) => ADDENDUM_MAX_RETRIES - (readAddendum(root)?.retries ?? 0);
export function countAddendumRetry(root) { const m = readAddendum(root); if (m) writeFileSync(join(root, ADDENDUM_MARKER), `${JSON.stringify({ ...m, retries: (m.retries ?? 0) + 1 }, null, 2)}\n`); }

// Gate of the runner-owned `--e2e-addendum true` launch: only to-ticket, only while this plan set's marker exists, only on a
// completed to-ticket result that predates the marker, and never together with answers, feedback, revisions or restarts.
export async function addendumLaunchAllowed({ root, state, stageId, feedback = null, answer = null, restart = false, userRevision = false, reopenFor = null, planId = null }) {
  const retry = isAddendumRetry({ root, state, stageId });
  const marker = readAddendum(root);
  const entry = state?.stages?.['to-ticket'];
  const refuse = (why) => { throw new Error(`E2E addendum launch refused: ${why}`); };
  if (stageId !== 'to-ticket') refuse('it applies only to to-ticket');
  if (retry) {
    if (answer !== null || restart || userRevision || reopenFor !== null || planId !== null) refuse('a retry takes no answer, revision, restart, reopen or plan');
    return true;
  }
  if (feedback !== null || answer !== null || restart || userRevision || reopenFor !== null || planId !== null) refuse('it takes no feedback, answer, revision, restart, reopen or plan');
  if (!marker?.plan_set_id) refuse('no addendum marker exists');
  if (entry?.status !== 'completed' || entry.code !== 'OK' || !entry.result_ref) refuse('to-ticket is not completed');
  if (entry.finished_at && marker.reopened_at && Date.parse(entry.finished_at) > Date.parse(marker.reopened_at)) refuse('to-ticket already ran for this addendum');
  return true;
}

// The stuck state after reopenForAddendum: marker active, running at to-ticket, its completed result older than the marker.
export function addendumResumable({ root, state }) {
  const marker = readAddendum(root);
  const entry = state?.stages?.['to-ticket'];
  if (!marker?.plan_set_id || state?.status !== 'running' || state.current_stage !== 'to-ticket') return false;
  if (entry?.status !== 'completed' || entry.code !== 'OK' || !entry.result_ref) return false;
  if (existsSync(join(root, e2eScenariosPath(marker.plan_set_id)))) return false;
  return !(entry.finished_at && marker.reopened_at && Date.parse(entry.finished_at) > Date.parse(marker.reopened_at));
}
