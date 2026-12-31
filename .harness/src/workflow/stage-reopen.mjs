import { readSkillSessionJson, resolveSkillSession } from './stage-runtime.mjs';
import { canonicalStageId, stageCovers, REWIND_STAGES, TACTICAL_DESIGN_STAGES, TACTICAL_IMPLEMENTATION_STAGES, WORKTREE_STAGE, isCurrentStage } from './worktree-stages.mjs';
import { launchCommand, carriedRequirementsApproval } from './stage-cli.mjs';
import { FRONTEND_DESIGN_OWNER } from './frontend-design-handoff.mjs';
import { boundedGaps, deferredSetOf } from './deferred-design-gaps.mjs';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import { parseWorktreeRecord } from './worktrees.mjs';

// Forward rewind. A stage that returns blocked / DEPENDENCY_INCOMPLETE names the earlier stage that owns the gap
// (`result.owner_stage`). The runner reopens that owner without rolling anything back: documents and artifacts stay, the owner
// edits its own output forward, and every stage between the owner and the blocked stage that already finished is marked
// `stale` in the orchestrator state. After the owner completes, unchanged inputs and outputs can release completed stages.
// `--restart-requirements` is the separate, destructive rollback.

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
// Requirements revisions invalidate the published plan and every implementation result derived from it.
const PUBLICATION_STAGES = TACTICAL_IMPLEMENTATION_STAGES.slice(TACTICAL_IMPLEMENTATION_STAGES.indexOf(WORKTREE_STAGE.TO_TICKET) + 1);
const REOPEN_FLOW = Object.freeze([...REWIND_STAGES, ...PUBLICATION_STAGES, WORKTREE_STAGE.IMPLEMENT_WRAPPER, WORKTREE_STAGE.IMPLEMENT]);
// The stage ids a blocked `skill` may name as the owner of its gap: the rewindable stages that run before it.
export function ownerStageChoices(skill) {
  const at = REOPEN_FLOW.indexOf(skill);
  return at < 0 ? [] : REOPEN_FLOW.slice(0, at).filter((id) => REWIND_STAGES.includes(id));
}

const refusal = (message, why, next, userDecision) => Object.assign(new Error(message), {
  explained: { error: message, code: 'REOPEN_REFUSED', why, ...(next?.length ? { next } : {}), ...(userDecision ? { user_decision: userDecision } : {}) },
});
// Handbacks of the same (blocked stage, owner stage) pair within the plan set are counted in state.reopen_counts. The third is refused
// until the user decides; --allow-repeated-reopen lets exactly that one through.
export const REOPEN_LIMIT = 3;
// Total handbacks of one blocked stage, whatever the owner: the fifth is refused until the user decides.
export const REOPEN_TOTAL_LIMIT = 4;
// Ids already named by earlier handbacks of this pair: the blocked stage ran again after each, so the owner re-ran and finished.
export const closedGapIds = (prior, blockedExecutionId) => new Set((prior?.gap_ids || []).filter((_, at) => prior.executions?.[at] !== blockedExecutionId).flat());
export const reopenPairKey = (blockedStage, ownerStage) => `${blockedStage}>${ownerStage}`;
// A refusal's why describes historical handbacks; the blocked result is the source of the current gap.
export function describeReopenAsk(ask, result) {
  const gap = typeof result?.dependency_gap === 'string' ? result.dependency_gap.trim() : '';
  if (!ask?.reopen || !gap) return ask;
  const summary = typeof result?.summary === 'string' ? result.summary.trim() : '';
  return { ...ask, summary: `${summary}${summary ? '\n\n' : ''}현재 되돌림 사유: ${gap}`, current_gap: gap,
    instruction: '현재 되돌림 사유와 이전 이력을 구분해 한국어로 보여 주고, 한 번 더 계속할지 중단할지 묻는다. 사용자가 계속하면 reply --text <verbatim> --intent unblock, 중단하면 --intent stop을 실행한다.' };
}
export function recordReopen(state, plan) {
  const key = plan.pair ? reopenPairKey(...plan.pair) : reopenPairKey(plan.blocked_stage, canonicalStageId(plan.owner_stage));
  state.reopen_counts = { ...state.reopen_counts };
  const entry = state.reopen_counts[key] = { count: 0, executions: [], gaps: [], ...state.reopen_counts[key] };
  if (entry.executions.includes(plan.blocked_execution_id)) return;
  // Structural ids per handback, aligned with `gaps`; state written before this field existed has none.
  entry.gap_ids = [...Array.from({ length: entry.gaps.length }, (_, at) => entry.gap_ids?.[at] ?? []), gapIds(plan.gap)];
  entry.count += 1;
  entry.executions = [...entry.executions, plan.blocked_execution_id];
  entry.gaps = [...entry.gaps, plan.gap];
}
// The blocked stage finished OK: its handback history no longer applies.
export function clearReopenCounts(state, blockedStage) {
  if (!state.reopen_counts) return;
  for (const key of Object.keys(state.reopen_counts)) if (key.startsWith(`${blockedStage}>`)) delete state.reopen_counts[key];
  if (!Object.keys(state.reopen_counts).length) delete state.reopen_counts;
}
const describe = (entry) => entry ? `${entry.status}${entry.code ? `/${entry.code}` : ''}${entry.stale ? ' (stale)' : ''}` : 'not started';
const git = promisify(execFile);
const gapIds = (text) => [...new Set(String(text ?? '').match(/\b(?:AS|INV|BIZ|EX|AC)-\d+\b|\bBC [A-Za-z][\w-]*/g) ?? [])];

export async function revalidationTree(root) {
  try {
    if ((await git('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: root })).stdout) return null;
    return (await git('git', ['rev-parse', 'HEAD^{tree}'], { cwd: root })).stdout.trim();
  } catch { return null; }
}

export async function retainUnchangedStages({ root, session, state, owner, rewindId, resultRef, resultSession }) {
  if (!owner.revalidation_tree || owner.revalidation_tree !== await revalidationTree(root)) return;
  const prior = owner.attempts?.at(-1);
  if (!resultRef) return;
  const read = async (path, directory) => readSkillSessionJson({ root, session_directory: directory || session, path })
    .catch(() => null);
  const after = await read(resultRef, resultSession);
  if (!after || after.artifacts?.some((item) => item.base !== 'workspace')) return;
  const durable = ({ execution_id, commit_request, commit_sha, ...result }) => result;
  // The document tree is the same as when the owner started, so nothing upstream changed: a differently worded result (for example a
  // rerun that found its documents already settle the gap) still leaves every completed stage after it current, unless it lists changed ids.
  const idsChanged = Object.values(changedIdsOf(after)).some((ids) => ids.length);
  if (idsChanged || after.commit_request) {
    if (prior?.status !== 'completed' || prior.code !== 'OK' || !prior.result_ref) return;
    const before = await read(prior.result_ref, prior.result_session_directory);
    if (!before || before.artifacts?.some((item) => item.base !== 'workspace') || !isDeepStrictEqual(durable(before), durable(after))) return;
  }
  for (const entry of Object.values(state.stages)) {
    if (entry.stale?.reopened_for === rewindId && entry.status === 'completed' && entry.code === 'OK') delete entry.stale;
  }
}

// Structural id extraction only: ids and BC names that already appear in the gap text, no meaning or phrase matching.
export const scopeHint = (...texts) => {
  const ids = [...new Set(texts.flatMap((text) => String(text ?? '').match(/\b(?:AS|INV|BIZ|EX|AC)-\d+\b|\bBC [A-Za-z][\w-]*/g) ?? []))];
  return ids.length ? `\n\nScope (ids named in the gaps; read these sections and their references first, see scoped-reading.md): ${ids.join(', ')}` : '';
};

// Structural only: the ids a requirements result lists in `removed_ids` / `narrowed_ids`; entries that are not ids are dropped.
const ID_PATTERN = /^(?:AS|INV|BIZ|EX|AC|SC|HS|EVT|NG|CAND)-\d+$/;
export const changedIdsOf = (result) => {
  const pick = (value) => [...new Set((Array.isArray(value) ? value : []).map((id) => String(id).trim()).filter((id) => ID_PATTERN.test(id)))];
  return { removed_ids: pick(result?.removed_ids), narrowed_ids: pick(result?.narrowed_ids) };
};
const NOTE_CAP = 40;
const idList = (ids) => ids.length > NOTE_CAP ? `${ids.slice(0, NOTE_CAP).join(', ')} +${ids.length - NOTE_CAP} more` : ids.join(', ');
const changedIdsNote = (stale) => {
  const { removed_ids: removed = [], narrowed_ids: narrowed = [], changed_ids: changed = [], added_ids: added = [] } = stale ?? {};
  const notes = [
    removed.length ? `IDs removed from requirements: ${idList(removed)}. Delete every reference to them in your documents in this run.` : '',
    changed.length ? `IDs changed in requirements: ${idList(changed)}.` : '',
    narrowed.length ? `IDs narrowed in requirements: ${idList(narrowed)}. Re-check your references to them against the current requirements.` : '',
    added.length ? `IDs added: ${idList(added)}.` : '',
  ].filter(Boolean);
  if (!notes.length) return '';
  const diffed = removed.length + changed.length + added.length > 0;
  return `\n\n${notes.join('\n\n')}${diffed ? '\n\nRule coverage and design entries for ids not listed above are unchanged: update only the listed ids.' : ''}`;
};

// The note a reopened owner receives as its feedback. It is internal agent input, so it is English.
export const REWIND_NOTE = 'Upstream rewind: ';
const gapLines = (gaps) => gaps.map((item) => `- [${item.owner_stage}] ${item.gap}`).join('\n');
export const reopenFeedback = ({ ownerStage, blockedStage, blockedExecutionId, gap, rerunOrder, gaps = [] }) => [
  `${REWIND_NOTE}${blockedStage} (execution ${blockedExecutionId}) returned blocked / DEPENDENCY_INCOMPLETE naming ${ownerStage} as the owner of a gap.`,
  `Gap: ${gap}`,
  ...(gaps.length ? [`The same review found these gaps, tagged by owner stage. Close the ones tagged ${ownerStage} now; each later owner receives its own gaps when it is re-run in this pass, so do not change another owner's output:\n${gapLines(gaps)}\n`] : []),
  `Its result is listed in the input as dependency_gap_result; read it, but re-check the gap against the current documents before acting on it.`,
  `Your earlier output and every committed document stay in place. Edit your own section, decisions and artifacts forward to close the gap: keep every decision the gap does not touch, do not start from scratch and do not delete earlier work.`,
  `If the gap describes uncommitted partial changes already in the workspace, keep them and complete the missing parts; do not rewrite them from scratch.`,
  `Close only the gap. A business decision that the requirements do not settle is not yours to make: return the question or INPUT_MISSING as your guide says.`,
  `After you complete, the remaining stale stages from ${rerunOrder.slice(1).join(' → ')} are re-run in order.`,
].join(' ') + scopeHint(gap, ...gaps.filter((item) => item.owner_stage === ownerStage).map((item) => item.gap));

// The note a stale stage receives when it is re-run because an upstream stage changed.
export const staleFeedback = (stage, stale) => `Upstream changed: ${stale.owner_stage} was reopened ${stale.reason === 'user_revision' ? 'for the user’s revision' : `for ${stale.blocked_stage}`} and has been completed again, so your previous result is stale. Read the current upstream documents and results, then update your existing output forward: keep every decision that still holds, change only what the upstream change requires, and do not start from scratch. Return completed/OK only when your output matches the current upstream; if it needs a decision the upstream does not settle, return the block or question your guide specifies.${stale.pending_gaps?.[stage]?.length ? `\n\nGaps recorded for ${stage} when ${stale.owner_stage} was reopened (re-check each against the current documents; close only these):\n${stale.pending_gaps[stage].map((gap) => `- ${gap}`).join('\n')}${scopeHint(...stale.pending_gaps[stage])}` : ''}${changedIdsNote(stale)}${changedIdsNote(stale) ? '' : '\n\nA later note in this feedback may list the changed sections and a delta file; when it does, start from it.'}${stale.owner_answer ? `\n\nYou handed this gap back to ${stale.owner_stage}: ${stale.handback_gap ?? '(not recorded)'}\n${stale.owner_stage} re-ran and completed with this answer, verbatim:\n${stale.owner_answer}\nRead its answer before acting. If it says the gap is settled upstream or is yours to settle, settle it in your own document in this run; handing the same gap back to ${stale.owner_stage} again is refused after the reopen limit and goes to the user.` : ''}${typeof stale.directives === 'string' && stale.directives.trim() ? `\n\nThe user's instruction for this stage, verbatim:\n${stale.directives}` : ''}`;

export const COMPARES_ITSELF = 'Upstream changed: the requirements were completed again. The commands of this stage compare the present rules with those your results were made from and give you what has to change; keep everything else, and compare no documents yourself.';

// A blocked result that must name its owner: the stages whose DEPENDENCY_INCOMPLETE can mean "an earlier stage's output is
// missing or insufficient". interface names frontend-design-brief for a gap in the screen design (tactical-ui is the retired old id).
// requirements is included: a decided part without content to cut a BIZ from names stakeholder-analysis.
// bounded-context is included: a boundary that needs a requirement the document lacks names requirements-fix as its owner.
// to-ticket may discover a post-freeze gap while splitting (for example, a user decision recorded after tactical-data passed).
// It can name the earliest prior owner and use the same forward-reopen path; the design-freeze gate still prevents a known
// incomplete design from entering to-ticket, and ticket review findings remain owned by to-ticket itself.
export const OWNER_REQUIRED_STAGES = Object.freeze([WORKTREE_STAGE.SUBDOMAIN_CANDIDATES, WORKTREE_STAGE.SUBDOMAIN_CLASSIFICATION, WORKTREE_STAGE.REQUIREMENTS_FIX, WORKTREE_STAGE.BOUNDED_CONTEXT, ...TACTICAL_DESIGN_STAGES, WORKTREE_STAGE.INTERFACE, WORKTREE_STAGE.TACTICAL_TECHNOLOGY, WORKTREE_STAGE.TACTICAL_API, WORKTREE_STAGE.TACTICAL_DATA, WORKTREE_STAGE.TO_TICKET, WORKTREE_STAGE.TACTICAL_UI, WORKTREE_STAGE.TACTICAL_CODE]);

// `directives` maps each downstream stage the user named to its feedback text (`{stage: feedback}`). `stage` is the earliest
// named owner: it is the stage that runs first, and every later stage in REOPEN_FLOW is marked stale.
export function markRequirementsRevision(state, stage, previousExecutionId, executionId, now, directives = {}) {
  const stages = state.stages;
  if (stages[stage]?.execution_id !== previousExecutionId) throw new Error('User revision requires the latest execution of its owning stage');
  if (Object.values(stages).some((entry) => entry?.status === 'running')) throw new Error('User revision cannot start while another stage is running');
  const earliest = REOPEN_FLOW.indexOf(stage);
  if (Object.keys(directives).some((id) => REOPEN_FLOW.indexOf(id) < earliest)) throw new Error('사용자 수정의 소유 단계는 지정된 단계 중 가장 앞선 단계여야 합니다');
  // Keep completed work as history, but stale every consumer of the revised requirements. Publication reruns in order and
  // updates existing tracker issues; implementation must be repeated against the revised tickets.
  const affected = REOPEN_FLOW.slice(earliest + 1).filter((id) => stages[id]);
  const rerunOrder = [stage, ...affected];
  for (const id of affected) {
    const directive = directives[id];
    stages[id] = { ...stages[id], stale: { owner_stage: stage, blocked_stage: affected.at(-1), reopened_for: executionId, rerun_order: rerunOrder, marked_at: now, reason: 'user_revision', ...(typeof directive === 'string' ? { directives: directive } : {}) } };
  }
}

// A user revision of a design stage outdates every finished later stage in REOPEN_FLOW: it reruns after the revised stage.
// Stages already stale keep their mark.
export function markUserRevisionDownstream(state, stage, executionId, now) {
  const stages = state.stages || {};
  const index = REOPEN_FLOW.indexOf(stage);
  if (index < 0) return;
  const affected = REOPEN_FLOW.slice(index + 1).filter((id) => stages[id] && !stages[id].stale);
  const rerunOrder = [stage, ...affected];
  for (const id of affected) stages[id] = { ...stages[id], stale: { owner_stage: stage, blocked_stage: affected.at(-1), reopened_for: executionId, rerun_order: rerunOrder, marked_at: now, reason: 'user_revision' } };
}

// Validates the user's multi-stage revision request `[{stage, feedback}]` and returns it in rerun order. `eligible` lists the
// stages the user may revise now. Single-stage requests do not use this; they keep the --stage-id / --feedback path.
export function parseRevisionDirectives(request, eligible) {
  const fail = (message) => Object.assign(new Error(message), { code: 'USER_REVISION_REFUSED' });
  if (!Array.isArray(request) || request.length === 0) throw fail('Multi-stage revision needs a non-empty list of {stage, feedback} entries.');
  const seen = new Set();
  const entries = request.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).sort().join(',') !== 'feedback,stage') throw fail('Each revision entry must be exactly {"stage": "<stage-id>", "feedback": "<the user instruction for that stage>"}.');
    const { feedback } = entry;
    const stage = typeof entry.stage === 'string' ? canonicalStageId(entry.stage) : entry.stage;
    if (typeof stage !== 'string' || !REOPEN_FLOW.includes(stage)) throw fail(`Unknown revision stage: ${String(stage)}`);
    if (!eligible.includes(stage)) throw fail(`${stage} cannot be revised now.`);
    if (typeof feedback !== 'string' || !feedback.trim()) throw fail(`${stage} needs non-empty feedback from the user.`);
    if (seen.has(stage)) throw fail(`${stage} is named more than once.`);
    seen.add(stage);
    return { stage, feedback: feedback.trim() };
  });
  return entries.sort((a, b) => REOPEN_FLOW.indexOf(a.stage) - REOPEN_FLOW.indexOf(b.stage));
}

// Refuses a handback of a gap the independent contract review assigned to the blocked stage itself (structural id match only).
export async function ownFindingHandbackErrors({ root, input, raw }) {
  try {
    const skill = input?.skill, owner = raw?.result?.owner_stage;
    if (raw?.status !== 'blocked' || raw?.code !== 'DEPENDENCY_INCOMPLETE' || typeof owner !== 'string' || typeof skill !== 'string') return null;
    const own = canonicalStageId(skill), named = canonicalStageId(owner);
    if (named === own) return null;
    const findings = await (await import('./tactical-contract-review.mjs')).tacticalContractFindings({ root, executionId: input.execution_id });
    const text = (f) => [f.summary, f.dependency_gap, f.evidence].filter((v) => typeof v === 'string').join('\n');
    const ownFindings = findings.filter((f) => canonicalStageId(f.owner_stage) === own);
    const ownTexts = [...ownFindings.map(text), ...(input.context?.pending_gaps?.[skill] ?? []).filter((g) => typeof g === 'string')];
    const ownIds = new Set(ownTexts.flatMap(gapIds));
    const shared = gapIds(raw.result.dependency_gap).filter((id) => ownIds.has(id));
    if (!shared.length) return null;
    const otherTexts = findings.filter((f) => canonicalStageId(f.owner_stage) === named).map(text);
    if (otherTexts.some((t) => shared.some((id) => gapIds(t).includes(id)))) return null;
    const tags = [...new Set(ownFindings.map((f) => f.owner_stage))];
    const where = tags.length ? tags.join(', ') : skill;
    return [{ path: '$.result.owner_stage', rule: 'dependency', expected: `The independent contract review of this execution assigned ${shared.join(', ')} to ${where}, a section of this stage, not to ${owner}. Settle it in this stage's own document and re-run the review; hand it back only with a finding the review tagged ${owner}. If a business fact that no document states is missing, ask the user as your guide says instead of handing it back.`, value: owner }];
  } catch { return null; }
}

// Format errors for a finish whose blocked / DEPENDENCY_INCOMPLETE result does not name a valid earlier owner; null otherwise.
export function dependencyOwnerErrors({ skill, raw }) {
  if (!OWNER_REQUIRED_STAGES.includes(skill) || raw?.status !== 'blocked' || raw?.code !== 'DEPENDENCY_INCOMPLETE') return null;
  const owner = raw.result?.owner_stage;
  // Implementation can also be blocked by an external dependency or a prior ticket rather than a design-stage gap.
  if (skill === WORKTREE_STAGE.TACTICAL_CODE && (owner === null || owner === undefined)) return null;
  const earlier = [...REOPEN_FLOW.slice(0, REOPEN_FLOW.indexOf(skill)).filter((id) => REWIND_STAGES.includes(id)), ...(skill === 'interface' || skill === WORKTREE_STAGE.TACTICAL_UI ? [FRONTEND_DESIGN_OWNER] : [])];
  // tactical-code may hand a gap back to a completed dependency ticket; ticketOwnerErrors checks owner_ticket.
  if (skill === WORKTREE_STAGE.TACTICAL_CODE && owner === skill && raw.result.dependency_gap?.trim()) return null;
  const expected = `an earlier stage id (${earlier.join(', ')}) naming the earliest stage that owns the gap, plus dependency_gap describing what is missing`;
  // An owner named with a merged stage's old part id (e.g. tactical-api) means the merged stage (interface).
  if (typeof owner === 'string' && earlier.includes(owner === 'tactical-ui' ? FRONTEND_DESIGN_OWNER : canonicalStageId(owner))) {
    if (typeof raw.result.dependency_gap === 'string' && raw.result.dependency_gap.trim()) return null;
    return [{ path: '$.result.dependency_gap', rule: 'required', expected: 'a non-empty description of the gap: what the owner stage must add or change', value: raw.result.dependency_gap ?? null, ...(raw.result.dependency_gap === undefined ? { missing: true } : {}) }];
  }
  return [{ path: '$.result.owner_stage', rule: 'required', expected, value: owner ?? null, ...(owner === undefined ? { missing: true } : {}) }];
}

// Read-only: decide whether `ownerStage` may be reopened for the blocked execution, and what that does.
// Repeated handbacks of one pair (blocked -> owner; stages or tickets) end in a question to the user.
function assertReopenAllowed({ state, blockedStage, ownerStage, blockedExecutionId, allowRepeated, gap, command }) {
  const prior = state.reopen_counts?.[reopenPairKey(blockedStage, ownerStage)];
  if (!allowRepeated && prior && !prior.executions.includes(blockedExecutionId) && prior.count >= REOPEN_LIMIT - 1) {
    throw refusal(`Reopen refused: ${blockedStage} was handed back to ${ownerStage} ${prior.count} times already`, `같은 단계 쌍(${blockedStage} → ${ownerStage})으로 이전에 ${prior.count}번 되돌렸습니다. 같은 오류가 반복됐다는 뜻은 아닙니다.\n현재 dependency_gap: ${gap}\n이전 dependency_gap 이력:\n${prior.gaps.map((text, at) => `${at + 1}. ${text}`).join('\n')}`, [command], `현재 빈틈과 이전 이력을 구분해 보여주고 "한 번 더 계속"할지 "중단"할지 묻는다.`);
  }
  const newIds = gapIds(gap);
  const closed = closedGapIds(prior, blockedExecutionId);
  if (!allowRepeated && newIds.length && newIds.every((id) => closed.has(id))) {
    throw refusal(`Reopen refused: ${blockedStage} reopens gaps ${ownerStage} already closed`, `같은 단계 쌍(${blockedStage} → ${ownerStage})에서 이미 되돌려져 ${ownerStage}가 다시 실행·완료한 gap id(${newIds.join(', ')})를 이번 handback이 다시 지적합니다. 이전 dependency_gap:\n${(prior.gaps || []).map((text, at) => `${at + 1}. ${text}`).join('\n')}`, [command], `사용자에게 묻는다: ${ownerStage}가 이미 닫은 gap(${newIds.join(', ')})을 ${blockedStage}가 다시 열었습니다. 이전 빈틈을 보여주고 "한 번 더 계속"할지 "중단"할지 선택하게 한다. 계속하면 다음 명령을 한 번 실행하고, 중단하면 멈춘다.`);
  }
  const history = Object.entries(state.reopen_counts || {}).filter(([key]) => key.startsWith(`${blockedStage}>`));
  const total = history.reduce((sum, [, item]) => sum + (item.count || 0), 0);
  if (!allowRepeated && total >= REOPEN_TOTAL_LIMIT && !history.some(([, item]) => item.executions?.includes(blockedExecutionId))) {
    const clip = (text) => { const one = String(text ?? '').replace(/\s+/g, ' ').trim(); return one.length > 200 ? `${one.slice(0, 200)}…` : one; };
    const rounds = history.flatMap(([key, item]) => (item.gaps || []).map((gap) => `${key.slice(blockedStage.length + 1)}: ${clip(gap)}`)).map((text, at) => `${at + 1}. ${text}`).join('\n');
    throw refusal(`Reopen refused: ${blockedStage} was handed back ${total} times already`, `${blockedStage}가 소유 단계를 바꿔 가며 ${total}번 되돌려졌습니다. 매번 이전 빈틈을 닫은 것이 아니라 새 빈틈이 발견되었습니다. 이전 소유 단계와 빈틈:\n${rounds}`, [command], `사용자에게 묻는다: ${blockedStage}가 ${total}번 되돌려졌고 매번 새 빈틈이 나왔습니다. 이전 빈틈을 보여주고 (1) 한 번 더 계속(다음 명령을 한 번 실행하며, 그 뒤 다시 되돌리면 또 거절됨), (2) 범위 축소(사용자가 뺄 것을 말하면 orchestrator가 소유 요구사항/설계 단계에 묻는다), (3) 중단 중 하나를 고르게 한다.`);
  }
}

// tactical-design blocked on requirements for ids whose requirement already decides the result: refused so the worker fixes its design.
// (1) the latest design-rule review (stored per rule) records, for every cited id, a conflict whose statements are one requirement
// statement (ref R) against design statements only; (2) every cited id was already named by an earlier tactical-design>requirements
// handback and that requirements rerun finished with the approval carried (content unchanged). Ids, records and state only.
export async function requirementsDecidedErrors({ root, input, raw, state: given }) {
  try {
    if (input?.skill !== WORKTREE_STAGE.TACTICAL_DESIGN || raw?.status !== 'blocked' || raw?.code !== 'DEPENDENCY_INCOMPLETE') return null;
    const owner = raw.result?.owner_stage;
    if (typeof owner !== 'string' || canonicalStageId(owner) !== WORKTREE_STAGE.REQUIREMENTS) return null;
    const cited = gapIds(raw.result.dependency_gap).filter((id) => /^(?:INV|EX|AC|BIZ|SC)-\d+$/.test(id));
    const planSetId = input.context?.plan_set_id;
    if (!cited.length || !SAFE_ID.test(String(planSetId))) return null;
    const path = '$.result.owner_stage';
    const { designRuleStatus } = await import('./design-rule-check.mjs');
    const status = await designRuleStatus({ root, planSetId, executionId: input.execution_id });
    const requirementsPath = `docs/specs/${planSetId}/requirements.md`;
    const decided = cited.map((id) => {
      const found = status.conflicts.find((item) => item.rule.id === id);
      const statements = found?.conflicts?.flatMap((conflict) => conflict.statements ?? []) ?? [];
      const sideR = (item) => item.ref === 'R' || item.path === requirementsPath;
      const rs = statements.filter(sideR); const ds = statements.filter((item) => !sideR(item));
      return rs.length === 1 && ds.length && rs[0].quote ? { id, says: rs[0].quote, design: [...new Set(ds.map((item) => item.ref))] } : null;
    });
    if (decided.every(Boolean)) {
      const lines = decided.map((item) => `${item.id}: requirements say "${item.says}"; fix design rows ${item.design.join(', ')}`).join('; ');
      return [{ path, rule: 'dependency', expected: `not ${owner}: requirements already decide ${cited.join(', ')}, and the design-rule review found the design differs from them. Fix the design rows in this stage (${lines}).`, value: owner }];
    }
    let state = given;
    if (!state) {
      const control = await resolveSkillSession(root, input.context?.control_session_directory || input.session_directory);
      state = await readSkillSessionJson({ root, session_directory: control, path: 'runtime/orchestrator/state.json' }).catch(() => null);
    }
    const prior = state?.reopen_counts?.[reopenPairKey(WORKTREE_STAGE.TACTICAL_DESIGN, WORKTREE_STAGE.REQUIREMENTS)];
    const earlier = new Set((prior?.gap_ids ?? []).filter((_, at) => prior.executions?.[at] !== input.execution_id).flat());
    const stage = state?.stages?.[WORKTREE_STAGE.REQUIREMENTS];
    if (!cited.every((id) => earlier.has(id)) || !carriedRequirementsApproval(state) || !stage?.result_ref) return null;
    const result = await readSkillSessionJson({ root, session_directory: stage.result_session_directory || await resolveSkillSession(root, input.context?.control_session_directory || input.session_directory), path: stage.result_ref }).catch(() => null);
    const summary = String(result?.result?.summary ?? result?.summary ?? '').replace(/\s+/g, ' ').trim().slice(0, 600);
    return [{ path, rule: 'dependency', expected: `not ${owner}: ${cited.join(', ')} already went to requirements and it finished with the requirements unchanged${summary ? ` (requirements summary: "${summary}")` : ''}. Settle it in this stage's design.`, value: owner }];
  } catch { return null; }
}

// A tactical-code block whose owner_ticket is a LATER ticket that depends on the blocked one and lists foreign_paths: that ticket's
// uncommitted files break this ticket's verification, so the runner parks them. Returns null when the result is not that shape.
export async function parkHandback({ root, input, raw }) {
  const result = raw?.result;
  if (input?.skill !== WORKTREE_STAGE.TACTICAL_CODE || raw?.status !== 'blocked' || raw?.code !== 'DEPENDENCY_INCOMPLETE' || result?.owner_stage !== WORKTREE_STAGE.TACTICAL_CODE) return null;
  if (!Array.isArray(result.foreign_paths) || !result.foreign_paths.length) return null;
  const blockedIds = input.context?.plan_ids?.length ? input.context.plan_ids : [input.context?.plan_id].filter(Boolean);
  const { ticketReadiness } = await import('./tactical-tickets.mjs');
  const tickets = new Map((await ticketReadiness({ root, planSetId: input.context?.plan_set_id }).catch(() => [])).map((ticket) => [ticket.plan_id, ticket]));
  const owner = result.owner_ticket;
  const dependsOn = (id, seen = new Set()) => (tickets.get(id)?.depends_on || []).some((need) => blockedIds.includes(need) || !seen.has(need) && dependsOn(need, seen.add(need)));
  if (!tickets.has(owner) || blockedIds.includes(owner) || !dependsOn(owner)) return null;
  const { normalizeParkPath, dirtyPaths } = await import('./parked-changes.mjs');
  const own = new Set((result.commit_request?.paths || []).map((path) => normalizeParkPath(root, path)));
  const dirty = dirtyPaths(root);
  const errors = [];
  result.foreign_paths.forEach((path, at) => {
    const rel = normalizeParkPath(root, path);
    const why = !rel ? 'it is outside the workspace or under .git, .io or .harness' : !dirty.has(rel) ? 'it has no uncommitted change' : own.has(rel) ? 'the blocked ticket changed it itself' : null;
    if (why) errors.push({ path: `$.result.foreign_paths[${at}]`, rule: 'foreign_paths', expected: `an uncommitted file of ${owner} that is not changed by the blocked ticket (${why})`, value: path });
  });
  return { owner, blockedId: blockedIds[0], paths: result.foreign_paths.map((path) => normalizeParkPath(root, path)), errors };
}

// The blocked ticket(s) may hand a gap in their code back to a completed ticket they depend on, directly or transitively.
export async function ticketOwnerErrors({ root, input, raw }) {
  // Ticket ordering is the runner's to verify: a block that hands the gap to to-ticket while every prerequisite of the
  // blocked ticket(s) is completed is contradicted by the recorded ticket state, so it never reopens to-ticket.
  if (input.skill === WORKTREE_STAGE.TACTICAL_CODE && raw?.status === 'blocked' && raw?.code === 'DEPENDENCY_INCOMPLETE' && raw.result?.owner_stage === 'to-ticket') {
    const ids = input.context?.plan_ids?.length ? input.context.plan_ids : [input.context?.plan_id].filter(Boolean);
    const { ticketReadiness } = await import('./tactical-tickets.mjs');
    const readiness = await ticketReadiness({ root, planSetId: input.context?.plan_set_id }).catch(() => []);
    const mine = ids.map((id) => readiness.find((ticket) => ticket.plan_id === id)).filter(Boolean);
    if (mine.length === ids.length && mine.every((ticket) => !ticket.incomplete.length)) {
      return [{ path: '$.result.owner_stage', rule: 'dependency', expected: `not to-ticket: the runner verified that every prerequisite ticket is completed (${mine.map((ticket) => `${ticket.plan_id} <- ${ticket.depends_on.join(', ') || 'none'}`).join('; ')}). A prerequisite ticket missing from context.plan_ids is expected. If a completed prerequisite's code lacks something the ticket calls, name owner_stage tactical-code with that owner_ticket; if the design lacks a contract or rule id the ticket cites, name the design stage together with that name in result.missing_contracts; otherwise implement the ticket`, value: 'to-ticket' }];
    }
  }
  if (input.skill === WORKTREE_STAGE.TACTICAL_DESIGN) { const decided = await requirementsDecidedErrors({ root, input, raw }); if (decided) return decided; }
  if (input.skill === 'to-ticket' && raw?.status === 'blocked' && raw?.code === 'DEPENDENCY_INCOMPLETE' && typeof raw.result?.owner_stage === 'string' && raw.result.owner_stage !== 'to-ticket' && raw.result.owner_stage !== WORKTREE_STAGE.TACTICAL_CODE) return toTicketHandbackErrors({ root, input, raw });
  if (input.skill === WORKTREE_STAGE.TACTICAL_CODE && raw?.status === 'blocked' && raw?.code === 'DEPENDENCY_INCOMPLETE' && typeof raw.result?.owner_stage === 'string' && raw.result.owner_stage !== WORKTREE_STAGE.TACTICAL_CODE && raw.result.owner_stage !== 'to-ticket') return designHandbackErrors({ root, input, raw });
  // A tactical-code block that names neither an owner stage nor an owner ticket hands nothing to anyone: it is the
  // assignment's own unfinished work. A free-text dependency_gap alone does not name an owner, and neither does an owner
  // ticket without a stage: a worker once named its own ticket that way and the block went to the user.
  if (input.skill === WORKTREE_STAGE.TACTICAL_CODE && raw?.status === 'blocked' && raw?.code === 'DEPENDENCY_INCOMPLETE' && !raw.result?.owner_stage) return [{ path: '$.result.owner_stage', rule: 'dependency', expected: `the stage that owns the blocker (tactical-code together with owner_ticket for a prerequisite ticket, never a ticket of this assignment: its missing code is this stage's own work). Harness syncs tracker status itself and workspace/preflight facts are in context.workspace, so neither is a blocker; a previous result's blocker describes an earlier attempt, not this one; an unavailable outside environment is blocked/ENVIRONMENT_UNAVAILABLE; otherwise implement and verify the ticket and return completed`, value: null }];
  // A failed tactical-code result that implements no ticket of the assignment is not a result: decided structurally only.
  if (input.skill === WORKTREE_STAGE.TACTICAL_CODE && raw?.status === 'failed' && !raw.result?.commit_request && !(Array.isArray(raw.result?.completed_plan_ids) && raw.result.completed_plan_ids.length)) return [{ path: '$.status', rule: 'dependency', expected: `a failed result that implements no ticket of this assignment is not accepted. Unfinished work in the tickets of this assignment (context.plan_ids, including their integrated_uncommitted changes) is this stage's own work: implement and verify it now and return completed with commit_request. Only a blocker outside the assignment is returned, as blocked/DEPENDENCY_INCOMPLETE naming owner_stage, owner_ticket or dependency_gap`, value: 'failed' }];
  if (input.skill !== WORKTREE_STAGE.TACTICAL_CODE || raw?.status !== 'blocked' || raw?.code !== 'DEPENDENCY_INCOMPLETE' || raw.result?.owner_stage !== WORKTREE_STAGE.TACTICAL_CODE) return null;
  const park = await parkHandback({ root, input, raw });
  if (park) return park.errors.length ? park.errors : null;
  const owner = raw.result.owner_ticket;
  const { blockedPlan, why } = await ticketOwner({ root, input, owner });
  // No prerequisite of this plan set, or a ticket of this assignment: nothing outside the assignment blocks it, so the
  // gap is the assignment's own unfinished work, not a wrong owner id to repair.
  const ownWork = !blockedPlan && (owner == null || why === 'it names no ticket of this plan set' || why === 'it is the blocked ticket itself');
  if (ownWork) return [{ path: '$.result', rule: 'dependency', expected: `no prerequisite blocks this assignment (owner_ticket ${owner ?? 'missing'}: ${why}). Unfinished work in the tickets of this assignment (context.plan_ids, including their integrated_uncommitted changes) is this stage's own work: implement and verify it now and return completed with commit_request`, value: raw.result.owner_ticket ?? null }];
  const errors = blockedPlan ? [] : [{ path: '$.result.owner_ticket', rule: 'dependency', expected: `the id of a completed ticket that the blocked ticket depends on, directly or transitively (${why}). If the ticket cites a contract or rule id the design does not settle, name the design stage in owner_stage together with that exact name in result.missing_contracts; not finding a ticket owner is not a design gap`, value: owner ?? null, ...(owner === undefined ? { missing: true } : {}) }];
  const others = Array.isArray(raw.result.other_dependency_gaps) ? raw.result.other_dependency_gaps : [];
  for (const [at, other] of others.entries()) {
    const id = other?.owner_ticket;
    const check = id === owner ? { why: 'it is the primary owner_ticket already' } : await ticketOwner({ root, input, owner: id });
    if (!check.blockedPlan) errors.push({ path: `$.result.other_dependency_gaps[${at}].owner_ticket`, rule: 'dependency', expected: `the id of another completed prerequisite of the blocked ticket, not the blocked ticket and not owner_ticket (${check.why})`, value: id ?? null });
  }
  errors.push(...await missingContractErrors({ root, input, raw }));
  return errors.length ? errors : null;
}

const contractName = (value) => String(value).trim().replace(/`/g, '').trim();
const contractMatches = (name, provided) => name === provided || name.startsWith(`${provided}.`);

const identifierIn = (text, name) => new RegExp(`(?<![A-Za-z0-9_])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`).test(text);
const ticketDocument = (root, planSetId, id) => readFile(join(root, 'docs/plans', String(planSetId), `${id}.md`), 'utf8').catch(() => '');
// Whether ticket `id` owns contract `name`: its tickets.json `provides` when it has them, else its ticket document names the identifier.
export async function ownsContract({ root, planSetId, ticketId, name, tickets = null }) {
  const clean = contractName(name);
  if (!SAFE_ID.test(String(ticketId))) return false;
  let ticket = tickets?.get(ticketId);
  if (!tickets) {
    const { readTicketsJson } = await import('./tickets-json.mjs');
    const json = await readTicketsJson(root, planSetId).catch(() => null);
    ticket = (Array.isArray(json?.tickets) ? json.tickets : []).find((item) => item.id === ticketId);
  }
  if (Array.isArray(ticket?.provides)) return ticket.provides.map(contractName).some((p) => contractMatches(clean, p));
  const text = await ticketDocument(root, planSetId, ticketId);
  return identifierIn(text, clean) || (clean.includes('.') && identifierIn(text, clean.split('.')[0]));
}

// A design-stage handback needs evidence: result.missing_contracts lists the exact contract names or rule ids that the blocked
// ticket's document cites and the design does not settle. Names a ticket provides (tickets.json) are implementation work, not design gaps.
export async function designHandbackErrors({ root, input, raw }) {
  const list = raw.result.missing_contracts;
  const path = '$.result.missing_contracts';
  if (!Array.isArray(list) || !list.length || !list.every((name) => typeof name === 'string' && contractName(name))) {
    return [{ path, rule: 'required', expected: `a non-empty array of the exact names of the public contracts or rule ids (e.g. INV-03) that the blocked ticket's document cites and ${raw.result.owner_stage} does not settle. Not having read the ticket or design is not a dependency gap`, value: list ?? null, ...(list === undefined ? { missing: true } : {}) }];
  }
  const blockedIds = input.context?.plan_ids?.length ? input.context.plan_ids : [input.context?.plan_id].filter(Boolean);
  const planSetId = input.context?.plan_set_id;
  const docs = await Promise.all(blockedIds.map((id) => ticketDocument(root, planSetId, id)));
  const { readTicketsJson } = await import('./tickets-json.mjs');
  const json = await readTicketsJson(root, planSetId).catch(() => null);
  const all = Array.isArray(json?.tickets) ? json.tickets : [];
  const providedBy = (ticket, name) => Array.isArray(ticket?.provides) && ticket.provides.map(contractName).some((p) => contractMatches(name, p));
  const prerequisites = new Set();
  const walk = (id) => { for (const need of all.find((ticket) => ticket.id === id)?.depends_on || []) if (!prerequisites.has(need)) { prerequisites.add(need); walk(need); } };
  blockedIds.forEach(walk);
  // A rule id the tactical design already lists with its enforcement location is settled: how the code carries it is the
  // implementer's choice (design granularity DEFERRED), not a design gap.
  const design = canonicalStageId(raw.result.owner_stage) === 'tactical-design' && /^[A-Za-z0-9._-]+$/.test(String(planSetId))
    ? await readFile(join(root, 'docs/specs', planSetId, 'tactical-design.md'), 'utf8').catch(() => '') : '';
  const errors = [];
  for (const [at, value] of list.entries()) {
    const name = contractName(value);
    const at_ = `${path}[${at}]`;
    if (design && /^(INV|AC|EX)-\d+$/.test(name) && identifierIn(design, name)) { errors.push({ path: at_, rule: 'dependency', expected: `tactical-design already settles ${name} (docs/specs/${planSetId}/tactical-design.md lists it with its owner and enforcement location). How the code detects or passes what the rule needs is the implementer's choice: implement it in this ticket and verify it with the ticket's tests`, value }); continue; }
    if (!docs.some((text) => identifierIn(text, name))) { errors.push({ path: at_, rule: 'dependency', expected: `${name} does not appear in the blocked ticket's document (${blockedIds.join(', ')}); list only names the ticket cites`, value }); continue; }
    const own = blockedIds.find((id) => providedBy(all.find((ticket) => ticket.id === id), name));
    if (own) { errors.push({ path: at_, rule: 'dependency', expected: `tickets.json lists ${name} under the blocked ticket ${own} itself (provides), so this ticket builds it: implement it instead of handing it back`, value }); continue; }
    const other = all.find((ticket) => !blockedIds.includes(ticket.id) && providedBy(ticket, name));
    if (other) errors.push({ path: at_, rule: 'dependency', expected: `ticket ${other.id} provides ${name}${prerequisites.has(other.id) ? `: name owner_stage tactical-code with owner_ticket ${other.id}` : ' and is not a prerequisite of the blocked ticket'}; it is not a design gap`, value });
  }
  return errors.length ? errors : null;
}

// to-ticket may hand a gap back to a design stage only with the exact element names the design lacks. Each name must appear in a
// current design document (proof the worker read them) and must not be an accepted nonblocking design follow-up.
async function toTicketHandbackErrors({ root, input, raw }) {
  const list = raw.result.missing_contracts;
  const path = '$.result.missing_contracts';
  if (!Array.isArray(list) || !list.length || !list.every((name) => typeof name === 'string' && contractName(name))) {
    return [{ path, rule: 'required', expected: `a non-empty array of the exact names (contract, endpoint path, port, rule id) that the design documents lack; name the design stage ${raw.result.owner_stage} only with the missing element names`, value: list ?? null, ...(list === undefined ? { missing: true } : {}) }];
  }
  const planSetId = input.context?.plan_set_id;
  const files = [`docs/specs/${planSetId}/tactical-design.md`, ...['technology', 'ui', 'api', 'data'].map((name) => `docs/implementation/${planSetId}/${name}.md`)];
  const docs = SAFE_ID.test(String(planSetId)) ? await Promise.all(files.map((file) => readFile(join(root, file), 'utf8').catch(() => ''))) : [];
  const followups = Array.isArray(input.context?.design_followups) ? input.context.design_followups : [];
  const errors = [];
  const definedService = (name) => /^AS-\d+$/.test(name) && new RegExp(`^\\|\\s*${name}\\s*\\|`, 'm').test(docs[0] ?? '');
  // A list of defined Application Services alone says nothing the design lacks, unless a ticket reviewer gave the design that
  // very row. Next to another element (a rule id, a port) the service only says where that element is wrong.
  const servicesOnly = list.every((value) => definedService(contractName(value)));
  const { designOwnedFindingsText } = await import('./plan-open-work.mjs');
  const designFindings = servicesOnly ? await designOwnedFindingsText({ root, planSetId }) : '';
  for (const [at, value] of list.entries()) {
    const name = contractName(value);
    const at_ = `${path}[${at}]`;
    const followup = followups.find((item) => identifierIn(`${item?.summary ?? ''}\n${item?.evidence ?? ''}`, name));
    if (followup) { errors.push({ path: at_, rule: 'dependency', expected: `${name} is an accepted nonblocking design follow-up (${followup.stage_id}/${followup.owner_stage}): write it into the ticket that touches it as an implementation note; do not hand it back.`, value }); continue; }
    // The Application Service row settles the service itself; which ticket implements it is this stage's own decision.
    if (servicesOnly && !identifierIn(designFindings, name)) { errors.push({ path: at_, rule: 'dependency', expected: `tactical-design.md already defines ${name} in its Application Service table. Which ticket implements it is decided in tickets.json by this stage, also where a design document names another ticket; if the row contradicts a rule or lacks a contract, list that rule id or contract as well`, value }); continue; }
    if (!docs.some((text) => identifierIn(text, name))) errors.push({ path: at_, rule: 'dependency', expected: `${name} does not appear in the design documents (tactical-design.md, technology.md, ui.md, api.md, data.md); list only element names the design documents lack after reading them, spelled as the ticket cites them`, value });
  }
  return errors.length ? errors : null;
}

// missing_contracts names are compared with tickets.json `provides`; a ticket without `provides` (legacy) is not checked.
async function missingContractErrors({ root, input, raw }) {
  const errors = [];
  const blockedIds = input.context?.plan_ids?.length ? input.context.plan_ids : [input.context?.plan_id].filter(Boolean);
  const { readTicketsJson } = await import('./tickets-json.mjs');
  const json = await readTicketsJson(root, input.context?.plan_set_id).catch(() => null);
  const tickets = new Map((Array.isArray(json?.tickets) ? json.tickets : []).map((ticket) => [ticket.id, ticket]));
  const provides = (id) => Array.isArray(tickets.get(id)?.provides) ? tickets.get(id).provides.map(contractName) : null;
  const prerequisites = new Set();
  const walk = (id) => { for (const need of tickets.get(id)?.depends_on || []) if (!prerequisites.has(need)) { prerequisites.add(need); walk(need); } };
  blockedIds.forEach(walk);
  const restored = Boolean(input.context?.restored_changes);
  const noOwner = (name) => restored ? `${name} is referenced by this ticket's own restored changes and no ticket document assigns it elsewhere, so it is this ticket's own work: implement it in this ticket instead of handing it back` : null;
  const entries = [{ base: '$.result', ownerId: raw.result.owner_ticket, list: raw.result.missing_contracts }];
  (Array.isArray(raw.result.other_dependency_gaps) ? raw.result.other_dependency_gaps : []).forEach((other, at) => entries.push({ base: `$.result.other_dependency_gaps[${at}]`, ownerId: other?.owner_ticket, list: other?.missing_contracts }));
  for (const { base, ownerId, list } of entries) {
    if (!Array.isArray(list) || !list.length || !list.every((name) => typeof name === 'string' && contractName(name))) {
      errors.push({ path: `${base}.missing_contracts`, rule: 'required', expected: 'a non-empty array of the exact names of the public contracts this ticket calls that the owner ticket code lacks', value: list ?? null, ...(list === undefined ? { missing: true } : {}) });
      continue;
    }
    for (const [at, raw_] of list.entries()) {
      if (typeof raw_ !== 'string') continue;
      const name = contractName(raw_);
      const path = `${base}.missing_contracts[${at}]`;
      const own = blockedIds.find((id) => provides(id)?.some((p) => contractMatches(name, p)));
      if (own) { errors.push({ path, rule: 'dependency', expected: `tickets.json lists ${name} under the blocked ticket ${own} itself (provides), so this ticket builds it: implement it instead of handing it back`, value: raw_ }); continue; }
      const planSetId = input.context?.plan_set_id;
      if (!provides(ownerId)) {
        // Legacy tickets.json without provides: the ticket documents decide.
        const blockedDoc = blockedIds.find((id) => !provides(id));
        if (blockedDoc && await ownsContract({ root, planSetId, ticketId: blockedDoc, name, tickets }) && !await ownsContract({ root, planSetId, ticketId: ownerId, name, tickets })) {
          errors.push({ path, rule: 'dependency', expected: `the document of the blocked ticket ${blockedDoc} assigns ${name} (owner_ticket ${ownerId}'s document does not), so this ticket builds it: implement it instead of handing it back`, value: raw_ }); continue;
        }
        if (await ownsContract({ root, planSetId, ticketId: ownerId, name, tickets })) continue;
        let other = null;
        for (const id of prerequisites) if (id !== ownerId && await ownsContract({ root, planSetId, ticketId: id, name, tickets })) { other = id; break; }
        if (!other && restored) { errors.push({ path, rule: 'dependency', expected: noOwner(name), value: raw_ }); continue; }
        errors.push({ path, rule: 'dependency', expected: `owner_ticket ${ownerId}'s document does not contain ${name}; ${other ? `${other}'s document does: name ${other} as owner_ticket` : 'no ticket document contains it, so the design may miss it: name the design stage in owner_stage only if the blocked ticket cites it, listing it in result.missing_contracts'}`, value: raw_ });
        continue;
      }
      const ownerProvides = provides(ownerId);
      if (!ownerProvides || ownerProvides.some((p) => contractMatches(name, p))) continue;
      const other = [...prerequisites].find((id) => id !== ownerId && provides(id)?.some((p) => contractMatches(name, p)));
      if (!other && restored) { errors.push({ path, rule: 'dependency', expected: noOwner(name), value: raw_ }); continue; }
      const hint = other ? `${other} provides it: name ${other} as owner_ticket` : 'no ticket provides it, so the design may miss it: name the design stage in owner_stage only if the blocked ticket cites it, listing it in result.missing_contracts';
      errors.push({ path, rule: 'dependency', expected: `owner_ticket ${ownerId} does not provide ${name} (its provides: ${ownerProvides.join(', ') || 'none'}); ${hint}`, value: raw_ });
    }
  }
  return errors;
}

// A completed rerun of owner ticket X (context.required_commit) that commits nothing is legitimate when the blocked result's
// missing_contracts are not X's: the handback was misattributed. Returns the names and the blocked ticket, or null.
export async function misattributedHandback({ root, input }) {
  const ref = (input.input_refs || []).find((item) => item.kind === 'dependency_gap_result');
  const reopen = input.context?.reopen;
  const ownerId = input.context?.required_commit, planSetId = input.context?.plan_set_id;
  if (!ref || !ownerId || !planSetId) return null;
  const directoryOf = (item) => item.base === 'control_session' ? input.context?.control_session_directory || input.session_directory : input.session_directory;
  const blocked = await readSkillSessionJson({ root, session_directory: directoryOf(ref), path: ref.path }).catch(() => null);
  // The blocked ticket comes from the recorded reopen or, on a handback rerun, from the blocked execution's own input.
  const inputRef = (input.input_refs || []).find((item) => item.kind === 'dependency_gap_input');
  const blockedInput = inputRef ? await readSkillSessionJson({ root, session_directory: directoryOf(inputRef), path: inputRef.path }).catch(() => null) : null;
  const blockedIds = blockedInput?.context?.plan_ids?.length ? blockedInput.context.plan_ids : [blockedInput?.context?.plan_id].filter(Boolean);
  const blockedCandidates = reopen?.blocked_plan_id ? [reopen.blocked_plan_id] : blockedIds;
  if (!blockedCandidates.length) return null;
  return misattribution({ root, planSetId, ownerId, blocked, blockedCandidates });
}

// The handback's named contracts that the owner ticket does not own at all: the owner has nothing to add, so the gap is
// the blocked ticket's own work (or the design's). Returns null when the owner owns any of them or nothing is named.
export async function misattribution({ root, planSetId, ownerId, blocked, blockedCandidates }) {
  if (!blocked || !ownerId || !planSetId || !blockedCandidates?.length) return null;
  const names = [blocked?.missing_contracts, ...(Array.isArray(blocked?.other_dependency_gaps) ? blocked.other_dependency_gaps.filter((o) => o?.owner_ticket === ownerId).map((o) => o.missing_contracts) : [])]
    .filter(Array.isArray).flat().filter((name) => typeof name === 'string' && contractName(name)).map(contractName);
  if (!names.length || blocked.owner_ticket !== ownerId) return null;
  for (const name of names) if (await ownsContract({ root, planSetId, ticketId: ownerId, name })) return null;
  let blockedId = blockedCandidates[0];
  for (const id of blockedCandidates) {
    let owns = false;
    for (const name of names) if (await ownsContract({ root, planSetId, ticketId: id, name })) { owns = true; break; }
    if (owns) { blockedId = id; break; }
  }
  const owners = [];
  for (const name of names) owners.push(await ownsContract({ root, planSetId, ticketId: blockedId, name }) ? blockedId : null);
  const assigned = names.filter((name, at) => owners[at]);
  const unassigned = names.filter((name, at) => !owners[at]);
  const feedback = `Ticket ${ownerId}'s document does not own ${names.join(', ')}. ${assigned.length ? `${assigned.join(', ')} ${assigned.length > 1 ? 'are' : 'is'} assigned by ${blockedId}'s ticket document: implement ${assigned.length > 1 ? 'them' : 'it'} in ${blockedId}. ` : ''}${unassigned.length ? `No ticket document contains ${unassigned.join(', ')}: if it is really missing, hand back to the design stage (owner_stage) only if the blocked ticket cites it, listing it in result.missing_contracts.` : ''}`.trim();
  return { names, blockedId, feedback };
}

export async function recordMisattributedFeedback({ root, planSetId, blockedId, feedback }) {
  await recordOwnerGaps({ root, planSetId, entries: [{ owner_ticket: blockedId, gap: feedback }] });
}

async function recordPendingGaps({ root, input, blockedPlan, owner, others }) {
  try {
    const seen = new Set([owner]);
    const entries = [];
    for (const other of others.slice(0, 6)) {
      if (!other || typeof other.owner_ticket !== 'string' || seen.has(other.owner_ticket)) continue;
      seen.add(other.owner_ticket);
      entries.push({ owner_ticket: other.owner_ticket, gap: String(other.gap ?? '') });
    }
    if (!entries.length) return false;
    const dir = join(root, '.io/runtime/orchestrator');
    const path = join(dir, 'pending-ticket-gaps.json');
    const current = await readFile(path, 'utf8').then(JSON.parse, () => ({}));
    await mkdir(dir, { recursive: true });
    await writeFile(path, JSON.stringify({ ...current, [`${input.context?.plan_set_id}/${blockedPlan}`]: entries }, null, 2));
    return true;
  } catch { return false; }
}

const ownerGapKey = (planSetId, owner) => `${planSetId}/@owner/${owner}`;

// Gaps handed to tickets that have not completed yet, keyed by the owner ticket; consumed when that ticket is dispatched.
export async function recordOwnerGaps({ root, planSetId, entries }) {
  const dir = join(root, '.io/runtime/orchestrator');
  const path = join(dir, 'pending-ticket-gaps.json');
  const current = await readFile(path, 'utf8').then(JSON.parse, () => ({}));
  for (const entry of entries.slice(0, 7)) {
    if (!entry || typeof entry.owner_ticket !== 'string') continue;
    const key = ownerGapKey(planSetId, entry.owner_ticket);
    const gap = String(entry.gap ?? '').slice(0, 1200);
    const list = Array.isArray(current[key]) ? current[key] : [];
    if (gap && !list.includes(gap)) current[key] = [...list, gap];
  }
  await mkdir(dir, { recursive: true });
  await writeFile(path, JSON.stringify(current, null, 2));
}

export async function takeOwnerGaps({ root, planSetId, ids }) {
  try {
    const path = join(root, '.io/runtime/orchestrator/pending-ticket-gaps.json');
    const current = await readFile(path, 'utf8').then(JSON.parse, () => null);
    if (!current) return {};
    const taken = {};
    for (const id of ids) {
      const key = ownerGapKey(planSetId, id);
      if (Array.isArray(current[key]) && current[key].length) { taken[id] = current[key]; delete current[key]; }
    }
    if (Object.keys(taken).length) await writeFile(path, JSON.stringify(current, null, 2));
    return taken;
  } catch { return {}; }
}

async function ticketOwner({ root, input, owner }) {
  const blockedIds = input.context?.plan_ids?.length ? input.context.plan_ids : [input.context?.plan_id].filter(Boolean);
  const { ticketReadiness } = await import('./tactical-tickets.mjs');
  const tickets = new Map((await ticketReadiness({ root, planSetId: input.context?.plan_set_id })).map((ticket) => [ticket.plan_id, ticket]));
  if (!tickets.has(owner)) return { why: 'it names no ticket of this plan set' };
  if (blockedIds.includes(owner)) return { why: 'it is the blocked ticket itself' };
  const dependsOn = (id, seen = new Set()) => (tickets.get(id)?.depends_on || []).some((need) => need === owner || !seen.has(need) && dependsOn(need, seen.add(need)));
  const blockedPlan = blockedIds.find((id) => dependsOn(id));
  if (!blockedPlan) return { why: `${blockedIds.join(', ')} does not depend on it` };
  // Not completed (stale refresh or planned): readiness already runs it before the blocked ticket, so no reopen is needed.
  if (tickets.get(owner).status !== 'completed') return { blockedPlan, pending: true };
  return { blockedPlan };
}

// Reopen of a completed dependency ticket: tactical-code runs again for that ticket alone. No stage becomes stale.
export async function resolveTicketReopen({ root, session, state, blockedExecutionId, allowRepeated }) {
  const stage = WORKTREE_STAGE.TACTICAL_CODE;
  const blocked = state.stages?.[stage];
  if (blocked?.execution_id !== blockedExecutionId || state.current_stage !== stage || blocked.status !== 'blocked' || blocked.code !== 'DEPENDENCY_INCOMPLETE' || !blocked.result_ref) {
    throw refusal(`Reopen refused: ${blockedExecutionId} is not the latest blocked / DEPENDENCY_INCOMPLETE result of ${stage}`, 'A dependency ticket is reopened only for the latest blocked tactical-code result that names it.', ['node .harness/scripts/harness-context.mjs']);
  }
  const running = Object.entries(state.stages).find(([, entry]) => entry?.status === 'running');
  if (running) throw refusal(`Reopen refused: ${running[0]} is still running`, 'A stage cannot be reopened while another stage runs.', [`Wait for its native subagent, then run finish for ${running[1].execution_id}`]);
  const resultSession = await resolveSkillSession(root, blocked.result_session_directory || session);
  const result = await readSkillSessionJson({ root, session_directory: resultSession, path: blocked.result_ref });
  const { findExecutionInput } = await import('./execution-input.mjs');
  const { input } = await findExecutionInput(root, blockedExecutionId);
  const park = await parkHandback({ root, input, raw: { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result } });
  if (park && !park.errors.length) {
    const { parkForeignChanges } = await import('./parked-changes.mjs');
    parkForeignChanges({ root, planSetId: input.context?.plan_set_id, ownerTicket: park.owner, fromTicket: park.blockedId, paths: park.paths });
    return { readiness_dispatch: input.context?.plan_set_id };
  }
  const owner = result.owner_ticket;
  const { blockedPlan, why, pending } = result.owner_stage === stage ? await ticketOwner({ root, input, owner }) : { why: `the result names ${result.owner_stage} as owner` };
  if (!blockedPlan) throw refusal(`Reopen refused: ${owner ?? 'no ticket'} cannot be reopened for this block`, `result.owner_ticket must name a completed dependency of the blocked ticket: ${why}.`, ['node .harness/scripts/harness-context.mjs']);
  if (pending) {
    // The prerequisite reruns through readiness before the blocked ticket; its gaps are delivered with that dispatch. Not a reopen pair.
    const entries = [{ owner_ticket: owner, gap: String(result.dependency_gap || result.summary || '') }, ...(Array.isArray(result.other_dependency_gaps) ? result.other_dependency_gaps : [])];
    await recordOwnerGaps({ root, planSetId: input.context?.plan_set_id, entries });
    return { readiness_dispatch: input.context?.plan_set_id };
  }
  // The owner's ticket owns none of the named contracts: rerunning it cannot add them. Hand the finding to the blocked
  // ticket and dispatch through readiness instead of a reopen.
  const blockedCandidates = input.context?.plan_ids?.length ? input.context.plan_ids : [input.context?.plan_id].filter(Boolean);
  const wrong = await misattribution({ root, planSetId: input.context?.plan_set_id, ownerId: owner, blocked: result, blockedCandidates }).catch(() => null);
  if (wrong) {
    await recordMisattributedFeedback({ root, planSetId: input.context?.plan_set_id, blockedId: wrong.blockedId, feedback: wrong.feedback });
    return { readiness_dispatch: input.context?.plan_set_id };
  }
  const ownGap =(typeof result.dependency_gap === 'string' && result.dependency_gap.trim()) || result.summary;
  const gap = ownGap;
  const pair = [`${stage}:${blockedPlan}`, `${stage}:${owner}`];
  assertReopenAllowed({ state, blockedStage: pair[0], ownerStage: pair[1], blockedExecutionId, allowRepeated, gap, command: launchCommand(stage, `--reopen-for ${blockedExecutionId} --allow-repeated-reopen true`) });
  const others = Array.isArray(result.other_dependency_gaps) ? result.other_dependency_gaps : [];
  const recorded = others.length ? await recordPendingGaps({ root, input, blockedPlan, owner, others }) : false;
  const feedback = `Ticket ${blockedPlan} is blocked because the completed ticket ${owner} left out something its design assigns to it. Add it in ${owner}'s code, verify it and request a commit; a completed result without a new commit is rejected. Gap: ${gap}${recorded ? ` Other prerequisites also lack code this ticket needs; they are resumed next, so fix only ${owner} now.` : ''}`;
  return { owner_stage: stage, blocked_stage: stage, blocked_execution_id: blockedExecutionId, blocked_result_ref: blocked.result_ref, blocked_result_base: resultSession === session ? 'session' : 'control_session', mark: [], stale: { rerun_order: [stage] }, pair, owner_ticket: owner, blocked_plan_id: blockedPlan, gap, feedback };
}

export async function resolveReopen({ root, session, state, ownerStage: namedOwner, blockedExecutionId, allowRepeated = false }) {
  // A handback naming a merged-away stage (e.g. requirements-fix) reopens the stage that now covers it.
  const ownerStage = typeof namedOwner === 'string' ? canonicalStageId(namedOwner) : namedOwner;
  const stages = state.stages || {};
  if (!SAFE_ID.test(blockedExecutionId || '')) throw refusal('Reopen refused: invalid blocked execution id', '--reopen-for takes the execution_id of the blocked stage result that names this stage as owner.', ['node .harness/scripts/harness-context.mjs shows the blocked stage and its execution_id']);
  if (ownerStage === WORKTREE_STAGE.TACTICAL_CODE && state.stages?.[WORKTREE_STAGE.TACTICAL_CODE]?.execution_id === blockedExecutionId) return resolveTicketReopen({ root, session, state, blockedExecutionId, allowRepeated });
  const ownerIndex = REWIND_STAGES.indexOf(ownerStage);
  if (ownerIndex < 0) throw refusal(`Reopen refused: ${ownerStage} cannot be reopened`, `Only the requirements, tactical design and tactical implementation stages up to to-ticket can be reopened forward (${REWIND_STAGES.join(' → ')}).`, ['node .harness/scripts/harness-context.mjs'], 'Report that the blocked result names a stage that cannot be reopened, and wait for the user.');
  // Deferred design gaps: the blocked ticket's execution may no longer be the latest tactical-code result.
  const deferredSet = deferredSetOf(root, blockedExecutionId);
  // A deferral in an accepted batch result is reopened from its own record: that run's stage entry is not blocked.
  const ownPair = Object.entries(stages).find(([, entry]) => entry?.execution_id === blockedExecutionId);
  const ownEntry = ownPair?.[1];
  // A deferred entry whose own stage lies outside the reopen flow (a frontend ticket stage) is the synthetic tactical-code block.
  const outsideFlow = Boolean(ownPair) && !REOPEN_FLOW.includes(ownPair[0]);
  const synthetic = deferredSet && (outsideFlow || !(ownEntry?.status === 'blocked' && ownEntry.code === 'DEPENDENCY_INCOMPLETE')) ? deferredSet.entries.find((entry) => entry.execution_id === blockedExecutionId) ?? null : null;
  const found = synthetic ? [WORKTREE_STAGE.TACTICAL_CODE, { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result_ref: synthetic.result_ref, result_session_directory: synthetic.result_session_directory }] : Object.entries(stages).find(([, entry]) => entry?.execution_id === blockedExecutionId);
  if (!found) throw refusal(`Reopen refused: no stage has execution ${blockedExecutionId} as its latest result`, 'The blocked execution was replaced by a newer one, or the id is mistyped.', ['node .harness/scripts/harness-context.mjs shows the current blocked stage and its execution_id']);
  const [blockedStage, blocked] = found;
  const blockedIndex = REOPEN_FLOW.indexOf(blockedStage);
  if (blockedIndex <= ownerIndex) throw refusal(`Reopen refused: ${blockedStage} does not come after ${ownerStage}`, `A stage is reopened only for a later stage that is blocked on it; ${blockedStage} is ${blockedIndex < 0 ? 'outside the rewindable flow' : 'not later in the flow'}.`, ['node .harness/scripts/harness-context.mjs']);
  if (!synthetic && (state.current_stage !== blockedStage || blocked.status !== 'blocked' || blocked.code !== 'DEPENDENCY_INCOMPLETE' || !blocked.result_ref)) {
    throw refusal(`Reopen refused: ${blockedStage} is ${describe(blocked)}, not its latest blocked / DEPENDENCY_INCOMPLETE result`, 'The order guard allows a reopen only while the latest result of a later stage is blocked / DEPENDENCY_INCOMPLETE naming this owner.', ['node .harness/scripts/harness-context.mjs']);
  }
  const running = Object.entries(stages).find(([, entry]) => entry?.status === 'running');
  if (running) throw refusal(`Reopen refused: ${running[0]} is still running`, 'A stage cannot be reopened while another stage runs.', [`Wait for its native subagent, then run finish for ${running[1].execution_id}`]);
  // A later stale result already awaits revalidation. Only active downstream results and publication count.
  // Publication is a historical baseline. A verified dependency block can reopen its
  // exact owner and reconcile that baseline after the design has been reviewed again.
  const counts = (id) => stages[id]?.stale ? false : PUBLICATION_STAGES.includes(id) ? Boolean(stages[id] && stages[id].status !== 'completed')
    : id === WORKTREE_STAGE.TO_TICKET ? isCurrentStage(stages[id])
    : Boolean(stages[id] && !stages[id].stale);
  // A later stage that finished before the blocked stage last started was built on the blocked stage's older output (the
  // user revised the blocked stage after it): it is not a current result, and the reopen reruns it after the blocked stage.
  const blockedStart = Date.parse(blocked.started_at || '');
  const outdated = (id) => Number.isFinite(blockedStart) && stages[id]?.status === 'completed' && !stages[id].stale && Date.parse(stages[id].finished_at || stages[id].updated_at || '') < blockedStart;
  const laterOutdated = blockedStage === WORKTREE_STAGE.TACTICAL_CODE ? [] : REWIND_STAGES.slice(blockedIndex + 1).filter(outdated);
  const started = blockedStage === WORKTREE_STAGE.TACTICAL_CODE ? null : [...REWIND_STAGES.slice(blockedIndex + 1), ...PUBLICATION_STAGES].find((id) => counts(id) && !outdated(id));
  if (started) throw refusal(`Reopen refused: ${started} has already started`, `A current downstream result (${started}) is still active. Reopen or invalidate it through the recorded dependency chain before changing its inputs.`, [], 'Use the latest blocked execution that names the exact owner; preserve the publication and implementation history for reconciliation.');
  const resultSession = await resolveSkillSession(root, blocked.result_session_directory || session);
  const result = await readSkillSessionJson({ root, session_directory: resultSession, path: blocked.result_ref });
  const named = canonicalStageId(result.owner_stage);
  if (typeof named !== 'string' || !REWIND_STAGES.includes(named)) {
    throw refusal(`Reopen refused: the ${blockedStage} result names no owner_stage`, `A blocked / DEPENDENCY_INCOMPLETE result must name the earliest stage that owns the gap in result.owner_stage; ${blockedStage} (execution ${blockedExecutionId}) did not.`, [launchCommand(blockedStage, "--feedback 'Return blocked / DEPENDENCY_INCOMPLETE again, naming the earliest upstream stage that owns the gap in result.owner_stage and the gap in result.dependency_gap.'")], 'If the stage still names no owner, report the block to the user.');
  }
  if (named !== ownerStage && !deferredSet?.entries.some((entry) => canonicalStageId(entry.owner_stage) === ownerStage)) throw refusal(`Reopen refused: ${blockedStage} names ${named} as the owner, not ${ownerStage}`, 'Only the stage that the blocked result names may be reopened for it.', [launchCommand(named, `--reopen-for ${blockedExecutionId}`)]);
  if (!isCurrentStage(stages[ownerStage])) throw refusal(`Reopen refused: ${ownerStage} is ${describe(stages[ownerStage])}`, 'The owner is reopened from a finished, current result. A stage that is stale or unfinished is run through the normal order instead.', [launchCommand(ownerStage)]);
  const between = REOPEN_FLOW.slice(ownerIndex + 1, blockedIndex);
  const mark = between.filter((id) => stages[id]?.status === 'completed' && stages[id].code === 'OK');
  const rerunOrder = [ownerStage, ...between.filter((id) => stages[id]), blockedStage, ...laterOutdated];
  const gap = (typeof result.dependency_gap === 'string' && result.dependency_gap.trim()) || result.summary;
  assertReopenAllowed({ state, blockedStage, ownerStage, blockedExecutionId, allowRepeated, gap, command: launchCommand(ownerStage, `--reopen-for ${blockedExecutionId} --allow-repeated-reopen true`) });
  const deferredItems = deferredSet ? boundedGaps(deferredSet.entries.filter((entry) => entry.execution_id !== blockedExecutionId)).map((entry) => ({ owner_stage: canonicalStageId(entry.owner_stage), gap: entry.gap })) : [];
  // Every gap the same review found, tagged by owner; owners after the reopened one get theirs in their own stale re-run.
  const reviewed = [...(await (await import('./tactical-contract-review.mjs')).tacticalContractFindings({ root, executionId: blockedExecutionId })).map((item) => ({ owner_stage: canonicalStageId(item.owner_stage), gap: item.dependency_gap.trim() })), ...deferredItems.filter((item) => item.gap !== gap)];
  const gaps = reviewed.length && !reviewed.some((item) => item.owner_stage === ownerStage && item.gap === gap) ? [{ owner_stage: ownerStage, gap }, ...reviewed] : reviewed;
  const pending = {};
  for (const item of gaps) if (item.owner_stage !== ownerStage && rerunOrder.includes(item.owner_stage) && !pending[item.owner_stage]?.includes(item.gap)) (pending[item.owner_stage] ||= []).push(item.gap);
  const blockedInput = blockedStage === WORKTREE_STAGE.TACTICAL_CODE ? await (await import('./execution-input.mjs')).findExecutionInput(root, blockedExecutionId).catch((error) => { if (error.code === 'ENOENT') return null; throw error; }) : null;
  const blockedPlan = blockedInput?.input?.context?.plan_id;
  // Reopen scope: the rerun of a design owner may change only the gap rows and their direct callers/callees (null scope: no lock).
  let reopenScope = null, scopeNote = '';
  if (['requirements', 'tactical-design', 'interface'].includes(ownerStage)) {
    const rs = await import('./reopen-scope.mjs');
    const planSet = await readFile(join(session, 'worktree.json'), 'utf8').then((text) => parseWorktreeRecord(text).plan_set_id).catch(() => null);
    if (planSet) {
      const docs = (await import('./tactical-contract-review.mjs')).tacticalContractDocuments(planSet);
      const texts = await rs.readDocuments(Object.fromEntries(docs.map((d) => [d, join(root, d)])));
      const found = rs.computeReopenScope({ gapTexts: [gap, ...gaps.map((item) => item.gap)], gapIds: gaps.flatMap((item) => gapIds(item.gap)), texts });
      if (found) { reopenScope = { ids: found.ids, reason: found.reason }; scopeNote = `\n\n${rs.scopeFeedback(reopenScope)}`; }
    }
  }
  const stale = { owner_stage: ownerStage, blocked_stage: blockedStage, reopened_for: blockedExecutionId, rerun_order: rerunOrder, marked_at: new Date().toISOString(), ...(Object.keys(pending).length ? { pending_gaps: pending } : {}), ...(blockedPlan ? { blocked_plan_id: blockedPlan } : {}), ...(reopenScope ? { reopen_scope: reopenScope } : {}) };
  return { owner_stage: ownerStage, blocked_stage: blockedStage, blocked_execution_id: blockedExecutionId, blocked_result_ref: blocked.result_ref, blocked_result_base: resultSession === session ? 'session' : 'control_session', mark: [...mark, blockedStage, ...laterOutdated], stale, gap, ...(reopenScope ? { reopen_scope: reopenScope } : {}), feedback: reopenFeedback({ ownerStage, blockedStage, blockedExecutionId, gap, rerunOrder, gaps }) + scopeNote };
}

// The stale stages of a state, in flow order; empty when nothing is stale.
export const staleStages = (state) => REOPEN_FLOW.filter((id) => state?.stages?.[id]?.stale);
