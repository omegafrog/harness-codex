import { migrateTrackerPublishStage, publicationDone } from './runner-publication.mjs';
// Stage ids that a worktree record or an execution state may name. `spec-me`, `architecture-spec` and `architecture-review`
// are retired: no workflow runs them and their guides are removed. Their ids stay valid only so that the record of a
// worktree created by an older Harness still parses; nothing can start them (`spec-me` is refused by name, the others have no
// skill document any more).
export const WORKTREE_STAGE = Object.freeze({
  AGGREGATE_DESIGN: 'aggregate-design',
  APPLICATION_SERVICE: 'application-service',
  ARCHITECTURE_REVIEW: 'architecture-review',
  ARCHITECTURE_SPEC: 'architecture-spec',
  ATTENTION_SPAN: 'attention-span',
  BOUNDED_CONTEXT: 'bounded-context',
  CODE_RESEARCH: 'code-research',
  CODE_REVIEW: 'code-review',
  CODEBASE_DESIGN: 'codebase-design',
  CONTEXT_BOUNDARY: 'context-boundary',
  TACTICAL_DESIGN: 'tactical-design',
  CORRECT: 'correct',
  DDD_DESIGN: 'ddd-design',
  DISCOVER: 'discover',
  DIAGNOSING_BUGS: 'diagnosing-bugs',
  DOMAIN_MODEL: 'domain-model',
  DOMAIN_MODELING: 'domain-modeling',
  // Legacy id: the domain-service stage was merged into aggregate-design. State entries and results of older Harness versions
  // may still name it, so it stays a valid id; it is in no flow list and nothing can start it.
  DOMAIN_SERVICE: 'domain-service',
  E2E_TEST: 'e2e-test',
  ELI5: 'eli5',
  EVALUATE_HARNESS: 'evaluate-harness',
  EVENT_STORMING: 'event-storming',
  FRONTEND_DESIGN: 'frontend-design',
  FRONTEND_DESIGN_BRIEF: 'frontend-design-brief',
  FRONTEND_IMPLEMENTATION: 'frontend-implementation',
  FRONTEND_FIGMA: 'frontend-figma',
  FRONTEND_IMPLEMENT: 'frontend-implement',
  FRONTEND_VISUAL_REVIEW: 'frontend-visual-review',
  GH_OPEN_PR: 'gh-open-pr',
  GRILL_WITH_DOCS: 'grill-with-docs',
  GRILLING: 'grilling',
  HARNESS_MAINTENANCE: 'harness-maintenance',
  HARNESS_RECOVER: 'harness-recover',
  IMPLEMENT: 'implement',
  IMPLEMENT_WRAPPER: 'implement-wrapper',
  // Legacy id: the integration-design stage was merged into context-boundary; it stays a valid id, in no flow list.
  INTEGRATION_DESIGN: 'integration-design',
  KNOWLEDGE_HARVEST: 'knowledge-harvest',
  MAINTAIN_VERIFICATION: 'maintain-verification',
  PLAN_REVIEW: 'plan-review',
  PLANTUML_DIAGRAMS: 'plantuml-diagrams',
  PRODUCT_SPEC: 'product-spec',
  REQUIREMENTS: 'requirements',
  REQUIREMENTS_FIX: 'requirements-fix',
  SESSION_WORKTREE: 'session-worktree',
  SETUP: 'setup',
  SPEC_ME: 'spec-me',
  SPEC_REVIEW: 'spec-review',
  STAKEHOLDER_ANALYSIS: 'stakeholder-analysis',
  SUBDOMAIN_CANDIDATES: 'subdomain-candidates',
  SUBDOMAIN_CLASSIFICATION: 'subdomain-classification',
  SYNC_CONTRACTS: 'sync-contracts',
  TO_TICKET: 'to-ticket',
  TACTICAL_CODE: 'tactical-code',
  TACTICAL_API: 'tactical-api',
  TACTICAL_DATA: 'tactical-data',
  TACTICAL_UI: 'tactical-ui',
  TACTICAL_TECHNOLOGY: 'tactical-technology',
  INTERFACE: 'interface',
  UBIQUITOUS_LANGUAGE: 'ubiquitous-language',
  VICTORIALOGS_LOCAL_SETUP: 'victorialogs-local-setup',
  WORKFLOW_COMPOSE: 'workflow-compose',
  WORKTREE_CREATE: 'worktree-create',
});

// The requirements flow runs first, in order. Every stage fills the plan set's living requirements.md, so
// the runner commits, stores and canonicalizes them alike. A new stage joins the flow by taking its place in this list.
// ADR-016 D3a: the requirements flow runs the merged stages; the old ids are parts (MERGED_STAGE_PARTS).
export const REQUIREMENTS_STAGES = Object.freeze([WORKTREE_STAGE.DISCOVER, WORKTREE_STAGE.REQUIREMENTS]);

// ADR-016 D3a: the merged requirements stages and the old stages they replace, in order. A merged stage owns the union of
// its parts' documents and runs their checks (harness-check --section <part>). The old ids stay readable as aliases.
export const MERGED_STAGE_PARTS = Object.freeze({
  [WORKTREE_STAGE.DISCOVER]: Object.freeze([WORKTREE_STAGE.STAKEHOLDER_ANALYSIS]),
  [WORKTREE_STAGE.REQUIREMENTS]: Object.freeze([WORKTREE_STAGE.REQUIREMENTS_FIX, WORKTREE_STAGE.BOUNDED_CONTEXT]),
  // ADR-016 D3b: one tactical design stage does the four former stages' sections in order.
  [WORKTREE_STAGE.TACTICAL_DESIGN]: Object.freeze([
    WORKTREE_STAGE.DOMAIN_MODEL,
    WORKTREE_STAGE.AGGREGATE_DESIGN,
    WORKTREE_STAGE.APPLICATION_SERVICE,
    WORKTREE_STAGE.CONTEXT_BOUNDARY,
  ]),
  // ADR-016 D3c: one interface stage does the four former tactical implementation decision stages' sections in order.
  [WORKTREE_STAGE.INTERFACE]: Object.freeze([
    WORKTREE_STAGE.TACTICAL_TECHNOLOGY,
    WORKTREE_STAGE.TACTICAL_API,
    WORKTREE_STAGE.TACTICAL_DATA,
  ]),
});
export const MERGED_REQUIREMENTS_STAGES = Object.freeze([WORKTREE_STAGE.DISCOVER, WORKTREE_STAGE.REQUIREMENTS]);
// The former tactical design stages, in order: the parts of tactical-design.
export const TACTICAL_DESIGN_PARTS = MERGED_STAGE_PARTS[WORKTREE_STAGE.TACTICAL_DESIGN];
// The parts of a merged stage, or the id alone.
export const stagePartsOf = (id) => MERGED_STAGE_PARTS[id] ?? [id];
// The merged stage an old requirements stage id belongs to, or the id itself.
// True when `stage` is one of `ids` or a merged stage with a part in `ids`: one place for skill-keyed checks.
export const stageCovers = (stage, ids) => stagePartsOf(stage).some((id) => (typeof ids === 'string' ? [ids] : [...ids]).includes(id)) || (typeof ids === 'string' ? ids === stage : [...ids].includes(stage));
// Retired part ids that no merged stage lists any more but saved state still carries.
// Business activities, terms and grouping are settled in `requirements`; discover ends with the user's decisions.
const RETIRED_PART_STAGES = Object.freeze({
  'tactical-ui': 'interface',
  [WORKTREE_STAGE.SUBDOMAIN_CANDIDATES]: WORKTREE_STAGE.REQUIREMENTS,
  [WORKTREE_STAGE.UBIQUITOUS_LANGUAGE]: WORKTREE_STAGE.REQUIREMENTS,
  [WORKTREE_STAGE.EVENT_STORMING]: WORKTREE_STAGE.REQUIREMENTS,
  [WORKTREE_STAGE.SUBDOMAIN_CLASSIFICATION]: WORKTREE_STAGE.REQUIREMENTS,
});
export const mergedStageId = (id) => Object.entries(MERGED_STAGE_PARTS).find(([, parts]) => parts.includes(id))?.[0] ?? RETIRED_PART_STAGES[id] ?? id;

// Reads a stage map written with the old requirements ids under the merged ids. A merged stage is completed only when
// every part is current; then it carries the last part's execution (so requirements approval records, which name the
// bounded-context execution, stay valid). Otherwise it gets a pending entry and runs from the start with the existing documents
// as input. Old entries stay as they are. Returns the same object when nothing changes.
export function migrateMergedRequirementsStages(stages) {
  let next = stages;
  for (const [merged, parts] of Object.entries(MERGED_STAGE_PARTS)) {
    if (!next || next[merged] || !parts.some((id) => next[id])) continue;
    // Partly done: the merged stage gets a pending entry so `next` reruns it and never skips past it.
    // It keeps the requirements approval receipt and a reopen mark of any part, so a started design is not asked or rechecked again.
    if (!parts.every((id) => isCurrentStage(next[id]))) {
      // An in-flight part (its worker launched before the merge) becomes the merged stage's running execution, so `next`
      // finishes it, relays its questions or relaunches a dead worker, and never starts a later stage.
      const running = parts.find((id) => next[id]?.status === 'running');
      if (running) { next = { ...next, [merged]: { ...next[running], migrated_from: [...parts] } }; continue; }
      const approval = parts.map((id) => next[id]?.requirements_approval).find(Boolean);
      const stale = parts.map((id) => next[id]?.stale).find(Boolean);
      next = { ...next, [merged]: { status: 'pending', ...(approval ? { requirements_approval: approval } : {}), ...(stale ? { stale } : {}), migrated_from: [...parts] } };
      continue;
    }
    const last = next[parts.at(-1)];
    // The requirements approval receipt was recorded on the first tactical stage (domain-model): keep it on the merged entry.
    const approval = parts.map((id) => next[id]?.requirements_approval).find(Boolean);
    next = { ...next, [merged]: { ...last, ...(approval ? { requirements_approval: approval } : {}), migrated_from: [...parts] } };
  }
  // Reopen marks written with old owner ids point at the merged stage that now runs.
  const mapMark = (mark) => mark && typeof mark === 'object' && (mergedStageId(mark.owner_stage) !== mark.owner_stage || mark.rerun_order?.some((id) => mergedStageId(id) !== id))
    ? { ...mark, owner_stage: mergedStageId(mark.owner_stage), ...(Array.isArray(mark.rerun_order) ? { rerun_order: [...new Set(mark.rerun_order.map(mergedStageId))] } : {}) } : mark;
  for (const [id, entry] of Object.entries(next ?? {})) {
    const stale = mapMark(entry?.stale);
    if (stale !== entry?.stale) next = { ...next, [id]: { ...entry, stale } };
  }
  return next;
}
export const REQUIREMENTS_REVISION_STAGES = Object.freeze(REQUIREMENTS_STAGES.filter((id) => ![WORKTREE_STAGE.UBIQUITOUS_LANGUAGE, WORKTREE_STAGE.EVENT_STORMING].includes(id)));

// The plan set document that the tactical design stages fill, one section each. It is named for the flow, not for the first
// stage: a user instruction about the `domain-model` stage then cannot read as an instruction about a file.
export const TACTICAL_DESIGN_DOCUMENT = 'tactical-design.md';
// What an earlier Harness called it. A plan set that still holds it is renamed by the runner when a tactical stage input is
// prepared (migrateLegacyTacticalDesign). `docs/architecture/domain-model.md` is the project's model index and is never renamed.
export const LEGACY_TACTICAL_DESIGN_DOCUMENT = 'domain-model.md';
// The current path of a plan set document that an earlier Harness recorded under the legacy name (an artifact of a finished
// stage), or the path itself. Records of finished stages are never rewritten; a read of one follows the rename instead.
export const currentTacticalDesignPath = (path) => typeof path === 'string'
  ? path.replace(/^(docs\/specs\/[A-Za-z0-9][A-Za-z0-9._-]*\/)domain-model\.md$/, `$1${TACTICAL_DESIGN_DOCUMENT}`)
  : path;

// Retired stage ids that an older record may name, with the stage that took over their duties.
// integration-design only reviewed and routed work back, so a gap it owned belongs to application-service, the earliest stage that
// edits the Application Service rows and ports it checked; context-boundary is a review and cannot take handbacks.
const LEGACY_STAGE_ALIASES = Object.freeze({
  [WORKTREE_STAGE.DOMAIN_SERVICE]: WORKTREE_STAGE.AGGREGATE_DESIGN,
  [WORKTREE_STAGE.INTEGRATION_DESIGN]: WORKTREE_STAGE.APPLICATION_SERVICE,
});
export const canonicalStageId = (id) => mergedStageId(LEGACY_STAGE_ALIASES[id] ?? id);

// The tactical design flow runs after the requirements flow (bounded-context fixes requirements.md), one stage per step. Every stage fills its own
// section of the plan set's tactical-design.md, so the runner commits and stores them alike.
// ADR-016 D3b: the four former stages run as the parts of one stage.
export const TACTICAL_DESIGN_STAGES = Object.freeze([WORKTREE_STAGE.TACTICAL_DESIGN]);

// This independent flow follows completed tactical design. It is deliberately not part of PRE_SPEC_STAGES:
// restarting requirements must never restore or remove application code. The settled decisions (technology, UI handoff,
// API, data) feed the ticket split (`to-ticket`), the user approves the plan set before the runner publishes it,
// and `tactical-code` then implements the published tickets one by one.
export const TACTICAL_IMPLEMENTATION_STAGES = Object.freeze([
  // ADR-016 D3c: technology, UI handoff, API and data run as the parts of `interface`.
  WORKTREE_STAGE.INTERFACE,
  WORKTREE_STAGE.TO_TICKET,
  WORKTREE_STAGE.TACTICAL_CODE,
]);

// Finished pre-publication tactical implementation stages the user may ask to revise (`revise <stage-id>`). Publication and code stages are excluded.
export const TACTICAL_IMPLEMENTATION_REVISION_STAGES = Object.freeze(TACTICAL_IMPLEMENTATION_STAGES.slice(0, TACTICAL_IMPLEMENTATION_STAGES.indexOf(WORKTREE_STAGE.TO_TICKET) + 1));

// A stage result counts only while it is completed/OK and no upstream rewind marked it stale (`entry.stale`, see stage-reopen.mjs).
export const isCurrentStage = (entry) => entry?.status === 'completed' && entry.code === 'OK' && !entry.stale;

// Starting the stage after a tactical design stage needs the user's approval of that stage's current result.
export const DESIGN_APPROVAL_PAIRS = Object.freeze([
  [WORKTREE_STAGE.INTERFACE, WORKTREE_STAGE.TO_TICKET],
]);
export const DESIGN_APPROVAL_CHAIN = Object.freeze(DESIGN_APPROVAL_PAIRS.flat());

export const designApprovalSource = (stageId) => DESIGN_APPROVAL_PAIRS.find(([, target]) => target === stageId)?.[0] ?? null;

// True when the stage already holds approval of its predecessor's current execution. A start recorded before approvals
// existed has no receipt and counts when it began after the predecessor finished.
export function designApprovalCovers(stages, stageId) {
  const entry = stages?.[stageId];
  const source = stages?.[designApprovalSource(stageId)];
  if (!entry?.execution_id || !source?.execution_id) return false;
  if (entry.design_approval) return entry.design_approval.execution_id === source.execution_id;
  return !entry.stale && Date.parse(entry.started_at || entry.finished_at) >= Date.parse(source.finished_at);
}

// The stage that waits for the user's approval of `sourceId`, or null.
export function designApprovalTarget(stages, sourceId) {
  const target = DESIGN_APPROVAL_PAIRS.find(([source]) => source === sourceId)?.[1];
  if (!target || !isCurrentStage(stages?.[sourceId])) return null;
  return isCurrentStage(stages?.[target]) || designApprovalCovers(stages, target) ? null : target;
}

export const pendingDesignApproval = (stages) => DESIGN_APPROVAL_PAIRS.map(([id]) => designApprovalTarget(stages, id)).find(Boolean) ?? null;

// The approved design cannot start its target while the target waits for a revision of an earlier stage.
const REVISION_CODES = ['SPEC_REVISION_REQUIRED', 'PLAN_REVISION_REQUIRED', 'IMPLEMENTATION_REVISION_REQUIRED'];
const timeOf = (value) => Date.parse(value) || 0;
// The one check for "is this result current": a stale mark older than the stage's latest result does not outdate it,
// and a result older than its stale mark is waiting to run again, so it blocks nothing.
export const isCurrentResult = (entry) => !entry?.stale || timeOf(entry.finished_at || entry.updated_at) > timeOf(entry.stale.marked_at);
// A design approval target's revision wait is also outdated once the design stage it was built on completed again after it:
// it blocks nothing, and the target starts over after the user approves the new design result.
export function isSupersededRevision(stages, stageId) {
  const entry = stages?.[stageId];
  const waiting = Boolean(entry && ['waiting', 'action_required'].includes(entry.status) && REVISION_CODES.includes(entry.code));
  // A failed final E2E waits on IMPLEMENTATION_REVISION_REQUIRED until the tactical-code correction it triggered completes
  // OK after it; that wait is then outdated, so approving the correction is not refused and e2e-test can run again.
  if (stageId === 'e2e-test') {
    const code = stages?.['tactical-code'];
    const decisionWait = Boolean(entry && ['waiting', 'action_required'].includes(entry.status) && entry.code === 'USER_DECISION_REQUIRED');
    return (waiting && entry.code === 'IMPLEMENTATION_REVISION_REQUIRED' || decisionWait) && isCurrentStage(code)
      && timeOf(code.finished_at) > timeOf(entry.finished_at || entry.updated_at);
  }
  const source = stages?.[designApprovalSource(stageId)];
  return waiting && isCurrentStage(source) && timeOf(source.finished_at) > timeOf(entry.finished_at || entry.updated_at);
}
export const isCurrentStageResult = (stages, stageId) => isCurrentResult(stages?.[stageId]) && !isSupersededRevision(stages, stageId);
export function designTargetBlocker(stages, sourceId) {
  const target = DESIGN_APPROVAL_PAIRS.find(([source]) => source === sourceId)?.[1];
  const entry = target ? stages?.[target] : null;
  if (!entry || entry.status !== 'waiting' || !REVISION_CODES.includes(entry.code) || !isCurrentStageResult(stages, target)) return null;
  return { stage: target, code: entry.code, owner: entry.stale?.owner_stage ?? null };
}

// A stage that completed before it absorbed another stage's duties has never produced them. Unless the old stage completed with OK,
// that result is stale and the stage re-runs in order. aggregate-design absorbed domain-service and context-boundary absorbed
// integration-design. Completions of a merged stage carry `merged_duties`. Returns the same object when nothing changes.
export const MERGED_DUTIES_REOPEN = 'merged-domain-service';
export const MERGED_INTEGRATION_REOPEN = 'merged-integration-design';
const MERGES = Object.freeze([
  { survivor: WORKTREE_STAGE.AGGREGATE_DESIGN, absorbed: WORKTREE_STAGE.DOMAIN_SERVICE, reopened_for: MERGED_DUTIES_REOPEN, reason: 'merged_domain_service' },
  { survivor: WORKTREE_STAGE.CONTEXT_BOUNDARY, absorbed: WORKTREE_STAGE.INTEGRATION_DESIGN, reopened_for: MERGED_INTEGRATION_REOPEN, reason: 'merged_integration_design' },
]);
export function legacyMergedStages(stages, now = new Date().toISOString()) {
  // Legacy merges are read on the old part entries before they collapse into tactical-design: a stale part keeps the
  // merged stage from migrating as completed, so tactical-design runs again.
  let next = stages;
  for (const { survivor, absorbed, reopened_for, reason } of MERGES) {
    const entry = next?.[survivor];
    if (!isCurrentStage(entry) || entry.merged_duties === true) continue;
    const legacy = next[absorbed];
    if (legacy?.status === 'completed' && legacy.code === 'OK') continue;
    const rerunOrder = TACTICAL_DESIGN_PARTS.slice(TACTICAL_DESIGN_PARTS.indexOf(survivor)).filter((id, index) => index === 0 || next[id]);
    const mark = { owner_stage: survivor, blocked_stage: rerunOrder.at(-1), reopened_for, rerun_order: rerunOrder, marked_at: now, reason };
    next = { ...next, [survivor]: { ...entry, stale: mark } };
    for (const id of rerunOrder.slice(1)) if (isCurrentStage(next[id])) next[id] = { ...next[id], stale: mark };
  }
  return migrateTrackerPublishStage(migrateMergedRequirementsStages(next), now);
}

export function tacticalImplementationOrderViolation(stages, stageId) {
  stages = legacyMergedStages(stages);
  const index = TACTICAL_IMPLEMENTATION_STAGES.indexOf(canonicalStageId(stageId));
  if (index < 0) return null;
  const missingDesign = TACTICAL_DESIGN_STAGES.find((id) => !isCurrentStage(stages?.[id]));
  if (missingDesign) return `${stageId} requires completed/OK tactical design stage ${missingDesign}`;
  if (index === 0) {
    return null;
  }
  const required = TACTICAL_IMPLEMENTATION_STAGES.slice(0, index).find((id) => !isCurrentStage(stages?.[id]));
  if (!required) {
    // ADR-016 D3c: the runner publishes after the user approves the completed to-ticket; no code before that.
    if (index > TACTICAL_IMPLEMENTATION_STAGES.indexOf('to-ticket') && !publicationDone(stages)) {
      return `${stageId} cannot start before the plan set is published: approve the completed to-ticket, then run harness.mjs next`;
    }
    return null;
  }
  const stale = stages?.[required]?.stale;
  return stale
    ? `${stageId} cannot start before ${required}: its result is stale because ${stale.owner_stage} was reopened for ${stale.blocked_stage}. Re-run the stale stages in order: ${stale.rerun_order.join(' → ')}`
    : `${stageId} cannot start before ${required}: complete it with completed/OK first`;
}


// Requirements and tactical design stages, in order: the one list that commit, restart, stored-input and result
// canonicalization wiring read. A new stage joins the flow by taking its place in one of the two lists above.
export const PRE_SPEC_STAGES = Object.freeze([...REQUIREMENTS_STAGES, ...TACTICAL_DESIGN_STAGES]);

// Stages that can own a forward-reopened gap. stage-reopen also revalidates publication and implementation when tactical-code
// discovers a gap after publication; those two stages are consumers, not eligible owners in this list.
export const REWIND_STAGES = Object.freeze([
  ...PRE_SPEC_STAGES,
  ...TACTICAL_IMPLEMENTATION_STAGES.slice(0, TACTICAL_IMPLEMENTATION_STAGES.indexOf(WORKTREE_STAGE.TO_TICKET) + 1),
]);

const hasRecordedResult = (entry) => Boolean(entry?.result_ref || entry?.attempts?.some((attempt) => attempt?.result_ref));

// These stages run in order, so a stage starts only after every earlier stage completed with OK. Returns the
// first earlier stage that has not, or null when `stageId` may start. The check only reads the recorded stages: an
// orchestrator holding old instructions cannot skip a stage that a newer Harness inserted into the flow.
// - A legacy spec-me state is checked after the final tactical-design stage for migration safety.
// - A stage that already recorded a result is a resume, a user revision or a revision return of started work: it started
//   when the flow allowed it, so the answer, feedback and revision paths keep working for it.
export function nextRequiredPreSpecStage(stages, stageId) {
  stages = legacyMergedStages(stages);
  const index = stageId === WORKTREE_STAGE.SPEC_ME ? PRE_SPEC_STAGES.length : PRE_SPEC_STAGES.indexOf(stageId);
  // A stale stage is re-run in order: the resume exemption does not apply to it.
  if (index < 0) return null;
  if (hasRecordedResult(stages?.[stageId]) && !stages[stageId].stale && !PRE_SPEC_STAGES.slice(0, index).some((id) => stages?.[id]?.stale)) return null;
  if (stageId === WORKTREE_STAGE.SPEC_ME && !PRE_SPEC_STAGES.some((id) => stages?.[id])) return null;
  return PRE_SPEC_STAGES.slice(0, index).find((id) => !isCurrentStage(stages?.[id])) ?? null;
}

// The refusal message names the stage the flow needs next. A stage that an earlier Harness started out of order is
// still recorded without a result, so the message also names the supported way to discard it.
export function preSpecOrderViolation(stages, stageId) {
  const required = nextRequiredPreSpecStage(stages, stageId);
  if (!required) return null;
  const recorded = stages?.[stageId];
  if (recorded?.stale || stages?.[required]?.stale) {
    const { owner_stage: owner, blocked_stage: blocked, rerun_order: order } = (recorded?.stale || stages[required].stale);
    return `${stageId} cannot start before ${required}: ${required} is ${stages[required]?.stale ? 'stale' : stages?.[required]?.status || 'not started'}${stages[required]?.stale ? `, because ${owner} was reopened for ${blocked}` : ''}. Re-run the stale stages in order (${(order || []).join(' → ')}); ${required} is next.`;
  }
  const status = stages?.[required]?.status;
  return `${stageId} cannot start before ${required}: the flow runs ${PRE_SPEC_STAGES.join(' → ')} in order, and ${required} is ${status ? `${status}${stages[required].code ? `/${stages[required].code}` : ''}, not completed/OK` : 'not started'}. Complete ${required} next.${recorded ? ` ${stageId} is already recorded as ${recorded.status} without a result, so it was started out of order. After its native run has ended and its Codex session is closed, discard it with: node .harness/scripts/harness-prepare-input.mjs --stage-id ${stageId} --discard-out-of-order true` : ''}`;
}
