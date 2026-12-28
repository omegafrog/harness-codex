import { readFile, writeFile, rm } from 'node:fs/promises';
import { readStageDocument } from './stage-documents.mjs';
import { sessionOutputPath } from './session-output.mjs';
import { liveReviewerEvents, reviewerFreshness, reviewerSnapshotNote, executionFrontendBriefFiles } from './tactical-contract-review.mjs';
import { canonicalStageId } from './worktree-stages.mjs';

// Read-only sweep over the frozen design documents. The reviewer lists places where two design statements disagree, cite the
// wrong place, or fail to carry a recorded decision. The runner accepts a conflict only when every quoted sentence appears
// verbatim (whitespace-normalized) in the named document, so a reviewer cannot invent a finding.

export const DESIGN_OWNER_STAGES = Object.freeze(['requirements', 'domain-model', 'aggregate-design', 'application-service', 'context-boundary', 'tactical-design', 'tactical-technology', 'tactical-ui', 'tactical-api', 'tactical-data', 'interface']);
export const CONFLICT_KINDS = Object.freeze(['contradiction', 'wrong_citation', 'decision_not_propagated']);
export const MAX_SWEEP_ROUNDS = 2;
const CONFLICT_KEYS = ['id', 'kind', 'statements', 'recorded_decision', 'user_decision_needed', 'options'];
const STATEMENT_KEYS = ['path', 'owner_stage', 'ref', 'quote'];
const OPTION_KEYS = ['label', 'effect'];
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DESIGN_PATH = /^(?:docs\/(?:specs|implementation)\/[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._/-]*\.md|CONTEXT(?:-MAP)?\.md)$/;
const sameKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const nonEmpty = (value) => typeof value === 'string' && value.trim().length > 0;

const ownerOf = (stage) => stage === 'requirements-fix' ? 'requirements' : stage;

export const normalizeQuoteText = (text) => String(text).replace(/\s+/g, ' ').trim();

// A conflict is undecided when the reviewer asks for a user choice or records no decision to apply.
export const isUndecided = (conflict) => conflict.user_decision_needed === true || !nonEmpty(conflict.recorded_decision);

// Shape check for one conflict. Returns a reason string when malformed, or null when well formed.
export function conflictShapeProblem(conflict) {
  // `owner_stage` and `duty` name whose duty is unfulfilled; replies recorded before them have neither.
  const { owner_stage: _owner, duty: _duty, ...core } = conflict && typeof conflict === 'object' ? conflict : {};
  if (!sameKeys(core, CONFLICT_KEYS)) return 'MALFORMED';
  if (!nonEmpty(conflict.id) || !CONFLICT_KINDS.includes(conflict.kind)) return 'MALFORMED';
  if (typeof conflict.user_decision_needed !== 'boolean') return 'MALFORMED';
  if (conflict.recorded_decision !== null && typeof conflict.recorded_decision !== 'string') return 'MALFORMED';
  if (!Array.isArray(conflict.options) || conflict.options.some((option) => !sameKeys(option, OPTION_KEYS) || !nonEmpty(option.label) || !nonEmpty(option.effect))) return 'MALFORMED';
  if (!Array.isArray(conflict.statements) || conflict.statements.length === 0) return 'MALFORMED';
  if (conflict.statements.some((statement) => !sameKeys(statement, STATEMENT_KEYS) || !nonEmpty(statement.quote) || !nonEmpty(statement.ref))) return 'MALFORMED';
  return null;
}

// Whole-output check. Anything other than { conflicts: [...] } is refused and the sweep is treated as invalid.
export function parseSweepOutput(raw) {
  let output;
  try { output = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return { ok: false, reason: 'INVALID', message: 'The design consistency reviewer returned invalid JSON; run it again.' }; }
  if (!sameKeys(output, ['conflicts']) || !Array.isArray(output.conflicts)) return { ok: false, reason: 'INVALID', message: 'The design consistency reviewer must return exactly { "conflicts": [...] }; run it again.' };
  return { ok: true, conflicts: output.conflicts };
}

// Keep only conflicts whose statements are real: a known owner stage, a design document path, and every quote present
// verbatim in that document. `documents` maps a path to its text (or null when the document does not exist).
export function verifyConflicts(conflicts, documents, { ownerStages = DESIGN_OWNER_STAGES, briefPaths = [] } = {}) {
  const kept = [];
  const dropped = [];
  for (const conflict of conflicts) {
    const shape = conflictShapeProblem(conflict);
    if (shape) { dropped.push({ id: conflict?.id ?? null, reason: shape }); continue; }
    const problem = conflict.statements.map((statement) => {
      if (!ownerStages.includes(ownerOf(statement.owner_stage))) return 'UNKNOWN_OWNER_STAGE';
      if (!briefPaths.includes(statement.path) && (!DESIGN_PATH.test(statement.path) || statement.path.includes('..'))) return 'PATH_NOT_DESIGN_DOCUMENT';
      const text = documents[statement.path];
      if (typeof text !== 'string') return 'DOCUMENT_MISSING';
      if (!normalizeQuoteText(text).includes(normalizeQuoteText(statement.quote))) return 'QUOTE_NOT_FOUND';
      return null;
    }).find(Boolean);
    if (problem) dropped.push({ id: conflict.id, reason: problem }); else kept.push(conflict);
  }
  return { conflicts: kept, dropped };
}

// Decision after verification. Undecided conflicts and a second round with conflicts both go to the user as one batch.
// Recorded decisions in round one become one batched revision that the owner stages apply together.
export function decideSweep({ conflicts, rounds }) {
  if (conflicts.length === 0) return { decision: 'pass' };
  if (conflicts.some(isUndecided) || rounds >= MAX_SWEEP_ROUNDS) return { decision: 'user_decision' };
  return { decision: 'revise' };
}

const STATE_PATH = 'runtime/orchestrator/design-sweep.json';

export async function readSweepRounds(root) {
  const text = await readFile(sessionOutputPath(root, STATE_PATH, { create: false }), 'utf8').catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
  if (text === null) return 0;
  const rounds = JSON.parse(text).rounds;
  return Number.isInteger(rounds) && rounds >= 0 ? rounds : 0;
}

async function writeSweepRounds(root, rounds) {
  const path = sessionOutputPath(root, STATE_PATH);
  if (rounds === 0) { await rm(path, { force: true }); return; }
  await writeFile(path, JSON.stringify({ rounds }) + '\n');
}

// Called when a design approval cycle ends: a passing sweep or a completed to-ticket stage starts the next cycle with no rounds.
export async function resetDesignSweep(root) {
  await writeSweepRounds(root, 0);
}

// Fresh-reviewer binding, same contract as the tactical contract review: a fresh SubagentStart/SubagentStop pair whose
// snapshot still matches the design and source.
async function freshReviewerOutput({ root, planSetId, executionId, draft }) {
  const fail = (message, reason) => ({ ok: false, reason, message });
  const log = await readFile(sessionOutputPath(root, `runtime/executions/${executionId}/subagents.jsonl`, { create: false }), 'utf8').catch((e) => { if (e.code === 'ENOENT') return ''; throw e; });
  const events = liveReviewerEvents(log.split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((e) => e.agent_type === 'design_consistency_reviewer'));
  const stopIndex = events.findLastIndex((e) => e.event === 'SubagentStop');
  const stop = events[stopIndex];
  if (!stop) return fail('Run a fresh independent design_consistency_reviewer before completing interface.', 'MISSING');
  const start = events.slice(0, stopIndex).findLast((e) => e.event === 'SubagentStart' && e.agent_id === stop.agent_id);
  if (!start || !start.agent_id || !start.session_id || start.session_id !== stop.session_id || start.forked || stop.forked || stop.provenance_verified !== true || !start.contract_snapshot || start.contract_snapshot !== stop.contract_snapshot) return fail(`The design consistency reviewer was not fresh or the design changed during review; run it again.${await reviewerSnapshotNote({ root, executionId, start, stop })}`, 'UNVERIFIED');
  const { fresh, hashes } = await reviewerFreshness({ root, planSetId, executionId, draft, reviewed: stop.contract_snapshot });
  if (!fresh) return fail(`The design or source changed after the design consistency review; run it again before approval.${await reviewerSnapshotNote({ root, executionId, stop, current: hashes })}`, 'STALE');
  return { ok: true, raw: stop.result };
}

// Instruction for a REVISE sweep. When every conflicting statement is owned by a section of the interface stage itself, a hand-back
// would return to this stage, so it applies the decisions itself; otherwise the earliest owner outside this stage gets them.
export function sweepReviseInstruction(conflicts) {
  // The stage that must change something, where the reviewer named it; a quoted statement alone may be the one that is right.
  const owners = conflicts.flatMap((conflict) => conflict.owner_stage ? [conflict.owner_stage] : conflict.statements.map((statement) => statement.owner_stage)).map(ownerOf);
  const upstream = owners.filter((owner) => canonicalStageId(owner) !== 'interface').sort((a, b) => DESIGN_OWNER_STAGES.indexOf(a) - DESIGN_OWNER_STAGES.indexOf(b));
  if (upstream.length === 0) return 'Every conflict is owned by this stage\'s own documents, so do not hand it back. Apply all recorded decisions in this stage\'s own documents in one batch, then run fresh tactical_contract_reviewer(s) for the changed design and a fresh design_consistency_reviewer, then finish this stage again.';
  return `Do not edit the design. Return blocked / DEPENDENCY_INCOMPLETE with owner_stage set to ${upstream[0]}, the earliest owner among the conflicts that is not a section of this stage, and put every recorded decision of the conflicts in one dependency_gap batch for that owner.`;
}

async function documentTexts(root, planSetId, executionId, draft, conflicts, briefFiles = {}) {
  const paths = new Set(conflicts.flatMap((conflict) => Array.isArray(conflict?.statements) ? conflict.statements.map((s) => s?.path).filter((p) => typeof p === 'string') : []));
  const texts = {};
  for (const path of paths) {
    if (Object.hasOwn(briefFiles, path) || !DESIGN_PATH.test(path) || path.includes('..')) continue;
    const content = await readStageDocument(root, path, draft ? executionId : null);
    texts[path] = content === null ? null : content.toString('utf8');
  }
  for (const path of paths) if (Object.hasOwn(briefFiles, path)) texts[path] = await readFile(briefFiles[path], 'utf8').catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
  return texts;
}

// What keeps `finish` from reading a usable consistency review: { reason, message }, or null. Read-only: conflicts and their
// rounds stay with the sweep of `finish`.
export async function designConsistencyMissing({ root, planSetId, executionId }) {
  const fresh = await freshReviewerOutput({ root, planSetId, executionId, draft: true });
  const problem = fresh.ok ? parseSweepOutput(fresh.raw) : fresh;
  if (problem.ok) return null;
  const log = await readFile(sessionOutputPath(root, `runtime/executions/${executionId}/subagents.jsonl`, { create: false }), 'utf8').catch(() => '');
  const events = liveReviewerEvents(log.split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((e) => e.agent_type === 'design_consistency_reviewer'));
  const last = events.findLast((e) => e.event === 'SubagentStart');
  const running = Boolean(last) && !events.some((e) => e.event === 'SubagentStop' && e.agent_id === last.agent_id);
  return { reason: problem.reason, message: problem.message, running };
}

// The verified, already decided conflicts of the first consistency review of this execution that found any, or null. Later ones, and
// conflicts the user must decide, stay with the sweep of `finish`, which counts its rounds.
export async function firstConsistencyRevision({ root, planSetId, executionId }) {
  const fresh = await freshReviewerOutput({ root, planSetId, executionId, draft: true });
  const parsed = fresh.ok ? parseSweepOutput(fresh.raw) : fresh;
  if (!parsed.ok || !parsed.conflicts.length) return null;
  const log = await readFile(sessionOutputPath(root, `runtime/executions/${executionId}/subagents.jsonl`, { create: false }), 'utf8').catch(() => '');
  const found = log.split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((e) => e.event === 'SubagentStop' && e.agent_type === 'design_consistency_reviewer' && (parseSweepOutput(e.result).conflicts || []).length);
  if (found.length > 1) return null;
  const briefFiles = await executionFrontendBriefFiles({ root, executionId }).catch(() => ({}));
  const { conflicts } = verifyConflicts(parsed.conflicts, await documentTexts(root, planSetId, executionId, true, parsed.conflicts, briefFiles), { briefPaths: Object.keys(briefFiles) });
  return conflicts.length && !conflicts.some(isUndecided) ? conflicts : null;
}

// Run one sweep round over the current design. Returns { ok, reason, message, conflicts, dropped }.
export async function designConsistencySweep({ root, planSetId, executionId, draft = true }) {
  if (!ID.test(executionId || '') || !ID.test(planSetId || '')) return { ok: false, reason: 'MISSING', message: 'The design consistency sweep execution or plan set is missing.' };
  const fresh = await freshReviewerOutput({ root, planSetId, executionId, draft });
  if (!fresh.ok) return { ok: false, reason: fresh.reason, message: fresh.message };
  const parsed = parseSweepOutput(fresh.raw);
  if (!parsed.ok) return parsed;
  const briefFiles = await executionFrontendBriefFiles({ root, executionId }).catch(() => ({}));
  const documents = await documentTexts(root, planSetId, executionId, draft, parsed.conflicts, briefFiles);
  const { conflicts, dropped } = verifyConflicts(parsed.conflicts, documents, { briefPaths: Object.keys(briefFiles) });
  if (conflicts.length === 0) {
    await resetDesignSweep(root);
    return { ok: true, reason: 'PASS', conflicts: [], dropped };
  }
  const rounds = (await readSweepRounds(root)) + 1;
  await writeSweepRounds(root, rounds);
  const { decision } = decideSweep({ conflicts, rounds });
  if (decision === 'revise') return { ok: false, reason: 'REVISE', message: 'The design has conflicts whose decisions are already recorded; revise them in one batch.', conflicts, dropped };
  return { ok: false, reason: 'USER_DECISION_REQUIRED', message: 'The design has conflicts that need the user decision; ask them in one batch.', conflicts, dropped };
}
