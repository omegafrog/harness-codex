// ADR-016 D11: every gate rejection a stage worker receives carries { code, why, fix }.
// `fix` names a command to run or a concrete location (file, section, id) to change. It is built from the
// structured data a gate already records on each error (path, id, owner_stage) and the document the code checks.

const REQ = 'requirements.md';
const SA = 'stakeholder-analysis.md';
const TD = 'tactical-design.md';
const API = 'api.md';
const UI = 'ui.md';
const MAP = 'CONTEXT-MAP.md';
const TECH = 'technology.md';
const DATA = 'data.md';

const codes = (document, list) => Object.fromEntries(list.map((code) => [code, Object.freeze({ document })]));

// Registry of every code the stage gates emit, with the document a worker edits to resolve it.
export const GATE_ERROR_CODES = Object.freeze({
  // requirements-document-gate
  ...codes(REQ, ['BIZ_ALLOCATION_MALFORMED', 'BIZ_REQUIREMENT_DUPLICATE_ID', 'BIZ_REQUIREMENT_INCOMPLETE', 'DECISION_COVERAGE_INCOMPLETE', 'DUPLICATE_FIELD', 'EXCEPTION_NOT_FAILURE', 'GAP_REVIEW_INCOMPLETE', 'REQUIREMENTS_NOT_FIXED']),
  // stakeholder-analysis-gate
  ...codes(SA, ['ANCHORED_CANDIDATE_EXCLUDED', 'DISCUSSION_MISSING', 'DISCUSSION_STALE', 'INTENT_CHECK_MISSING', 'INTENT_DRIFT', 'INTENT_UNCONFIRMED', 'ROUND_MISSING', 'QUESTION_MISSING', 'ISSUE_UNDECIDED', 'CANDIDATE_ANCHOR_INVALID', 'CANDIDATE_ANCHOR_MISSING', 'CANDIDATE_DEFERS_DECISION', 'CANDIDATE_SOURCE_MISSING', 'DEFERRED_QUESTION_DROPPED', 'DEFERRED_QUESTION_PENDING', 'DEFERRED_TARGET_MISSING', 'OBSERVATION_ANCHOR_MISSING', 'OPEN_FACTS_MISSING', 'OPEN_FACT_ACCESS_MISSING', 'OPEN_FACT_INVALID', 'OPEN_FACT_MISFILED', 'OPEN_FACT_UNRESOLVED', 'RECOMMENDED_SCENARIO_MISSING', 'REQUESTED_FEATURES_MISSING', 'REQUESTED_FEATURES_NOT_EXTRACTED', 'REQUESTED_FEATURES_UNDECOMPOSED', 'REQUESTED_FEATURE_ASKED', 'REQUESTED_FEATURE_NOT_QUOTED', 'REQUESTED_FEATURE_SOURCE_MISSING', 'REQUESTER_MISSING']),
  OPEN_FACT_NOT_REFLECTED: Object.freeze({ document: REQ }),
  DECISION_NOT_REFLECTED: Object.freeze({ document: REQ }),
  GOAL_NOT_REFLECTED: Object.freeze({ document: REQ }),
  REWRITE_RULE_LOST: Object.freeze({ document: REQ }),
  REWRITE_COPIED: Object.freeze({ document: REQ }),
  DOCUMENT_MISSING: Object.freeze({ document: null }),
  // question-convergence
  QUESTION_ALREADY_ANSWERED: Object.freeze({ document: null }),
  // domain-model-gate
  ...codes(TD, ['BIZ_UNMAPPED', 'BOUNDARY_DECISION_INCOMPLETE', 'BOUNDARY_DECISION_MISSING', 'BOUNDARY_TABLE_MISSING', 'CLASS_DIAGRAM_ARTIFACT_INVALID', 'CONTEXT_DESIGN_FORMAT_MISSING', 'CROSS_AGGREGATE_NO_DECISION', 'DECISION_KIND_INVALID', 'DECISION_NO_SOURCE', 'INTEGRATION_BOUNDARY_MISSING', 'MODEL_NAME_NOT_ENGLISH', 'MULTI_AGGREGATE_TRANSACTION', 'RELATIVE_LINK_BROKEN', 'RULE_COVERAGE_CONTEXT_UNKNOWN', 'RULE_COVERAGE_DUPLICATE', 'RULE_COVERAGE_METHOD_UNKNOWN', 'RULE_COVERAGE_MISSING', 'RULE_COVERAGE_MODEL_UNKNOWN', 'RULE_COVERAGE_RULE_UNKNOWN', 'RULE_NO_ENFORCEMENT', 'RULE_NO_OWNER', 'SAGA_WITHOUT_EVENTUAL', 'SECTION_MISSING', 'REQUIREMENT_UNCOVERED', 'UNTRACED_ITEM']),
  CONTEXT_MAP_DELIVERY_MISMATCH: Object.freeze({ document: MAP }),
  // design-freeze-gate
  ...codes(API, ['CALLER_NOT_BIZ_ACTOR', 'PLACEHOLDER_REMAINS']),
  ...codes(UI, ['UI_FIELD_NOT_IN_RESPONSE', 'UI_FIELD_UNKNOWN_AS']),
  ...codes(TECH, ['TECHNOLOGY_COVERAGE_INCOMPLETE', 'TECHNOLOGY_COVERAGE_MISSING']),
  ...codes(DATA, ['DATA_DECISION_INCOMPLETE', 'DATA_INTERFACE_UNDECLARED']),
  // stage-gates (violations carry their own path)
  // write guard and finish ownership check (ADR-016 D2, D6; the error carries its own path)
  ...codes(null, ['UNOWNED_STAGE_DOCUMENT', 'WRITE_JSON_INVALID', 'WRITE_TABLE_COLUMNS_MISSING']),
  // requirements.json schema and passes guard (ADR-016 D5)
  ...codes('requirements.json', ['REQUIREMENTS_JSON_INVALID', 'REQUIREMENTS_PASSES_FORBIDDEN', 'REQUIREMENTS_ITEM_REMOVED', 'REQUIREMENTS_FIELD_LOCKED']),
  // strategic-map: what leaves requirements.md must be in its own document (the diagram error carries its own path)
  BIZ_CONTEXT_MISSING: Object.freeze({ document: MAP }),
  // tickets.json schema (ADR-016 D14)
  ...codes('tickets.json', ['TICKETS_JSON_INVALID', 'TICKETS_DEPENDENCY_UNKNOWN', 'TICKETS_DEPENDENCY_CYCLE', 'TICKETS_BIZ_UNKNOWN', 'TICKETS_BIZ_UNCOVERED']),
  ...codes('requirements.md', ['REQUIREMENTS_MD_STALE', 'REQUIREMENTS_LAYOUT']),
  ...codes(null, ['missing_artifact', 'invalid_artifact', 'missing_diagram_source', 'missing_diagram_link', 'missing_diagram_artifact', 'invalid_diagram_artifact', 'decision_review_required']),
});

const text = (value) => (typeof value === 'string' ? value.trim() : '');

// Builds the concrete fix location from structured fields only.
export function fixFor(error, { document = null } = {}) {
  if (!error || typeof error !== 'object') return '';
  const target = text(error.path) || GATE_ERROR_CODES[error.code]?.document || text(document);
  const parts = [];
  if (target) parts.push(`Edit ${target}`);
  if (text(error.id)) parts.push(`${parts.length ? 'at' : 'Fix'} ${error.id}`);
  if (error.context) parts.push(`${parts.length ? 'in context' : 'Fix context'} ${error.context}${error.cell ? ` cell ${JSON.stringify(error.cell)}` : ''}`);
  if (text(error.owner_stage)) parts.push(`(owned by ${error.owner_stage}; when that is your stage or a section of its guide, repair it yourself now; only when it is an earlier stage, return blocked / DEPENDENCY_INCOMPLETE with owner_stage ${error.owner_stage})`);
  return parts.join(' ');
}

// Shared constructor: a gate error without a fix is a programming error.
export function gateError({ code, why, fix, ...rest }) {
  if (!text(code) || !text(why) || !text(fix)) throw new Error(`Gate error requires non-empty code, why and fix: ${JSON.stringify({ code, why, fix })}`);
  return { code, why, fix, message: rest.message ?? why, ...rest };
}

// Normalizes an error a gate emitted into { code, why, fix, ...original }.
export function withFix(error, options = {}) {
  if (typeof error === 'string') return gateError({ code: options.code || 'GATE_REJECTED', why: error, fix: options.fix || fixFor({}, options) || 'Re-read the gate instruction and correct the stage output it names' });
  const why = text(error.why) || text(error.message) || (error.cell ? `Malformed cell in ${error.context}` : '') || String(error.code ?? 'gate rejection');
  const fix = text(error.fix) || fixFor(error, options) || text(options.fix) || 'Re-read the gate instruction and correct the stage output it names';
  return gateError({ ...error, code: error.code || options.code || 'GATE_REJECTED', why, fix });
}
