// Check BIZ field uniqueness before result acceptance and require defined INV, EX and AC entries at coverage completion.
import { withoutUserEdits } from './requirements-edits.mjs';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { sessionOutputPath, stageExecutionPaths } from './session-output.mjs';
import { executionInputAbsolutePath, findExecutionInput, planSetIdOf } from './execution-input.mjs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { clean, outsideFences, parseTables, rowCells } from './structure-model.mjs';
import { decisionsNotCarried, decisionsToCarry, redecidedIssues } from './discussion-result.mjs';
import { planSetDocument, readContextAllocation, stakeholderAnalysisSkipped } from './domain-model-gate.mjs';
import { ACCESS_KIND, openFactRows } from './stakeholder-analysis-gate.mjs';
import { REQUIREMENTS_STAGES, WORKTREE_STAGE, isCurrentStage, canonicalStageId, mergedStageId, stageCovers, migrateMergedRequirementsStages } from './worktree-stages.mjs';
import { specArtifactPath } from './worktrees.mjs';
import { REQUIREMENTS_RENDER_COMMAND, bizHandEdits, bizMarkdownMismatch, renderRequirementsMarkdown } from './requirements-json.mjs';
import { isReaderLayout, layoutProblems, withoutRuleLinks, withRuleLinks } from './requirements-layout.mjs';
import { leftOut, misshapen, copiedRules, isFormerLayout, keepRewrite, readRewriteMap, rewriteReport, settleRewrite } from './requirements-rewrite.mjs';
import { bareItems, bareRequirements, convertContextMap, CONTEXT_MAP, subdomainRows, workspaceStrategyErrors } from './strategic-map.mjs';
import { settleUserSources } from './stage-answers.mjs';
import { RERUN_FEEDBACK } from './answer-text.mjs';
import { committedRequirements, committedText, joinRequirements, readFullRequirements, requirementsReviewPath, splitRequirements, writeSplitRequirements, REQUIREMENTS_REVIEW_DOCUMENT } from './requirements-review.mjs';
import { AGENT_SOURCE, DEFAULT_KINDS, agentDefaults, USER_SOURCE, decisionKey, defaultErrors, defaultKinds, labelDefaults, mustAsk } from './requirement-defaults.mjs';
import { recordFormatNotes } from './format-notes.mjs';
import { requirementsFingerprint, sameFingerprint } from './requirements-approval-carry.mjs';
import { readSkillSessionJson } from './stage-runtime.mjs';

const BIZ_HEADING = /^###[ \t]+(BIZ-\d+)\b/;
const FIELD = /^- ([^:：\n]+?)\s*[:：]/;
const SECTION_END = /^#{1,3}[ \t]/;

// An exception that only says the action is not offered, or that is marked NOT_APPLICABLE, is no failure path (EXCEPTION_NOT_FAILURE).
// Its observable outcome words (the user is told, the request is refused, the item is not shown ...) make it a real exception.
export const NOT_OFFERED = /제공(?:되지|하지) 않|동작이 없|기능이 없/;
export const FAILURE_OUTCOME = /안내|알린|알려|알림|오류|에러|거절|거부|실패|차단|보이지 않|표시하지 않|표시되지 않|나타나지 않|막는다|막힌다|취소|중단/;
export const notFailureException = (description) => /NOT_APPLICABLE/.test(description) || (NOT_OFFERED.test(description) && !FAILURE_OUTCOME.test(description));

// The older `### 6.5 조회·표시 점검` (BIZ | 자료 | 항목 | 판정 | 근거) is kept only so a document that already holds a complete one is not reopened (see allowLegacy).
// The current table is `### 6.5 업무 결정 점검` (BIZ | 축 | 대상 | 판정 | 근거), work-type neutral; see decisionCoverageErrors.
export const DISPLAY_ITEMS = ['데이터 출처', '표시 항목', '누락·부분 데이터', '빈 상태', '불러오기 실패'];
const DISPLAY_NEEDS_EX = new Set(['누락·부분 데이터', '불러오기 실패']);
const VAGUE_REASON = /요청(?:에|문에|서)?\s*(?:도\s*)?(?:없|언급|명시|포함되)|요청되지|미정|후속|추후|나중|향후|TBD|TODO|논의 필요|정해지지 않|결정되지 않/i;
const DEFINED_ID = /^[ \t]*(?:[-*][ \t]+|\d+[.)][ \t]+)?(?:(?:업무 규칙|예외 시나리오|완료 조건|정상 시나리오)[ \t]*[:：][ \t]*)?((?:SC|INV|EX|AC)-\d+)\b/;
const isDisplayTable = (table) => ['BIZ', '항목', '판정', '근거'].every((column) => table.header.includes(column));

function decisionSources(lines) {
  const start = lines.findIndex((line) => /^##[ \t]+7\. 출처 기록\s*$/.test(line));
  if (start < 0) return new Map();
  const end = lines.findIndex((line, index) => index > start && /^##[ \t]+/.test(line));
  // Rows appended after a blank line still belong to the table.
  const section = lines.slice(start + 1, end < 0 ? lines.length : end).filter((line, at, all) => line.trim() || !(/^\|/.test(all.slice(0, at).findLast((other) => other.trim()) ?? '') && /^\|/.test(all.slice(at).find((other) => other.trim()) ?? ''))).join('\n');
  const records = parseTables(section).filter((table) => ['ID', '출처', '참조'].every((column) => table.header.includes(column))).flatMap((table) => table.rows);
  return new Map(records.map((row) => [clean(row.ID), `${clean(row['출처'])} ${clean(row['참조'])}`.trim()]).filter(([id]) => id));
}

// `### 공통 규칙` holds a rule that several BIZ share, once. A BIZ that names its id owns it like a rule of its own.
const COMMON_RULES = /^###[ \t]+공통 규칙[ \t]*$/;
function commonRules(lines) {
  const rules = new Map();
  let inside = false;
  for (const line of lines) {
    if (SECTION_END.test(line)) inside = COMMON_RULES.test(line);
    const id = inside ? DEFINED_ID.exec(line)?.[1] : null;
    if (id) rules.set(id, line);
  }
  return rules;
}

export function bizBlocks(lines) {
  const blocks = [];
  const common = commonRules(lines);
  const sources = decisionSources(lines);
  let current = null;
  for (const line of lines) {
    const heading = BIZ_HEADING.exec(line);
    if (heading || (current && SECTION_END.test(line))) {
      current = heading ? { id: heading[1], fields: new Map(), defined: new Set(), definitions: new Map(), sources, field: null } : null;
      if (current) blocks.push(current);
      continue;
    }
    if (!current) continue;
    const defined = DEFINED_ID.exec(line);
    if (defined) { current.defined.add(defined[1]); current.definitions.set(defined[1], line); }
    for (const [id, rule] of common) if (new RegExp(`\\b${id}\\b`).test(line) && !current.defined.has(id)) { current.defined.add(id); current.definitions.set(id, rule); }
    const field = FIELD.exec(line);
    if (field) current.field = field[1].trim();
    if (current.field) current.fields.set(current.field, `${current.fields.get(current.field) ?? ''}\n${field ? line.replace(FIELD, '') : line}`);
  }
  return blocks;
}

// The judgement shared by the 6.5 and 6.6 rows: 확정 cites ids defined in that BIZ; 해당 없음 gives a business reason. Returns the problem or null.
const sourceOf = (block, id) => `${block?.sources?.get(id) ?? ''} ${block?.definitions.get(id) ?? ''}`;
// 확정 cites ids defined in that BIZ; 기본값 (when allowed) cites ids whose definition is sourced as the agent's own interpretation;
// 해당 없음 gives a business reason. Returns the problem or null.
// 6.1 as a table (ID | 구분 | 내용 | 근거): the 제외 rows carry NG-xx ids. A prose 6.1 has none.
function scopeRows(lines) {
  const start = lines.findIndex((line) => /^###[ \t]+6\.1\b/.test(line));
  if (start < 0) return [];
  const end = lines.findIndex((line, index) => index > start && /^#{1,3}[ \t]/.test(line));
  const rows = [];
  for (const line of lines.slice(start + 1, end < 0 ? lines.length : end)) {
    const cells = rowCells(line);
    if (cells.length >= 3 && /^NG-\d+$/.test(cells[0]) && cells[1] === '제외') rows.push({ id: cells[0], text: cells[2] });
  }
  return rows;
}
const nonGoalIds = (lines) => new Set(scopeRows(lines).map((row) => row.id));

function judgmentProblem(block, judgment, basis, prefix, { allowDefault = false, ng = null, notes = null } = {}) {
  if (judgment === '확정' || (allowDefault && judgment === '기본값')) {
    const cited = basis.match(/\b(?:SC|INV|EX|AC)-\d+\b/g) ?? [];
    const missing = cited.filter((id) => !block.defined.has(id));
    if (!cited.length && judgment === '기본값' && basis.replace(/^[\s—–-]+/, '')) return null;
    if (!cited.length) return `${prefix}판정 ${judgment} needs the ids (INV, EX, AC, SC) of this BIZ that settle it in 근거${judgment === '기본값' ? ', or the decision itself in one sentence' : ''}.`;
    if (missing.length) return `${prefix}근거 cites ${missing.join(', ')}, which ${missing.length > 1 ? 'are' : 'is'} not defined in ${block.id}.`;
    if (judgment === '기본값' && !cited.some((id) => sourceOf(block, id).includes(AGENT_SOURCE))) return `${prefix}판정 기본값 needs a cited id recorded as \`${AGENT_SOURCE}\` in section 7 출처 기록; a decision the user made is 확정.`;
    return null;
  }
  if (judgment === '해당 없음') {
    const cites = ng ? basis.match(/\bNG-\d+\b/g) ?? [] : [];
    if (cites.length) {
      const absent = cites.filter((id) => !ng.has(id));
      return absent.length ? `${prefix}근거 cites ${absent.join(', ')}, which ${absent.length > 1 ? 'are' : 'is'} not a 제외 row of 6.1 (NG_NOT_IN_SCOPE). Add the row to 6.1 or cite an existing NG id.` : null;
    }
    const reason = basis.replace(/^해당 없음\s*[—–-]?\s*/, '');
    if (!reason.trim()) return `${prefix}판정 해당 없음 needs a business reason.`;
    if (reason.split(/\s+/).filter(Boolean).length < 4 || VAGUE_REASON.test(reason)) { notes?.push({ gate: 'requirements-document', code: 'DECISION_COVERAGE_INCOMPLETE', why: `${prefix}해당 없음 reason is short or vague` }); return null; }
    if (false) return `${prefix}판정 해당 없음 needs a business reason of more than a few words. A missing or open decision ("요청에 없음", 미정, 후속) is asked as a question, not skipped.`;
    return null;
  }
  return `${prefix}판정 "${judgment}" must be 확정${allowDefault ? ', 기본값' : ''} or 해당 없음${judgment === '미정' ? '; 미정 is provisional and is not accepted at completion' : ''}.`;
}

// Resources: 데이터 출처 and 불러오기 실패 have one row per resource the BIZ's screens need (자료) and both items cover the same set; the other three
// items have one row per BIZ with 자료 `전체`. The gate cannot know the true resource list; the independent reviewer checks it (missing_resources).
const PER_RESOURCE = new Set(['데이터 출처', '불러오기 실패']);
export const WHOLE = '전체';
export const normalizeResource = (value) => clean(value).toLowerCase().replace(/[\s·,，、()（）]+/g, '');
const OLD_SHAPE = 'The `### 6.5 조회·표시 점검` table has no 자료 column (the old shape BIZ | 항목 | 판정 | 근거). Use BIZ | 자료 | 항목 | 판정 | 근거: 데이터 출처 and 불러오기 실패 get one row per resource the BIZ\'s screens need (for example the source a notification is built from and the list it is sent to), both items covering the same resources; 표시 항목, 누락·부분 데이터 and 빈 상태 stay one row per BIZ with 자료 `전체`.';

// Legacy shape only (kept for allowLegacy and for bounded-context, which checks a table that exists).
export function displayCoverageErrors({ requirements, lines = outsideFences(requirements), required = true }) {
  const tables = parseTables(requirements).filter(isDisplayTable);
  if (!tables.length) return required ? [{ code: 'DECISION_COVERAGE_INCOMPLETE', message: 'requirements.md has no `### 6.5 조회·표시 점검` table (BIZ | 자료 | 항목 | 판정 | 근거). Add one row per BIZ for each of: ' + DISPLAY_ITEMS.join(', ') + ' (데이터 출처 and 불러오기 실패 once per resource the BIZ needs). Ask every unresolved row as a concrete question in one USER_DECISION_REQUIRED batch; ask only the high-impact ones (grilling GUIDE, Decide whether to ask).', owner_stage: WORKTREE_STAGE.REQUIREMENTS }] : [];
  const errors = [];
  const report = (id, message) => errors.push({ code: 'DECISION_COVERAGE_INCOMPLETE', id, message, owner_stage: WORKTREE_STAGE.REQUIREMENTS });
  // A table of the old shape is refused at requirements-fix completion and exempt at bounded-context completion like the other 6.5 rules.
  if (tables.some((table) => !table.header.includes('자료'))) return required ? [{ code: 'DECISION_COVERAGE_INCOMPLETE', message: OLD_SHAPE, owner_stage: WORKTREE_STAGE.REQUIREMENTS }] : [];
  const rows = tables.flatMap((table) => table.rows);
  const blocks = bizBlocks(lines);
  for (const row of rows) {
    if (!blocks.some((block) => block.id === clean(row.BIZ))) report(clean(row.BIZ), `6.5 has a row for ${clean(row.BIZ) || '(no BIZ)'}, which is not a BIZ of this document.`);
    else if (!DISPLAY_ITEMS.includes(clean(row['항목']))) report(clean(row.BIZ), `6.5 row of ${clean(row.BIZ)} names the item "${clean(row['항목'])}"; the items are exactly ${DISPLAY_ITEMS.join(', ')}.`);
  }
  for (const block of blocks) {
    const resources = new Map();
    for (const item of DISPLAY_ITEMS) {
      const found = rows.filter((row) => clean(row.BIZ) === block.id && clean(row['항목']) === item);
      const whole = (message) => report(block.id, `${block.id} 6.5 "${item}": ${message}`);
      if (!found.length) { whole('there is no row. Add it (판정 확정 or 해당 없음) or, when the decision is open, ask it as a question.'); continue; }
      if (!PER_RESOURCE.has(item) && (found.length > 1 || normalizeResource(found[0]['자료']) !== normalizeResource(WHOLE))) { whole(`keep exactly one row for the BIZ with 자료 \`${WHOLE}\`; only 데이터 출처 and 불러오기 실패 have one row per resource.`); continue; }
      const seen = new Set();
      for (const row of found) {
        const resource = clean(row['자료']);
        const label = PER_RESOURCE.has(item) ? ` (자료 ${resource || '(none)'})` : '';
        const fail = (message) => report(block.id, `${block.id} 6.5 "${item}"${label}: ${message}`);
        if (!resource) { fail('the 자료 cell is empty; name the resource this row judges.'); continue; }
        if (seen.has(normalizeResource(resource))) { fail('the resource appears more than once for this item; keep one row.'); continue; }
        seen.add(normalizeResource(resource));
        const judgment = clean(row['판정']);
        if (judgment === '미정') { fail('판정 미정 is provisional and is not accepted at completion; settle it (확정 or 해당 없음) or ask it as a question.'); continue; }
        const basis = clean(row['근거']);
        const problem = judgmentProblem(block, judgment, basis, `${block.id} 6.5 "${item}"${label}: `);
        if (problem) { report(block.id, problem); continue; }
        if (judgment === '확정' && DISPLAY_NEEDS_EX.has(item) && !(basis.match(/\b(?:SC|INV|EX|AC)-\d+\b/g) ?? []).some((id) => id.startsWith('EX-'))) fail('판정 확정 needs at least one EX of this BIZ in 근거 (the exception that says what happens).');
      }
      if (PER_RESOURCE.has(item)) resources.set(item, new Set(found.map((row) => normalizeResource(row['자료'])).filter(Boolean)));
    }
    const [source, failure] = [resources.get('데이터 출처'), resources.get('불러오기 실패')];
    if (source && failure && ([...source].some((name) => !failure.has(name)) || [...failure].some((name) => !source.has(name)))) report(block.id, `${block.id} 6.5: 데이터 출처 and 불러오기 실패 must cover the same 자료 (resources); one of them lacks a resource the other judges.`);
  }
  return errors;
}

// ---- 6.5 업무 결정 점검 (current shape) -----------------------------------------------------------------------------------
// BIZ | 축 | 대상 | 판정 | 근거. Eight axes every business use case is walked through, whatever kind of work it is. 입력·출처 and 실패 have one row per
// 대상 (each input the BIZ depends on) and cover the same set; the other axes have one row with 대상 `전체`. 판정: 확정 (ids of that BIZ),
// 기본값 (ids whose definition is sourced as the agent's interpretation, listed for the approval), 해당 없음 (business reason),
// 미정 (provisional, refused at completion). The gate cannot know the true 대상 list; the independent reviewer checks it.
const NO_ID_ANY = /\b(?:SC|INV|EX|AC)-\d+\b/;
export const DECISION_AXES = ['입력·출처', '결과', '대상 판정', '대상 없음', '실패', '중복·재실행', '권한·공개', '보존·되돌림'];
const AXIS_PER_TARGET = new Set(['입력·출처', '실패']);
const AXIS_NEVER_NA = new Set(['입력·출처', '결과']);
const AXIS_NEVER_DEFAULT = new Set(['입력·출처', '권한·공개']);
const isDecisionTable = (table) => ['BIZ', '축', '대상', '판정', '근거'].every((column) => table.header.includes(column));
const isLegacyDisplay = (table) => isDisplayTable(table) && table.header.includes('자료');
const LEGACY_AXIS = { '데이터 출처': '입력·출처', '표시 항목': '결과', '누락·부분 데이터': '대상 판정', '빈 상태': '대상 없음', '불러오기 실패': '실패' };
export const axisOf = (name) => LEGACY_AXIS[clean(name)] ?? clean(name);
// The 6.5 rows of either shape as { biz, axis, target, judgment, basis }.
export const decisionRows = (requirements) => parseTables(requirements).flatMap((table) => isDecisionTable(table)
  ? table.rows.map((row) => ({ biz: clean(row.BIZ), axis: clean(row['축']), target: clean(row['대상']), judgment: clean(row['판정']), basis: clean(row['근거']) }))
  : isLegacyDisplay(table) ? table.rows.map((row) => ({ biz: clean(row.BIZ), axis: axisOf(row['항목']), target: clean(row['자료']), judgment: clean(row['판정']), basis: clean(row['근거']) })) : []);
// The exact (biz, axis, target) keys the gap reviewer must return one `rows` entry for: every non-`미정` 6.5 row, as the gate matches them.
// The rules the agent decided alone; the reviewer returns one `defaults` entry for each.
export const gapReviewDefaults = (requirements) => agentDefaults(bizBlocks(outsideFences(requirements)));
export const gapReviewRows = (requirements) => decisionRows(requirements).filter((row) => row.judgment !== '미정').map(({ biz, axis, target }) => ({ biz, axis: axisOf(axis), target }));
const has65Shape = (requirements) => {
  const tables = parseTables(requirements);
  return tables.some(isDecisionTable) ? 'new' : tables.some(isLegacyDisplay) ? 'legacy' : tables.some(isDisplayTable) ? 'oldest' : 'none';
};
const NEW_65 = 'requirements.md has no `### 6.5 업무 결정 점검` table (BIZ | 축 | 대상 | 판정 | 근거). Add it: per BIZ one row for each axis of ' + DECISION_AXES.join(', ') + ' (입력·출처 and 실패 once per 대상, i.e. per input the BIZ depends on, covering the same set; the other axes 대상 `전체`). 판정 확정 (ids of that BIZ), 기본값 (the decision in one sentence, or an id sourced `요청 해석(에이전트 제안)`), 해당 없음 (business reason). Ask each high-impact open row in one USER_DECISION_REQUIRED batch (grilling GUIDE, Decide whether to ask).';

export const canonAxis = (name) => DECISION_AXES.find((axis) => axis.replace(/[\s·.,]+/g, '') === clean(name).replace(/[\s·.,]+/g, '')) ?? clean(name);
export function decisionCoverageErrors({ requirements, lines = outsideFences(requirements), required = true, notes = [] }) {
  const tables = parseTables(requirements).filter(isDecisionTable);
  const errors = [];
  const report = (id, message) => errors.push({ code: 'DECISION_COVERAGE_INCOMPLETE', id, message, owner_stage: WORKTREE_STAGE.REQUIREMENTS });
  if (!tables.length) return required ? [{ code: 'DECISION_COVERAGE_INCOMPLETE', message: NEW_65, owner_stage: WORKTREE_STAGE.REQUIREMENTS }] : [];
  const rows = tables.flatMap((table) => table.rows);
  const blocks = bizBlocks(lines);
  for (const row of rows) {
    if (!blocks.some((block) => block.id === clean(row.BIZ))) report(clean(row.BIZ), `6.5 has a row for ${clean(row.BIZ) || '(no BIZ)'}, which is not a BIZ of this document.`);
    else if (!DECISION_AXES.includes(canonAxis(row['축']))) notes.push({ gate: 'requirements-document', code: 'DECISION_COVERAGE_INCOMPLETE', why: `6.5 row of ${clean(row.BIZ)} names the axis "${clean(row['축'])}"; the axes are exactly ${DECISION_AXES.join(', ')}.` });
  }
  for (const block of blocks) {
    const targets = new Map();
    for (const axis of DECISION_AXES) {
      const found = rows.filter((row) => clean(row.BIZ) === block.id && canonAxis(row['축']) === axis);
      const whole = (message) => report(block.id, `${block.id} 6.5 "${axis}": ${message}`);
      if (!found.length) { whole('there is no row. Add it (판정 확정, 기본값 or 해당 없음) or, when the decision is open, ask it as a question.'); continue; }
      if (!AXIS_PER_TARGET.has(axis) && (found.length > 1 || normalizeResource(found[0]['대상']) !== normalizeResource(WHOLE))) notes.push({ gate: 'requirements-document', code: 'DECISION_COVERAGE_INCOMPLETE', why: `${block.id} 6.5 "${axis}": expected one row with 대상 ${WHOLE}`, id: block.id });
      const seen = new Set();
      for (const row of found) {
        const target = clean(row['대상']);
        const label = AXIS_PER_TARGET.has(axis) ? ` (대상 ${target || '(none)'})` : '';
        const fail = (message) => report(block.id, `${block.id} 6.5 "${axis}"${label}: ${message}`);
        if (!target) { fail('the 대상 cell is empty; name the input this row judges.'); continue; }
        if (seen.has(normalizeResource(target))) { fail('the 대상 appears more than once for this axis; keep one row.'); continue; }
        seen.add(normalizeResource(target));
        const judgment = clean(row['판정']);
        const basis = clean(row['근거']);
        const problem = judgmentProblem(block, judgment, basis, `${block.id} 6.5 "${axis}"${label}: `, { allowDefault: true, ng: nonGoalIds(lines), notes });
        if (problem) { report(block.id, problem); continue; }
        if (judgment === '해당 없음' && AXIS_NEVER_NA.has(axis)) fail(`the axis ${axis} cannot be 해당 없음; settle it with INV/EX/AC ids, asking the user when it is open.`);
        else if (judgment === '기본값' && AXIS_NEVER_DEFAULT.has(axis)) fail(`the axis ${axis} cannot be a 기본값: it decides ${axis === '입력·출처' ? 'where the data comes from' : 'who may see or use it'}; settle it with a user decision.`);
        else if (axis === '실패' && judgment !== '해당 없음' && !(judgment === '기본값' && !NO_ID_ANY.test(basis)) && !(basis.match(/\b(?:SC|INV|EX|AC)-\d+\b/g) ?? []).some((id) => id.startsWith('EX-'))) fail(`판정 ${judgment} needs at least one EX of this BIZ in 근거 (the exception that says what happens when the input cannot be obtained or the action cannot complete).`);
      }
      if (AXIS_PER_TARGET.has(axis)) targets.set(axis, new Set(found.map((row) => normalizeResource(row['대상'])).filter(Boolean)));
    }
    const [source, failure] = [targets.get('입력·출처'), targets.get('실패')];
    if (source && failure && ([...source].some((name) => !failure.has(name)) || [...failure].some((name) => !source.has(name)))) report(block.id, `${block.id} 6.5: 입력·출처 and 실패 must cover the same 대상 (inputs); one of them lacks an input the other judges.`);
  }
  return errors;
}

// Rows the author can put right alone. A review of rows that still miss an input is held again once they are there; an open row
// (`미정`) or one only the user can settle does not wait, because the review comes before the question.
export function rowsToRepair(requirements) {
  if (has65Shape(requirements) !== 'new') return [];
  const open = new Set(parseTables(requirements).filter(isDecisionTable).flatMap((table) => table.rows).filter((row) => clean(row['판정']) === '미정').map((row) => clean(row.BIZ)));
  return decisionCoverageErrors({ requirements }).filter(({ id, message }) => !open.has(id) && !/user decision|asking the user|미정/.test(message)).map(({ id, message }) => ({ id, message }));
}

// The 6.5 check by shape. A new table is checked as is. At requirements-fix completion a document without it is refused; allowLegacy (the
// approval recheck) accepts a complete older table (자료 column) so a changed format never reopens a document by itself; bounded-context
// checks a table that exists and exempts one that is missing or of the oldest shape.
export function coverage65Errors({ requirements, lines, stage, allowLegacy = false, notes = [] }) {
  const shape = has65Shape(requirements);
  const fixing = stageCovers(stage, WORKTREE_STAGE.REQUIREMENTS_FIX);
  if (shape === 'new') return decisionCoverageErrors({ requirements, lines, required: true, notes });
  if (shape === 'legacy' && (allowLegacy || !fixing)) return displayCoverageErrors({ requirements, lines, required: true });
  if (!fixing) return [];
  return [{ code: 'DECISION_COVERAGE_INCOMPLETE', message: shape === 'none' ? NEW_65 : `The \`### 6.5\` table is of an older shape (${shape === 'legacy' ? 'BIZ | 자료 | 항목' : 'BIZ | 항목'}). ${NEW_65}`, owner_stage: WORKTREE_STAGE.REQUIREMENTS }];
}

// `### 6.6 빈틈 검토`: one row per gap the independent requirements_gap_reviewer returned (GAP | BIZ | 영향 | 추측해야 하는 것 | 처리 | 근거),
// judged like 6.5: 확정 cites ids defined in that BIZ, 기본값 (only for 영향 low) an agent-sourced id, 해당 없음 a business reason. When it returned none the
// section is one line `없음 — <reason>`. A table without the 영향 column is the older shape (accepted by allowLegacy and at bounded-context).
export const GAP_COLUMNS = ['GAP', 'BIZ', '추측해야 하는 것', '처리', '근거'];
const isGapTable = (table) => [...GAP_COLUMNS, '영향'].every((column) => table.header.includes(column));
const isLegacyGapTable = (table) => GAP_COLUMNS.every((column) => table.header.includes(column)) && !table.header.includes('영향');
const GAP_HEADING = /^###[ \t]+6\.6\b/;
export function gapReviewErrors({ requirements, lines = outsideFences(requirements), required = true, allowLegacy = false, notes = [] }) {
  const start = lines.findIndex((line) => GAP_HEADING.test(line));
  const report = (id, message) => ({ code: 'GAP_REVIEW_INCOMPLETE', ...(id ? { id } : {}), message, owner_stage: WORKTREE_STAGE.REQUIREMENTS });
  if (start < 0) return required ? [report(null, 'requirements.md has no `### 6.6 빈틈 검토` section. Run the independent requirements_gap_reviewer, then add one row per gap it returned (GAP | BIZ | 영향 | 추측해야 하는 것 | 처리 | 근거; 영향 is the reviewer\'s high or low; 처리 확정 citing ids defined in that BIZ, 기본값 for a low gap only, or 해당 없음 with a business reason), or the single line `없음 — <the reviewer ran and no guess is left>`. Ask each high gap in the one USER_DECISION_REQUIRED batch (grilling GUIDE, Decide whether to ask).')] : [];
  const end = lines.findIndex((line, index) => index > start && SECTION_END.test(line));
  const body = lines.slice(start + 1, end < 0 ? lines.length : end).join('\n');
  const tables = parseTables(body);
  const rows = tables.filter(isGapTable).flatMap((table) => table.rows);
  const older = tables.filter(isLegacyGapTable).flatMap((table) => table.rows);
  if (!rows.length && older.length && !(required && !allowLegacy)) return legacyGapErrors({ older, lines });
  if (!rows.length && older.length) return [report(null, '6.6 is a table of the older shape without the 영향 column. Add the column (GAP | BIZ | 영향 | 추측해야 하는 것 | 처리 | 근거) with the reviewer\'s high or low.')];
  if (!rows.length) {
    const none = /^[ \t]*(?:[-*][ \t]+)?없음[ \t]*[—–-][ \t]*(\S[^\n]*)$/m.exec(body)?.[1] ?? '';
    if (none.trim() && (none.split(/\s+/).filter(Boolean).length < 3 || VAGUE_REASON.test(none))) { notes.push({ gate: 'requirements-document', code: 'GAP_REVIEW_INCOMPLETE', why: '6.6 `없음 — reason` is short or vague' }); return []; }
    return none.trim() ? [] : [report(null, '6.6 has neither a gap table (GAP | BIZ | 영향 | 추측해야 하는 것 | 처리 | 근거) nor the line `없음 — <the reviewer ran and no guess is left>` with a reason of at least three words.')];
  }
  const errors = [];
  const blocks = bizBlocks(lines);
  const seen = new Set();
  for (const row of rows) {
    const id = clean(row.GAP), biz = clean(row.BIZ), block = blocks.find((item) => item.id === biz);
    const fail = (message) => errors.push(report(id || biz, `6.6 ${id || '(no GAP id)'} (${biz || 'no BIZ'}): ${message}`));
    if (!/^GAP-\d+$/.test(id) || seen.has(id)) notes.push({ gate: 'requirements-document', code: 'GAP_REVIEW_INCOMPLETE', why: `6.6 GAP id "${id}" is ${seen.has(id) ? 'used twice' : 'not GAP-nn'}`, id });
    seen.add(id);
    if (!block) { fail('the BIZ is not a BIZ of this document.'); continue; }
    const impact = clean(row['영향']).toLowerCase();
    if (!['high', 'low'].includes(impact)) notes.push({ gate: 'requirements-document', code: 'GAP_REVIEW_INCOMPLETE', why: `6.6 ${id} 영향 "${impact}" is not high or low`, id });
    if (!clean(row['추측해야 하는 것'])) { fail('says nothing about what an implementer would have to guess.'); continue; }
    const problem = judgmentProblem(block, clean(row['처리']), clean(row['근거']), `6.6 ${id} (${biz}): `, { allowDefault: true, ng: nonGoalIds(lines), notes });
    if (problem) errors.push(report(id, problem.replace('판정', '처리')));
    else if (clean(row['처리']) === '기본값' && impact !== 'low') fail('a high-impact gap cannot be a 기본값; settle it with the user\'s decision.');
  }
  return errors;
}
function legacyGapErrors({ older, lines }) {
  const errors = [];
  const blocks = bizBlocks(lines);
  const seen = new Set();
  for (const row of older) {
    const id = clean(row.GAP), biz = clean(row.BIZ), block = blocks.find((item) => item.id === biz);
    const fail = (message) => errors.push({ code: 'GAP_REVIEW_INCOMPLETE', id: id || biz, message: `6.6 ${id || '(no GAP id)'} (${biz || 'no BIZ'}): ${message}`, owner_stage: WORKTREE_STAGE.REQUIREMENTS });
    if (!/^GAP-\d+$/.test(id) || seen.has(id)) { fail(seen.has(id) ? 'the GAP id is used twice.' : 'the GAP id must look like GAP-01.'); continue; }
    seen.add(id);
    if (!block) { fail('the BIZ is not a BIZ of this document.'); continue; }
    if (!clean(row['추측해야 하는 것'])) { fail('says nothing about what an implementer would have to guess.'); continue; }
    const problem = judgmentProblem(block, clean(row['처리']), clean(row['근거']), `6.6 ${id} (${biz}): `);
    if (problem) errors.push({ code: 'GAP_REVIEW_INCOMPLETE', id, message: problem.replace('판정', '처리'), owner_stage: WORKTREE_STAGE.REQUIREMENTS });
  }
  return errors;
}

// The requirements stage (and the former bounded-context stage, its last part) is the one that fixes the document, before the
// user approval, which never writes 상태. So its completion needs `상태: fixed` in the header and in every BIZ. requirements-fix
// keeps the document `draft` and is not checked; a skipped analysis (판정: 생략) writes nothing and is exempt.
// Every `- 상태:` line set to fixed; a header without one gets it after the title.
export function markFixed(text) {
  let out = String(text).replace(/^- 상태\s*[:：].*$/gm, '- 상태: fixed');
  const lines = out.split('\n');
  const end = lines.findIndex((line) => /^##[ \t]/.test(line));
  const head = lines.slice(0, end < 0 ? lines.length : end);
  if (!head.some((line) => /^- 상태\s*[:：]/.test(line))) {
    const title = lines.findIndex((line) => /^#[ \t]/.test(line));
    lines.splice(title < 0 ? 0 : title + 1, 0, ...(title < 0 ? ['- 상태: fixed', ''] : ['', '- 상태: fixed']));
    out = lines.join('\n');
  }
  return out;
}

// The same marker in the draft of a completed run, before its documents are written: domain sync refuses a document without it.
export function markDraftFixed({ root, executionId, planSetId }) {
  const path = sessionOutputPath(root, `runtime/executions/${executionId}/document-drafts/workspace/docs/specs/${planSetId}/requirements.md`);
  if (!existsSync(path)) return;
  const text = readFileSync(path, 'utf8'), fixed = markFixed(text);
  if (fixed !== text) writeFileSync(path, fixed);
}

function notFixedErrors({ lines, analysis }) {
  if (stakeholderAnalysisSkipped(lines.join('\n')) || (analysis !== null && stakeholderAnalysisSkipped(analysis))) return [];
  const end = lines.findIndex((line) => /^##[ \t]/.test(line));
  const header = /^- 상태\s*[:：](.*)$/m.exec(lines.slice(0, end < 0 ? lines.length : end).join('\n'))?.[1];
  const states = [['header', header], ...bizBlocks(lines).map((block) => [block.id, block.fields.get('상태') ?? header])];
  return states.filter(([, value]) => clean(value ?? '') !== 'fixed').map(([id, value]) => ({
    code: 'REQUIREMENTS_NOT_FIXED', id, owner_stage: WORKTREE_STAGE.REQUIREMENTS, format_note: true,
    message: `requirements.md ${id} has ${value === undefined ? 'no `상태` line' : `\`상태: ${value.trim()}\``}. The requirements stage completes only with \`상태: fixed\` in the header and in every BIZ: pass the confirmation gate, then set it.`,
  }));
}

export function checkRequirementsDocument({ requirements, stage, complete = false, analysis = null, allowLegacy = false }) {
  const errors = [];
  const notes = [];
  const note = (code, why, id = null) => notes.push({ gate: 'requirements-document', code, why, id });
  const lines = outsideFences(requirements);
  const coverage = complete && (stageCovers(stage, WORKTREE_STAGE.REQUIREMENTS_FIX) || stage === WORKTREE_STAGE.BOUNDED_CONTEXT)
    && lines.some((line) => /^## 2\. 업무\s*$/.test(line));
  const identifiers = new Set(commonRules(lines).keys());
  const report = (code, message) => errors.push({ code, id: biz, message, owner_stage: code === 'DUPLICATE_FIELD' ? canonicalStageId(stage) : WORKTREE_STAGE.REQUIREMENTS_FIX });
  let biz = null;
  let hasBusiness = false;
  let fields = new Map();
  const close = () => {
    for (const [label, positions] of fields) {
      if (positions.length > 1) note('DUPLICATE_FIELD', `${biz} has the field "${label}" ${positions.length} times (lines ${positions.map((index) => index + 1).join(', ')}). Merge the duplicate into the existing field and anchor the patch on its heading (@@ ### ${biz} ...).`);
    }
    if (!coverage) return;
    const positions = [...fields.values()].map(([index]) => index).filter(Number.isInteger).sort((a, b) => a - b);
    for (const [label, prefix] of [['업무 규칙', 'INV'], ['예외 시나리오', 'EX'], ['완료 조건', 'AC']]) {
      if (fields.get(label)?.length > 1) continue;
      const index = fields.get(label)?.[0];
      const end = positions.find((position) => position > index) ?? lines.findIndex((line, position) => position > index && SECTION_END.test(line));
      const content = index === undefined ? '' : [lines[index].replace(FIELD, ''), ...lines.slice(index + 1, end < 0 ? lines.length : end)].join('\n').trim();
      if (prefix !== 'AC' && /^(?:[-*]\s+)?(?:해당 )?없음\s+[—–-]\s+(?!후속(?:\s|$))\S[^\n]*$/.test(content)) continue;
      const items = content.split('\n').filter((line) => line.trim());
      const itemPattern = new RegExp(`^\\s*(?:[-*]\\s+)?(${prefix}-\\d+)\\s+(.+)$`);
      if (items.length && items.some((line) => !itemPattern.test(line)) && items.some((line) => itemPattern.test(line))) note('BIZ_REQUIREMENT_INCOMPLETE', `${biz} ${label} has wrapped or sub-bullet lines that are not \`${prefix}-nn text\` entries; accepted.`);
      if (!items.some((line) => itemPattern.test(line))) {
        report('BIZ_REQUIREMENT_INCOMPLETE', `${biz} needs defined ${prefix} entries in ${label}${prefix === 'AC' ? '' : ' or an explicit reason it does not apply'}. Give each entry its stable ID and the actual rule, outcome or observable condition.`);
      }
      for (const line of items) {
        const match = itemPattern.exec(line);
        if (!match) continue;
        const [, id, description] = match;
        if (prefix === 'EX' && stageCovers(stage, WORKTREE_STAGE.REQUIREMENTS_FIX) && notFailureException(description)) note('EXCEPTION_NOT_FAILURE', `${biz} ${id} is not an exception: it is NOT_APPLICABLE or only says the action is not offered. Write a real exception (the condition and the observable result such as a notice, a refusal or an item that is not shown), or write the field as \`없음 — <business reason>\`.`);
        if (identifiers.has(id)) report('BIZ_REQUIREMENT_DUPLICATE_ID', `${biz} reuses ${id}; use one distinct ID per entry across requirements.md.`);
        identifiers.add(id);
        if (/^(?:[-–—_]+|TBD|TODO|미정|없음(?:\s*—\s*후속.*)?)(?:\s*—\s*출처:.*)?$/i.test(description.trim())) report('BIZ_REQUIREMENT_INCOMPLETE', `${biz} ${id} still has a placeholder in ${label}.`);
      }
    }
  };
  lines.forEach((line, index) => {
    const heading = BIZ_HEADING.exec(line);
    if (heading || (biz && SECTION_END.test(line))) {
      if (biz) close();
      biz = heading ? heading[1] : null;
      if (heading) hasBusiness = true;
      fields = new Map();
      return;
    }
    if (!biz) return;
    const field = FIELD.exec(line);
    if (field) fields.set(field[1].trim(), [...(fields.get(field[1].trim()) || []), index]);
  });
  if (biz) close();
  if (coverage && !hasBusiness) report('BIZ_REQUIREMENT_INCOMPLETE', 'requirements.md needs a BIZ section for each confirmed business use case.');
  // Display and lookup coverage (6.5) and gap review (6.6): required at requirements-fix completion, and checked at bounded-context completion once the table exists.
  // A skipped analysis (판정: 생략) and a document without the numbered `## 2. 업무` format are exempt.
  if (coverage && hasBusiness && !(analysis !== null && stakeholderAnalysisSkipped(analysis)) && !stakeholderAnalysisSkipped(requirements)) {
    errors.push(...coverage65Errors({ requirements, lines, stage, allowLegacy, notes }));
    errors.push(...gapReviewErrors({ requirements, lines, required: stageCovers(stage, WORKTREE_STAGE.REQUIREMENTS_FIX), allowLegacy, notes }));
  }
  // An open fact of stakeholder-analysis must be settled and reflected before the requirements are fixed (no table: no check).
  const facts = complete && analysis !== null && !stakeholderAnalysisSkipped(analysis) ? openFactRows(analysis) : null;
  for (const row of facts ?? []) {
    const id = clean(row.ID);
    if (clean(row['처리']) === '미정') {
      errors.push({ code: 'OPEN_FACT_UNRESOLVED', id, message: `stakeholder-analysis.md ${id} (${clean(row['사실'])}) is still 미정. In the requirements stage return action_required / USER_DECISION_REQUIRED asking it (recommended option and reason), then record the answer in the 미확정 사실 table and as a rule of the affected BIZ in requirements.md. Any other stage returns blocked / DEPENDENCY_INCOMPLETE with owner_stage requirements.`, owner_stage: WORKTREE_STAGE.REQUIREMENTS });
    } else if (clean(row['처리']) === '확정' && clean(row['구분']) === ACCESS_KIND && !lines.join('\n').includes(id)) {
      errors.push({ code: 'OPEN_FACT_NOT_REFLECTED', id, message: `${id} (${clean(row['사실'])}) is 확정 but requirements.md never cites ${id}. Reflect it in an INV, EX or 업무 주체 entry of the affected BIZ and cite ${id} in the section 7 row of that rule.`, owner_stage: WORKTREE_STAGE.REQUIREMENTS });
    }
  }
  // Every issue the user decided in the discussion arrives in the requirements; the gap reviewer judges whether its meaning did.
  // A moment of use the user wants changed is no issue, so it was lost here: it is named by its place in the table.
  for (const { id, name, moment } of complete && analysis !== null && !stakeholderAnalysisSkipped(analysis) ? decisionsNotCarried(analysis, lines.join('\n')) : []) {
    errors.push({ code: 'DECISION_NOT_REFLECTED', id, message: `The user ${moment ? 'wants this changed: ' : 'decided '}${id} (${name}) but the requirements never cite it. State ${moment ? 'every sentence of it' : 'the decision'} as an INV, EX, AC or 6.1 entry of the activity whose purpose it serves (a new BIZ when none does) and cite ${moment ? `\`${id}\`` : id} in the section 7 row of that entry.`, owner_stage: WORKTREE_STAGE.REQUIREMENTS });
  }
  // A confirmed goal stands at the top of the document with the figure the user set.
  const goals = /^## 목표[ \t]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(requirements)?.[1] ?? '';
  if (isReaderLayout(requirements)) for (const { id, text } of complete && analysis !== null && !stakeholderAnalysisSkipped(analysis) ? confirmedGoals(analysis) : []) {
    const missing = [...new Set(text.match(/\d+(?:\.\d+)?%/g) ?? [])].filter((figure) => !goals.includes(figure));
    if (!goals.trim() || missing.length || !new RegExp(`\\b${id}\\b`).test(requirements)) errors.push({ code: 'GOAL_NOT_REFLECTED', id, message: `The user confirmed the goal ${id} (${text}) but \`## 목표\` or the source of its rule does not hold it. Write its row with the figure as confirmed and the rule that measures it, and cite ${id} in the section 7 row of that rule.`, owner_stage: WORKTREE_STAGE.REQUIREMENTS });
  }
  if (complete && (stage === WORKTREE_STAGE.REQUIREMENTS || stage === WORKTREE_STAGE.BOUNDED_CONTEXT)) {
    for (const { context, cell } of readContextAllocation(requirements).errors) {
      note('BIZ_ALLOCATION_MALFORMED', `${context} allocates \`${cell}\`, which is not an ascending BIZ range with one prefix and the same zero-padding.`, context);
    }
  }
  if (complete && (stage === WORKTREE_STAGE.REQUIREMENTS || stage === WORKTREE_STAGE.BOUNDED_CONTEXT)) for (const e of notFixedErrors({ lines, analysis })) note(e.code, e.message, e.id);
  return { ok: errors.length === 0, errors, notes };
}

// The goals under `## 사용자 의도`; what the user wants kept, or how to work, is no goal.
const confirmedGoals = (analysis) => parseTables(analysis).filter((table) => table.header.includes('INT') && table.header.includes('구분')).flatMap((table) => table.rows)
  .filter((row) => /^목표/.test(clean(row['구분']))).map((row) => ({ id: clean(row.INT), text: clean(row['내용']) }));

// ---- recheck before the requirements approval ------------------------------------------------------------------------
// A workflow whose requirements were fixed under older rules waits for approval with a requirements.md that today's
// requirements-fix completion would refuse. This is the one verdict every caller asks (approval reply, approval launch,
// resume instruction, finish instruction): { applies: false } when the question does not arise (domain-model already started
// or approved, bounded-context not current, no numbered document), { applies: true, ok: true } when the canonical document
// passes the current requirements-fix rules, and otherwise ok: false with the gate errors and the one reopen route.
// It reads the canonical document only (never a draft) and runs the same checkRequirementsDocument call as requirements-fix.
const read = (path) => { try { return readFileSync(path, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
const MAX_LISTED_ERRORS = 20;
export function recheckRequirementsBeforeApproval({ root, state, planSetId: given = null }) {
  // Old requirements ids are read under the merged ids (requirements = requirements-fix + bounded-context).
  const stages = migrateMergedRequirementsStages(state?.stages || {}) || {};
  const fixed = stages[WORKTREE_STAGE.REQUIREMENTS];
  const design = stages[WORKTREE_STAGE.TACTICAL_DESIGN];
  const planSetId = given || stages['workflow-compose']?.plan_set_id || (() => { try { return JSON.parse(readFileSync(join(root, '.io/worktree.json'), 'utf8')).plan_set_id; } catch { return null; } })();
  if (!root || !planSetId || mergedStageId(state.current_stage) !== WORKTREE_STAGE.REQUIREMENTS || !isCurrentStage(fixed) || !fixed.execution_id) return { applies: false };
  if ((!design?.stale && (design?.execution_id || design?.attempts?.length || design?.requirements_approval || design?.migrated_from))) return { applies: false };
  const requirements = readFullRequirements(root, planSetId);
  if (requirements === null) return { applies: false };
  const analysis = read(join(root, specArtifactPath(planSetId, 'stakeholder-analysis.md')));
  const { errors } = checkRequirementsDocument({ requirements, stage: WORKTREE_STAGE.REQUIREMENTS_FIX, complete: true, analysis, allowLegacy: true });
  if (!errors.length) return { applies: true, ok: true };
  const listed = errors.slice(0, MAX_LISTED_ERRORS).map((error) => `- [${error.code}${error.id ? ` ${error.id}` : ''}] ${error.message}`);
  return {
    applies: true, ok: false, errors, plan_set_id: planSetId, owner_stage: WORKTREE_STAGE.REQUIREMENTS, blocked_execution_id: fixed.execution_id,
    // English: the reason handed to the relaunched requirements worker, verbatim gate output.
    reason: `The completed requirements.md no longer passes the current requirements completion rules. Runner errors, verbatim:\n${listed.join('\n')}${errors.length > listed.length ? `\n- (+${errors.length - listed.length} more)` : ''}`,
    // Korean: the one sentence the user hears.
    notice_ko: '요구사항 문서가 현재 검증 기준(업무 결정 점검, 빈틈 검토, 예외 시나리오)을 충족하지 못해, 승인을 묻기 전에 요구사항 작성 단계를 먼저 다시 엽니다.',
  };
}
// The feedback the runner relaunches requirements with (harness.mjs next) when the recheck fails.
export function requirementsRecheckFeedback(recheck) {
  return [
    'Requirements recheck: before asking the user to approve, the runner checked your completed requirements.md against the current completion rules and it fails.',
    recheck.reason,
    'Your earlier output and every committed document stay in place. Edit the document forward until the rules pass: keep every decision the errors do not touch and do not start from scratch.',
    'A business decision that the requirements do not settle is not yours to make: return the question batch as your guide says.',
  ].join('\n');
}
// The same exemptions as 6.5: a skipped analysis and a document without the numbered business format.
const gapReviewExempt = (requirements, analysis) => !outsideFences(requirements).some((line) => /^## 2\. 업무\s*$/.test(line)) || !outsideFences(requirements).some((line) => BIZ_HEADING.test(line))
  || (analysis !== null && stakeholderAnalysisSkipped(analysis)) || stakeholderAnalysisSkipped(requirements);

// ---- runner evidence of the gap review -------------------------------------------------------------------------------
// The subagent hook appends every agent a stage worker starts to runtime/executions/<id>/subagents.jsonl, with the agent's final
// message on SubagentStop. That is the only runner-visible trace of the independent reviewer: it shows that the reviewer ran and
// what it returned, so each returned gap must have a 6.6 row. It does not show what the prompt held (verbatim request and draft
// only) and it is absent when no hook recorded the execution (see the fail-closed rule below).
// No clock decides anything here. The review chain is the attempts of the stage in state order from the last one whose input is a
// reopen, user revision or revalidation through the current execution. The latest main review of the chain judges the 6.5 rows, except
// (1) for a BIZ whose fingerprint equals the one in the newest runtime/executions/<id>/gap-review-accepted.json of the stage (written
// when the gate PASSED, so it fingerprints the final document, not the draft at the reviewer's stop): the BIZ is unchanged since it was
// accepted, its rows count as judged and none of its per-row or per-gap checks run again (answers of an older chain stay valid); when
// no BIZ and not the common part changed, the chain needs no new review at all; (2) as a second source, except
// for a BIZ whose content fingerprint (recorded by the hook at the reviewer's stop, see requirementsFingerprints) equals the fingerprint
// of an earlier review of any chain: that review's rows, gaps and missing inputs of the BIZ are reused, so a revision that changes one
// BIZ needs a review of that BIZ only. A record without fingerprints (older runs) supplies nothing by reuse.
const GAP_REVIEWER = 'requirements_gap_reviewer';
const readJsonLines = async (path) => { try { return (await readFile(path, 'utf8')).split('\n').filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
const sha = (text) => createHash('sha256').update(text).digest('hex');
const squash = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
// Per-BIZ and common content fingerprints of a requirements.md: BIZ = its section text, 6.5 rows, 6.6 rows and the definitions of the
// INV/EX/AC ids it cites; common = sections 6.1-6.4. Whitespace is normalized. Of a 6.5 or 6.6 row that cites rules only the ids count:
// an answer that keeps the present text turns 기본값 into 확정 and changes nothing a reviewer judged.
function bizSections(lines) {
  const sections = new Map();
  let current = null;
  for (const line of lines) {
    const heading = BIZ_HEADING.exec(line);
    if (heading) { current = []; sections.set(heading[1], current); } else if (current && SECTION_END.test(line)) current = null;
    if (current) current.push(line);
  }
  return sections;
}
const settledBy = (judgment, basis) => { const ids = clean(judgment) === '해당 없음' ? [] : [...new Set(clean(basis).match(NO_ID) ?? [])].sort(); return ids.length ? ids : [clean(judgment), clean(basis)]; };
export function requirementsFingerprints(requirements) {
  const lines = outsideFences(requirements);
  const blocks = bizBlocks(lines);
  const sections = bizSections(lines);
  const definition = (id) => blocks.map((block) => block.definitions.get(id)).find(Boolean) ?? '';
  const start = lines.findIndex((line) => GAP_HEADING.test(line));
  const end = lines.findIndex((line, index) => index > start && SECTION_END.test(line));
  const gapRows = start < 0 ? [] : parseTables(lines.slice(start + 1, end < 0 ? lines.length : end).join('\n')).filter((table) => isGapTable(table) || isLegacyGapTable(table)).flatMap((table) => table.rows);
  const shown = decisionRows(requirements);
  const biz = {};
  for (const [id, own] of sections) {
    const text = own.join('\n');
    const rows = shown.filter((row) => row.biz === id).map((row) => JSON.stringify([row.axis, row.target, ...settledBy(row.judgment, row.basis)]));
    const gaps = gapRows.filter((row) => clean(row.BIZ) === id).map((row) => JSON.stringify([Object.entries(row).filter(([key]) => !['처리', '근거', '영향'].includes(key)), ...settledBy(row['처리'], row['근거'])]));
    const cited = [...new Set([...text.matchAll(NO_ID_GLOBAL)].map((match) => match[0]))].sort().map((cite) => `${cite}=${definition(cite)}`);
    biz[id] = sha(squash([text, ...rows, '--', ...gaps, '--', ...cited].join('\n')));
  }
  const from = lines.findIndex((line) => /^###[ \t]+6\.1\b/.test(line)), to = lines.findIndex((line, index) => index > from && /^(?:###[ \t]+6\.[5-9]\b|##[ \t])/.test(line));
  return { common: sha(squash(from < 0 ? '' : lines.slice(from, to < 0 ? lines.length : to).join('\n'))), biz };
}
const NO_ID_GLOBAL = /\b(?:INV|EX|AC)-\d+\b/g;
// What a reviewer's row judgement rests on, as { key: digest }: every rule by id, a BIZ by its text outside the rules, and a 6.5 row
// that cites no rule by its own reason.
const rowKey = (biz, axis, target) => JSON.stringify([clean(biz), axisOf(axis), normalizeResource(target)]);
const citedIds = (row) => (row.judgment === '해당 없음' ? [] : row.basis.match(NO_ID) ?? []);
export function ruleDigests(requirements) {
  const lines = outsideFences(requirements), digests = {};
  for (const [id, own] of bizSections(lines)) digests[id] = sha(squash(own.filter((line) => !DEFINED_ID.test(line)).join('\n')));
  for (const block of bizBlocks(lines)) for (const [id, line] of block.definitions) digests[id] = sha(squash(line.replace(/[ \t]*[—–-]+[ \t]*출처:.*$/, '')));
  for (const row of decisionRows(requirements)) if (!citedIds(row).length) digests[rowKey(row.biz, row.axis, row.target)] = sha(squash(`${row.judgment} ${row.basis}`));
  return digests;
}
const answeredBy = (row) => [...new Set((Array.isArray(row?.by) ? row.by : [row?.by]).flatMap((id) => clean(id).match(/\b(?:BIZ|SC|INV|EX|AC|NG)-\d+\b/g) ?? []))];
// The rows of a review that were judged. A row said to be answered names the rule that answers it, and one sentence pasted over rows
// answered by different rules judges none of them. A review recorded before rows named their rules is taken as it is.
function judgedRowsOf({ stop, review }, shown) {
  const list = Array.isArray(review?.rows) ? review.rows : [];
  if (!stop?.rules) return list;
  const free = new Set(shown.filter((row) => !citedIds(row).length).map((row) => rowKey(row.biz, row.axis, row.target)));
  const open = (row) => row?.answered !== true || free.has(rowKey(row?.biz, row?.axis ?? row?.item, row?.target ?? row?.resource));
  const named = list.filter((row) => !open(row) && answeredBy(row).some((id) => stop.rules[id] || /^(?:SC|NG)-/.test(id)));
  const pasted = (row) => named.some((other) => other !== row && plain(other.why) === plain(row.why) && !answeredBy(other).some((id) => answeredBy(row).includes(id)));
  return list.filter((row) => open(row) || (named.includes(row) && plain(row.why) && !pasted(row)));
}
// The judgement of a final 6.5 row that still stands: the newest review that judged it answered while the rules it named, and those the
// row cites, read as they do now.
function standingRow(row, mains, shown, rules) {
  for (const main of [...mains].reverse()) {
    if (!main.stop?.rules) continue;
    const key = rowKey(row.biz, row.axis, row.target);
    const found = judgedRowsOf(main, shown).find((item) => item?.answered === true && rowKey(item.biz, item.axis ?? item.item, item.target ?? item.resource) === key);
    if (!found) continue;
    const rests = [...new Set([...answeredBy(found), ...citedIds(row), ...(citedIds(row).length ? [] : [key])])];
    if (rests.every((id) => main.stop.rules[id] && main.stop.rules[id] === rules[id])) return found;
  }
  return null;
}
// The first classification of a rule holds while its text stays the same: judged again, the same text can get another kind and be asked anew.
function standingKinds(mains, requirements) {
  const kinds = new Map();
  for (const { id, text } of gapReviewDefaults(requirements)) {
    const digest = sha(text);
    for (const { stop, review } of mains) {
      const entry = stop.defaults?.[id] === digest && Array.isArray(review?.defaults) ? review.defaults.find((item) => clean(item?.id) === id && DEFAULT_KINDS.includes(clean(item?.kind))) : null;
      if (entry) { kinds.set(id, entry); break; }
    }
  }
  return kinds;
}
// The answers of a chain as a fingerprint: the same answers give the same value whatever the files' times.
export const answersFingerprint = (answers) => sha([...answers].map(([id, answer]) => `${id}\u0000${answer}`).sort().join('\n'));
// The joined requirements.md + requirements-review.md of the execution's draft (canonical without one); null without a plan set.
async function currentRequirements(root, executionId) {
  const { input } = await findExecutionInput(root, executionId);
  let path = input.context?.requirements_draft_path;
  if (!path) {
    const planSetId = await planSetIdOf(input);
    const { resolveStageDocument } = await import('./stage-documents.mjs');
    path = planSetId ? await resolveStageDocument(root, specArtifactPath(planSetId, 'requirements.md'), executionId) : null;
  }
  if (!path) return null;
  const review = await readFile(join(dirname(path), REQUIREMENTS_REVIEW_DOCUMENT), 'utf8').catch(() => null);
  return joinRequirements(await readFile(path, 'utf8'), review);
}
// What the subagent hook adds to a requirements_gap_reviewer SubagentStop record: the fingerprints of the execution's current draft and
// the chain's answers fingerprint. {} when anything cannot be computed.
export async function reviewerStopExtras({ root, executionId }) {
  try {
    const requirements = await currentRequirements(root, executionId);
    const fingerprints = requirements === null ? null : requirementsFingerprints(requirements);
    const { chainIds } = await stageExecutionIds(root, executionId);
    const answers = await chainAnswers(root, chainIds);
    const defaults = requirements === null ? [] : agentDefaults(bizBlocks(outsideFences(requirements)));
    let reviewedBiz = null;
    try { reviewedBiz = JSON.parse(await readFile(sessionOutputPath(root, `runtime/executions/${executionId}/gap-review-rows.json`, { create: false }), 'utf8')).changed_biz; } catch { /* no rows file: the rows the review returns say what it covered */ }
    return { ...(fingerprints ? { fingerprints, rules: ruleDigests(requirements) } : {}), ...(Array.isArray(reviewedBiz) ? { reviewed_biz: reviewedBiz } : {}), ...(defaults.length ? { defaults: Object.fromEntries(defaults.map(({ id, text }) => [id, sha(text)])) } : {}), ...(answers.size ? { answers_fingerprint: answersFingerprint(answers) } : {}) };
  } catch { return {}; }
}
const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id);
// The dependency gap this requirements execution was reopened for, with the rule ids it names; null when it is not a gap reopen.
export async function reopenGap({ root, executionId }) {
  try {
    const { input } = await findExecutionInput(root, executionId);
    const ref = (input.input_refs || []).filter((item) => item?.kind === 'dependency_gap_result').at(-1);
    if (!ref) return null;
    const directory = ref.base === 'control_session' ? input.context?.control_session_directory || input.session_directory : input.session_directory;
    const blocked = await readSkillSessionJson({ root, session_directory: directory, path: ref.path });
    const text = (blocked?.result ?? blocked)?.dependency_gap;
    if (typeof text !== 'string' || !text.trim()) return null;
    const ids = [...new Set(text.match(/\b(?:BIZ|INV|EX|AC|SC)-\d+\b/g) ?? [])];
    return ids.length ? { text: text.trim(), ids } : null;
  } catch { return null; }
}

export function reopenGapContext({ text, ids }) {
  return [`This requirements run was reopened by a dependency gap. Gap text (verbatim):\n${text}`,
    `Ids it names: ${ids.join(', ')}.`,
    'In review mode, read the current text of each named id in requirements.md and judge whether the gap is closed: every named rule agrees with the others for the case the gap describes. A gap closed on one side only (one rule changed, another named rule still contradicting it) is a blocking finding.',
    'Add to your JSON answer: "reopen_gap": {"closed": true|false, "ids": [{"id": "<named id>", "agrees": true|false, "evidence": "<current text of that id and why>"}]}.'].join('\n');
}

// Why the latest review does not show the reopen gap closed for every named id; null when it does.
function reopenGapProblem(gap, review) {
  const judged = review?.reopen_gap;
  if (!judged || typeof judged !== 'object') return 'returned no "reopen_gap" judgement';
  const listed = Array.isArray(judged.ids) ? judged.ids : [];
  const open = gap.ids.filter((id) => !listed.some((entry) => entry?.id === id && entry.agrees === true));
  return judged.closed === true && !open.length ? null : `did not judge the gap closed${open.length ? ` (not agreeing: ${open.join(', ')})` : ''}`;
}

// A plain rerun is started as a user revision too, but it carries no word of the user on what to change.
async function revisedText(root, id) {
  try {
    const stored = JSON.parse(await readFile(sessionOutputPath(root, `runtime/executions/${id}/feedback.json`, { create: false }), 'utf8'));
    return (stored.inbound ?? stored.feedback) !== RERUN_FEEDBACK;
  } catch { return true; }
}

// What the documents were judged by: their text and every review recorded so far. A review that arrives later is judged anew.
async function judgementMark(root, executionId, requirements) {
  const { ids } = await stageExecutionIds(root, executionId);
  const records = await Promise.all(ids.map((id) => readFile(sessionOutputPath(root, `runtime/executions/${id}/subagents.jsonl`, { create: false }), 'utf8').catch(() => '')));
  return sha([requirements, ...records].join('\u0000'));
}

async function stageExecutionIds(root, executionId) {
  let order = [], provider = null;
  for (const name of ['workflow.json', 'state.json']) {
    try {
      const parsed = JSON.parse(await readFile(sessionOutputPath(root, `runtime/orchestrator/${name}`, { create: false }), 'utf8'));
      provider = (parsed.state || parsed).orchestrator_provider ?? null;
      const entry = (parsed.state || parsed).stages?.[WORKTREE_STAGE.REQUIREMENTS] ?? (parsed.state || parsed).stages?.[WORKTREE_STAGE.REQUIREMENTS_FIX];
      for (const item of [...(entry?.attempts || []), entry]) if (validId(item?.execution_id) && !order.includes(item.execution_id)) order.push(item.execution_id);
      break;
    } catch { /* try the next file; the current execution alone still counts */ }
  }
  const at = order.indexOf(executionId);
  order = at < 0 ? [...order, executionId] : order.slice(0, at + 1);
  // The chain starts at the last attempt that reopens, revises or revalidates requirements-fix; a resume with answers belongs to the chain it resumes.
  let from = 0, revision = false;
  for (const [index, id] of order.entries()) {
    try {
      const { input } = await findExecutionInput(root, id);
      if (input.context?.reopen || input.context?.user_revision || input.context?.revalidation_mark) { from = index; revision = Boolean(input.context?.user_revision) && await revisedText(root, id); }
    } catch { /* no readable input: it cannot move the chain start */ }
  }
  return { ids: order, chainIds: order.slice(from), provider, revision };
}
const NO_ID = /\b(?:SC|INV|EX|AC)-\d+\b/g;
// An id counts as the user's own decision of THIS review chain only when its definition cites a question id `<execution-id>:<n>` of a
// requirements-fix execution of the chain whose recorded answer exists (decision-answers.json of the asking execution or the
// answers.json of the resumed one), or `사용자 수정 지시` while the latest reopen is a user revision.
// An earlier stage's citation (answers.json of event-storming, a made-up id) never settles an unanswered row.
const QUESTION_ID = /[A-Za-z0-9][A-Za-z0-9_-]*:\d+/g;
async function chainAnswers(root, ids) {
  const found = new Map();
  for (const id of ids) {
    for (const name of ['decision-answers.json', 'answers.json']) {
      let text;
      try { text = await readFile(sessionOutputPath(root, `runtime/executions/${id}/${name}`, { create: false }), 'utf8'); } catch { continue; }
      let list; try { list = JSON.parse(text); } catch { continue; }
      for (const item of Array.isArray(list) ? list : []) {
        if (typeof item?.question_id === 'string' && typeof item.answer === 'string' && item.answer.trim() && ids.includes(item.question_id.slice(0, item.question_id.lastIndexOf(':')))) found.set(item.question_id, item.answer.trim());
      }
    }
    for (const [question, answer] of await handedAnswers(root, id)) if (!found.has(question)) found.set(question, answer);
  }
  return found;
}
// Answers the user gave a later stage, which hands them back as decisions to write down: its gap names the question ids, and the answer
// itself must stand in the records of the stage that asked or of the one that handed them back.
async function handedAnswers(root, id) {
  const found = new Map();
  let from, gap;
  try { from = (await findExecutionInput(root, id)).input.context?.reopen?.blocked_execution_id; } catch { return found; }
  if (!validId(from)) return found;
  const load = async (execution, name) => { try { return JSON.parse(await readFile(sessionOutputPath(root, `runtime/executions/${execution}/${name}`, { create: false }), 'utf8')); } catch { return null; } };
  const result = await load(from, 'result.json');
  gap = String(result?.dependency_gap ?? result?.result?.dependency_gap ?? '');
  for (const question of new Set(gap.match(QUESTION_ID) ?? [])) {
    const asker = question.slice(0, question.lastIndexOf(':'));
    for (const list of [await load(from, 'answers.json'), await load(asker, 'decision-answers.json')]) {
      const item = (Array.isArray(list) ? list : []).find((entry) => entry?.question_id === question && typeof entry.answer === 'string' && entry.answer.trim());
      if (item) { found.set(question, item.answer.trim()); break; }
    }
  }
  return found;
}
const userSourced = (block, id, { answers, revision }) => {
  const line = sourceOf(block, id);
  if (revision && /사용자 수정 지시/.test(line)) return true;
  return (line.match(QUESTION_ID) ?? []).some((question) => answers.has(question));
};
const parseReview = (text) => { try { return JSON.parse(String(text).trim().replace(/^```(?:json)?\s*|\s*```$/g, '')); } catch { return null; } };
// The two modes of the reviewer are told apart by their output shape: verify returns unsupported + conflicts and nothing else.
const isVerifyOutput = (review) => review?.input_error?.mode === 'verify' || Array.isArray(review?.unsupported) && Array.isArray(review?.conflicts) && !('gaps' in review) && !('rows' in review);
// A review of a changed text checks the answers in the same run and returns both.
const checksAnswers = (review) => isVerifyOutput(review) || Array.isArray(review?.unsupported) && Array.isArray(review?.conflicts);
const plain = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
// Old reviewer records carry no impact: they count as high.
// What a finding decides outranks the reviewer's own ranking of it.
const impactOf = (entry) => entry?.impact === 'low' && !mustAsk(entry?.kind) ? 'low' : 'high';
// A gap without `scope` (older records) is inside the request.
const scopeOf = (entry) => entry?.scope === 'extends' ? 'extends' : 'within';

// The exact paths the runner gave the worker (E2E finding 13): a worker that lost them after compaction is told them again instead of
// escalating runner-owned paths to the user. The same derivations as the launch: the input file, the effective requirements.md of
// the stage draft (draft or canonical), and the answers.json of each execution of the chain that has one.
async function reviewerPaths({ root, executionId, ids, planSetId, draftExecutionId }) {
  const parts = [];
  try { parts.push(`input_path ${await executionInputAbsolutePath(root, executionId)}`); } catch { /* no recorded input: nothing to name */ }
  if (planSetId) {
    try {
      const { resolveStageDocument } = await import('./stage-documents.mjs');
      const draft = await resolveStageDocument(root, specArtifactPath(planSetId, 'requirements.md'), draftExecutionId);
      if (draft) parts.push(`requirements_draft_path ${draft}`);
      const review = await resolveStageDocument(root, requirementsReviewPath(planSetId), draftExecutionId);
      if (review && existsSync(review)) parts.push(`requirements_review_path ${review}`);
      const analysis = join(root, specArtifactPath(planSetId, 'stakeholder-analysis.md'));
      if (existsSync(analysis)) parts.push(`analysis_path ${analysis}`);
    } catch { /* an unsafe draft is refused by the finish checks */ }
  }
  const answers = ids.map((id) => stageExecutionPaths(root, id).files.answers).filter((path) => { try { return readFileSync(path) && true; } catch { return false; } });
  if (answers.length) parts.push(`answers_path ${answers.join(', ')}`);
  return parts.length ? ` The runner owns these paths: ${parts.join('; ')}.` : '';
}

// The HIGH, within-request gaps of the latest main gap review of this stage's chain (E2E finding 14), as references
// `${biz}#${n}`: n is the gap's 1-based position in that review's `gaps`. A question carrying `gap_ref: {biz, gap: n}` that
// matches one asks about a gap the reviewer recorded, not a new late question.
export async function highGapRefs({ root, executionId }) {
  const refs = new Set();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(executionId || '')) return refs;
  const { chainIds } = await stageExecutionIds(root, executionId);
  const records = [];
  for (const id of chainIds) records.push(...(await readJsonLines(sessionOutputPath(root, `runtime/executions/${id}/subagents.jsonl`, { create: false })) ?? []));
  const mains = records
    .filter((item) => item.event === 'SubagentStop' && item.agent_type === GAP_REVIEWER && typeof item.result === 'string')
    .map((stop) => ({ stop, review: parseReview(stop.result) }))
    .filter(({ review }) => review && !isVerifyOutput(review));
  const gaps = mains.at(-1)?.review?.gaps;
  (Array.isArray(gaps) ? gaps : []).forEach((gap, index) => {
    if (typeof gap?.biz === 'string' && impactOf(gap) === 'high' && scopeOf(gap) === 'within') refs.add(`${gap.biz}#${index + 1}`);
  });
  return refs;
}
export const gapRefKey = (ref) => (typeof ref?.biz === 'string' && Number.isInteger(ref?.gap) ? `${ref.biz}#${ref.gap}` : null);

// The main (non-verify) reviews of all attempts in chain order, each marked with whether it belongs to the current chain.
const mainReviews = (records, chainIds) => records.flatMap(({ id, items }) => items
  .filter((item) => item.event === 'SubagentStop' && item.agent_type === GAP_REVIEWER && typeof item.result === 'string')
  .map((stop) => ({ stop, review: parseReview(stop.result), inChain: chainIds.includes(id) })));
// The review that judges the rows of `biz`: the newest main review (any chain) whose recorded fingerprints equal the current ones and
// that returned rows for it; else null (the latest review of the chain judges it).
const reusableReview = (biz, fingerprints, mains) => !fingerprints?.biz?.[biz] ? null : [...mains].reverse().find(({ stop, review }) => !isVerifyOutput(review) && Array.isArray(review?.rows) && Array.isArray(review?.gaps)
  && stop.fingerprints?.common === fingerprints.common && stop.fingerprints?.biz?.[biz] === fingerprints.biz[biz] && (review.rows.some((row) => clean(row?.biz) === biz) || stop.reviewed_biz?.includes(biz))) ?? null;
// The newest gap-review-accepted.json among the stage's attempts (state order, any chain), or null.
async function newestAccepted(root, ids) {
  for (const id of [...ids].reverse()) {
    try {
      const record = JSON.parse(await readFile(sessionOutputPath(root, `runtime/executions/${id}/gap-review-accepted.json`, { create: false }), 'utf8'));
      if (record?.fingerprints?.biz && typeof record.fingerprints.common === 'string') return { ...record, execution_id: id };
    } catch { /* absent or unreadable: try an earlier attempt */ }
  }
  return null;
}
// A review recorded before defaults were classified does not settle a BIZ that has some, unless an earlier one classified them all.
const classified = (record, requirements, biz, kinds = null) => Array.isArray(record?.defaults) || !gapReviewDefaults(requirements).some((item) => item.biz === biz && !kinds?.has(item.id));
const unchangedSinceAccepted = (accepted, fingerprints, biz, requirements) => Boolean(accepted && classified(accepted.biz?.[biz], requirements, biz) && fingerprints.biz[biz] && accepted.fingerprints.common === fingerprints.common && accepted.fingerprints.biz[biz] === fingerprints.biz[biz] && accepted.biz?.[biz]);
// Whether the last accepted review still covers this document, so that no reviewer is owed (only asked while the current chain has no
// main review). `content_unchanged`: the whole-document fingerprint of the approval carry equals the recorded one; a record without
// it, or user answers awaiting a verify run, never carry this way, and a dependency-gap reopen needs a recorded closed reopen_gap for
// its ids. `biz_unchanged`: every BIZ and the common part equal the record (never under such a reopen).
function carryBasis({ accepted, requirements, gapReopen, answered }) {
  if (!accepted) return null;
  const fingerprints = requirementsFingerprints(requirements);
  if (Object.keys(fingerprints.biz).some((biz) => !classified(accepted.biz?.[biz], requirements, biz))) return null;
  if (!answered && sameFingerprint(accepted.requirements_fingerprint, requirementsFingerprint(requirements)) && (!gapReopen || !reopenGapProblem(gapReopen, accepted))) return 'content_unchanged';
  return !gapReopen && Object.keys(fingerprints.biz).every((biz) => unchangedSinceAccepted(accepted, fingerprints, biz, requirements)) ? 'biz_unchanged' : null;
}
// The same for a document that differs only by lines the user dictated word for word in the request of this run.
function carriedBy({ root, executionId, accepted, requirements, gapReopen, answered }) {
  const basis = carryBasis({ accepted, requirements, gapReopen, answered });
  if (basis || !accepted) return basis;
  const before = withoutUserEdits({ root, executionId, text: requirements });
  return before !== null && carryBasis({ accepted, requirements: before, gapReopen, answered }) ? 'user_worded' : null;
}
async function recordCarry(root, executionId, carried) {
  try { await writeFile(sessionOutputPath(root, `runtime/executions/${executionId}/gap-review-carried.json`), JSON.stringify(carried)); } catch { /* a note for the reader; the gate decides again from the accepted record */ }
}
const carriedFrom = (accepted, basis) => ({ source_execution_id: accepted.execution_id, basis, requirements_fingerprint: accepted.requirements_fingerprint ?? null });
// For callers that tell the worker before completion (verify): {source_execution_id, basis, requirements_fingerprint} and
// gap-review-carried.json when no reviewer is needed for the current draft, else null. `requirements` is the joined text.
export async function carriedGapReview({ root, executionId, requirements = null }) {
  if (!validId(executionId)) return null;
  try {
    const text = requirements ?? await currentRequirements(root, executionId);
    if (text === null) return null;
    const { ids, chainIds } = await stageExecutionIds(root, executionId);
    const records = [];
    for (const id of chainIds) records.push({ id, items: await readJsonLines(sessionOutputPath(root, `runtime/executions/${id}/subagents.jsonl`, { create: false })) ?? [] });
    if (mainReviews(records, chainIds).some(({ review }) => !isVerifyOutput(review))) return null;
    if ((await chainAnswers(root, chainIds)).size) return null;
    const accepted = await newestAccepted(root, ids.filter((id) => id !== executionId));
    const basis = carriedBy({ root, executionId, accepted, requirements: text, gapReopen: await reopenGap({ root, executionId }), answered: false });
    if (!basis) return null;
    const carried = carriedFrom(accepted, basis);
    await recordCarry(root, executionId, carried);
    return carried;
  } catch { return null; }
}
// Whether finish asks this chain for no further main review: it already has one, or the accepted record is carried.
export async function gapReviewCovered({ root, executionId, requirements }) {
  if (!validId(executionId)) return false;
  try {
    const { chainIds } = await stageExecutionIds(root, executionId);
    const records = [];
    for (const id of chainIds) records.push({ id, items: await readJsonLines(sessionOutputPath(root, `runtime/executions/${id}/subagents.jsonl`, { create: false })) ?? [] });
    if (mainReviews(records, chainIds).some(({ review }) => !isVerifyOutput(review) && Array.isArray(review?.rows))) return true;
    return Boolean(await carriedGapReview({ root, executionId, requirements }));
  } catch { return false; }
}
// A run the user asked for owes the classification of the agent-decided rules once, even when it changes nothing: those the user must
// decide are asked then. A run Harness opened by itself leaves an unchanged, approved document alone.
async function unclassifiedForUser({ root, executionId, requirements }) {
  if (!validId(executionId)) return false;
  try {
    const { ids, revision } = await stageExecutionIds(root, executionId);
    if (!revision) return false;
    const accepted = await newestAccepted(root, ids);
    return bizBlocks(outsideFences(requirements)).some(({ id }) => !classified(accepted?.biz?.[id], requirements, id));
  } catch { return false; }
}
// The BIZ ids of a draft that no earlier review of the execution's stage settles with unchanged content (all of them without a usable
// record). A review that left a row of the BIZ unanswered does not settle it; the accepted record, which passed finish, does.
export const changedBizIds = async (args) => (await gapReviewScope(args)).biz;
const missingInputsOf = (review) => { const named = review?.missing_inputs ?? review?.missing_resources; return Array.isArray(named) ? named : []; };
// A 6.5 row the author added for an input the reviewer named as missing with low impact: finish checks that the row is there.
const fillsMissing = (row, review) => AXIS_PER_TARGET.has(row.axis) && missingInputsOf(review).some((item) => {
  const name = normalizeResource(item?.target ?? item?.resource), own = normalizeResource(row.target);
  return name && impactOf(item) === 'low' && clean(item?.biz) === row.biz && (own === name || own.includes(name) || name.includes(own));
});
// The BIZ whose newest review of this run left nothing but low findings, and where nothing else changed since: only the entries that
// settle them and those about the same input. Finish checks that each finding is settled, so another reviewer would only read the correction of a minor point.
function lowFindingsClosed({ mains, requirements, rules, shown, fingerprints }) {
  const closed = new Set(), last = mains.filter(({ inChain, review }) => inChain && !isVerifyOutput(review)).at(-1);
  const { stop, review } = last ?? {};
  if (!stop?.rules || !Array.isArray(review?.rows) || !Array.isArray(review.gaps) || stop.fingerprints?.common !== fingerprints.common) return closed;
  const some = (list) => Array.isArray(review[list]) && review[list].length > 0;
  if (['lost', 'unsupported', 'conflicts', 'out_of_layer', 'restated'].some(some)) return closed;
  const missing = missingInputsOf(review);
  const open = review.rows.filter((row) => row?.answered === false);
  if ([...open, ...review.gaps, ...missing].some((item) => impactOf(item) === 'high' || (item?.scope && scopeOf(item) !== 'within'))) return closed;
  const lines = outsideFences(requirements), from = lines.findIndex((line) => GAP_HEADING.test(line)), to = lines.findIndex((line, index) => index > from && SECTION_END.test(line));
  const gapRows = from < 0 ? [] : parseTables(lines.slice(from + 1, to < 0 ? lines.length : to).join('\n')).filter(isGapTable).flatMap((table) => table.rows);
  for (const id of new Set([...open, ...review.gaps, ...missing].map((item) => clean(item?.biz)))) {
    const found = new Set(open.filter((row) => clean(row.biz) === id).map((row) => rowKey(row.biz, row.axis ?? row.item, row.target ?? row.resource)));
    const targets = new Set(open.filter((row) => clean(row.biz) === id).map((row) => normalizeResource(row.target ?? row.resource)));
    const settling = new Set([
      ...shown.filter((row) => row.biz === id && (found.has(rowKey(row.biz, row.axis, row.target)) || AXIS_PER_TARGET.has(row.axis) && targets.has(normalizeResource(row.target)) || fillsMissing(row, review))).flatMap((row) => citedIds(row)),
      ...(review.gaps.some((gap) => clean(gap?.biz) === id) ? gapRows.filter((row) => clean(row.BIZ) === id).flatMap((row) => clean(row['근거']).match(NO_ID) ?? []) : []),
    ]);
    const block = bizBlocks(lines).find((item) => item.id === id), own = new Set([id, ...(block?.definitions.keys() ?? [])]);
    const rows = new Set(shown.filter((row) => row.biz === id).map((row) => rowKey(row.biz, row.axis, row.target)));
    for (const row of shown) if (row.biz === id && fillsMissing(row, review)) found.add(rowKey(row.biz, row.axis, row.target));
    const changed = Object.keys(rules).filter((key) => (own.has(key) || rows.has(key)) && stop.rules[key] !== rules[key]);
    // A rule the agent now decides by itself still needs its kind from a reviewer: the user may have to decide it.
    const unread = gapReviewDefaults(requirements).some((item) => item.biz === id && changed.includes(item.id) && !stop.defaults?.[item.id]);
    if (block && !unread && changed.every((key) => settling.has(key) || found.has(key))) closed.add(id);
  }
  return closed;
}
// What the next review has to judge: the BIZ no earlier review settles, their rows without a standing judgement, the agent-decided rules
// without a kind, and (when recorded) the ids no review has read in their present text.
export async function gapReviewScope({ root, executionId, requirements }) {
  const shown = decisionRows(requirements).filter((row) => row.judgment !== '미정');
  const all = [...new Set(shown.map((row) => row.biz))];
  const key = ({ biz, axis, target }) => ({ biz, axis: axisOf(axis), target });
  const whole = { biz: all, rows: shown.map(key), defaults: gapReviewDefaults(requirements), changed_ids: null };
  if (!validId(executionId)) return whole;
  try {
    if ((await carriedGapReview({ root, executionId, requirements }))?.basis === 'user_worded') return { biz: [], rows: [], defaults: [], changed_ids: [] };
    const { ids, chainIds } = await stageExecutionIds(root, executionId);
    const records = [];
    for (const id of ids) records.push({ id, items: await readJsonLines(sessionOutputPath(root, `runtime/executions/${id}/subagents.jsonl`, { create: false })) ?? [] });
    const mains = mainReviews(records, chainIds), fingerprints = requirementsFingerprints(requirements), accepted = await newestAccepted(root, ids);
    const kinds = standingKinds(mains, requirements), rules = ruleDigests(requirements);
    const same = (main, biz) => main.stop.fingerprints?.common === fingerprints.common && main.stop.fingerprints?.biz?.[biz] === fingerprints.biz[biz];
    // The newest judgement of the row in its present text, whether by the unchanged BIZ or by the unchanged rules it rests on.
    const judgement = (row) => [...mains].reverse().filter((main) => same(main, row.biz)).flatMap((main) => judgedRowsOf(main, shown)).find((item) => rowKey(item?.biz, item?.axis ?? item?.item, item?.target ?? item?.resource) === rowKey(row.biz, row.axis, row.target)) ?? standingRow(row, mains, shown, rules);
    const settled = (row) => { const found = judgement(row); return Boolean(found && found.answered !== false); };
    const answered = (biz) => { const review = reusableReview(biz, fingerprints, mains)?.review; return Boolean(review && classified(review, requirements, biz, kinds) && shown.every((row) => row.biz !== biz || settled(row))); };
    const minor = lowFindingsClosed({ mains, requirements, rules, shown, fingerprints });
    const biz = all.filter((id) => !unchangedSinceAccepted(accepted, fingerprints, id, requirements) && !answered(id) && !minor.has(id));
    const read = mains.filter(({ stop }) => stop.rules);
    return {
      biz, rows: shown.filter((row) => biz.includes(row.biz) && !settled(row)).map(key), defaults: whole.defaults.filter((item) => biz.includes(item.biz) && !kinds.has(item.id)),
      changed_ids: read.length ? Object.keys(rules).filter((id) => !id.startsWith('[') && !read.some(({ stop }) => stop.rules[id] === rules[id])) : null,
    };
  } catch { return whole; }
}

// The recorded answers of this chain that no reviewer has checked yet: [{ question_id, answer }].
export async function uncheckedAnswers({ root, executionId }) {
  if (!validId(executionId)) return [];
  const { chainIds } = await stageExecutionIds(root, executionId), answers = await chainAnswers(root, chainIds);
  if (!answers.size) return [];
  const wanted = answersFingerprint(answers), seen = [];
  for (const id of chainIds) seen.push(...await readJsonLines(sessionOutputPath(root, `runtime/executions/${id}/subagents.jsonl`, { create: false })) ?? []);
  return seen.some((item) => item.event === 'SubagentStop' && item.agent_type === GAP_REVIEWER && typeof item.result === 'string' && item.answers_fingerprint === wanted && checksAnswers(parseReview(item.result)))
    ? [] : [...answers].map(([question_id, answer]) => ({ question_id, answer }));
}
export const gapReviewEvidenceErrors = async (args) => (await gapReviewEvidenceDetail(args)).errors;
// {errors, accepted}: accepted (only without errors) is the gap-review-accepted.json content for the final document.
export async function gapReviewEvidenceDetail(args) {
  const sink = { accepted: null, carried: null };
  const errors = await gapReviewEvidenceRun(args, sink);
  return { errors, accepted: errors.length ? null : sink.accepted, carried: errors.length ? null : sink.carried };
}
async function gapReviewEvidenceRun({ root, executionId, requirements, planSetId = null, draftExecutionId = null }, sink) {
  // `review: missing` marks errors that mean no usable review exists yet, so callers need not read the message.
  const error = (message, review = 'findings') => [{ code: 'GAP_REVIEW_INCOMPLETE', message, review, owner_stage: WORKTREE_STAGE.REQUIREMENTS }];
  if (!validId(executionId)) return [];
  const records = [];
  const { ids, chainIds, provider, revision } = await stageExecutionIds(root, executionId);
  let logged = false;
  for (const id of ids) {
    const found = await readJsonLines(sessionOutputPath(root, `runtime/executions/${id}/subagents.jsonl`, { create: false }));
    if (found) logged = true;
    records.push({ id, items: found ?? [] });
  }
  // No hook log at all. On Claude Code the worker itself is always recorded when the hook runs, so a missing log means the reviewer
  // cannot have been seen: refuse. Codex stays lenient only when no log exists (its hook may be untrusted or absent, which the
  // runner reports elsewhere), and so does a run whose provider is unknown.
  if (!logged) return provider === 'claude-code' ? error(`No subagent hook log exists for this requirements-fix (provider ${provider}), so the independent ${GAP_REVIEWER} run cannot be confirmed. Run the gap review (GUIDE step 7) with Agent subagent_type ${GAP_REVIEWER}; the hook records it.`, 'missing') : [];
  const stops = mainReviews(records, chainIds);
  const paths = () => reviewerPaths({ root, executionId, ids: chainIds, planSetId, draftExecutionId });
  const mains = stops.filter(({ review }) => !isVerifyOutput(review));
  const chainMains = mains.filter(({ inChain }) => inChain);
  const finalFingerprints = requirementsFingerprints(requirements);
  // The current execution's own record is left out: a later review of the same execution (a follow-up) must still be applied in full.
  const acceptedRecord = await newestAccepted(root, ids.filter((id) => id !== executionId));
  const allBiz = Object.keys(finalFingerprints.biz);
  const gapReopen = await reopenGap({ root, executionId });
  const basis = chainMains.length ? null : carriedBy({ root, executionId, accepted: acceptedRecord, requirements, gapReopen, answered: (await chainAnswers(root, chainIds)).size > 0 });
  if (basis) {
    // Nothing changed since the last accepted document: no new review is owed in this chain.
    sink.accepted = { fingerprints: finalFingerprints, biz: Object.fromEntries(allBiz.map((biz) => [biz, acceptedRecord.biz[biz]])), requirements_fingerprint: requirementsFingerprint(requirements), ...(acceptedRecord.reopen_gap ? { reopen_gap: acceptedRecord.reopen_gap } : {}) };
    sink.carried = carriedFrom(acceptedRecord, basis);
    return [];
  }
  if (!chainMains.length) return error((mains.length ? `The only recorded ${GAP_REVIEWER} runs are older than the latest reopen or revision of requirements-fix. Run the independent gap review again (GUIDE step 7).` : `The subagent hook recorded no finished ${GAP_REVIEWER} for this stage. Run the independent gap review (GUIDE step 7) once, with the exact input_path and current requirements_draft_path, before completing.`) + await paths(), 'missing');
  const { review } = chainMains.at(-1);
  const answers = await chainAnswers(root, chainIds);
  const latestGaps = review?.gaps;
  if (review?.input_error?.path) return error(`The independent ${GAP_REVIEWER} could not read its supplied input path ${review.input_error.path} (${review.input_error.reason || 'read failed'}). Correct the caller's path and rerun the review; do not substitute inline requirements text or treat this as an empty review.`);
  if (!Array.isArray(latestGaps)) return error(`The last ${GAP_REVIEWER} answer is not the JSON object {"rows":[...],"gaps":[...],"missing_inputs":[...]} its GUIDE defines, so its findings cannot be matched to the document. Run the review again.`);
  const missingOf = (item) => item?.missing_inputs ?? item?.missing_resources;
  if (!Array.isArray(review.rows) || !Array.isArray(missingOf(review))) return error(`The last ${GAP_REVIEWER} answer has no "rows" and "missing_inputs" (output of an older GUIDE), so the 6.5 rows were never judged. Run the review again.`);
  const lostErrors = [], settledBefore = completedUnder({ root, planSetId });
  // What the user decided or confirmed in the discussion and the document says differently, or not at all.
  for (const item of Array.isArray(review.lost) ? review.lost : []) {
    const quote = plain(item?.quote);
    if (quote && /^(?:INV|EX)-\d+$/.test(clean(item?.id)) && plain(requirements).includes(quote)) lostErrors.push(...error(`The ${GAP_REVIEWER} found that the new document lost part of ${clean(item.id)} in "${quote}": ${plain(item?.what)}. Put it back into that entry; do not ask the user.`));
    else if (quote && settledBefore?.includes(quote)) continue;
    else if (quote ? plain(requirements).includes(quote) : !requirements.includes(clean(item?.id))) lostErrors.push(...error(`The ${GAP_REVIEWER} found that ${clean(item?.id)} of stakeholder-analysis.md is ${quote ? `not what "${quote}" says` : 'missing'}: ${plain(item?.what)}. Rewrite the requirements to the user's decision and cite ${clean(item?.id)}; do not ask the user again.`));
  }
  const lines = outsideFences(requirements);
  const blocks = bizBlocks(lines);
  const start = lines.findIndex((line) => GAP_HEADING.test(line));
  const end = lines.findIndex((line, index) => index > start && SECTION_END.test(line));
  const gapRows = start < 0 ? [] : parseTables(lines.slice(start + 1, end < 0 ? lines.length : end).join('\n')).filter((table) => isGapTable(table) || isLegacyGapTable(table)).flatMap((table) => table.rows);
  const shown = decisionRows(requirements);
  const errors = [...lostErrors];
  const unclosed = gapReopen && reopenGapProblem(gapReopen, review);
  if (unclosed) errors.push(...error(`This requirements run was reopened by a dependency gap and the last ${GAP_REVIEWER} ${unclosed}. Make the rules the gap names (${gapReopen.ids.join(', ')}) agree for the case it describes, then start a fresh ${GAP_REVIEWER}. Gap: ${gapReopen.text}`));
  // Each BIZ is judged by the latest review of the chain unless an earlier review recorded the same content fingerprint for it.
  const fingerprints = finalFingerprints;
  const supplier = new Map();
  // A BIZ unchanged since the accepted record is judged by that record and skips every check below.
  const skip = new Set(allBiz.filter((biz) => unchangedSinceAccepted(acceptedRecord, fingerprints, biz, requirements)));
  for (const biz of skip) supplier.set(biz, acceptedRecord.biz[biz]);
  for (const biz of new Set(shown.map((row) => row.biz))) {
    if (skip.has(biz)) continue;
    const found = chainMains.at(-1).stop.fingerprints?.biz?.[biz] === fingerprints.biz[biz] && chainMains.at(-1).stop.fingerprints?.common === fingerprints.common && review.rows.some((row) => clean(row?.biz) === biz) ? null : reusableReview(biz, fingerprints, mains);
    if (found) supplier.set(biz, found.review);
  }
  const judged = (biz) => supplier.get(biz) ?? review;
  const own = (item, biz) => clean(item?.biz) === biz;
  const known = new Set([...blocks.map((item) => item.id), ...shown.map((row) => row.biz)]);
  const checked = [...known].filter((biz) => !skip.has(biz));
  const pick = (list) => checked.flatMap((biz) => (judged(biz)[list] ?? []).filter((item) => own(item, biz)));
  const rest = (list, source) => (source ?? []).filter((item) => !known.has(clean(item?.biz)));
  const gaps = [...pick('gaps'), ...rest('gaps', review.gaps)];
  const missingInputs = [...checked.flatMap((biz) => (missingOf(judged(biz)) ?? []).filter((item) => own(item, biz))), ...rest('missing', missingOf(review))];
  const rules = ruleDigests(requirements), kinds = standingKinds(mains, requirements);
  const stopOf = (source) => mains.find((item) => item.review === source)?.stop;
  const usable = new Set([...new Set([review, ...supplier.values()])].flatMap((source) => judgedRowsOf({ stop: stopOf(source), review: source }, shown)));
  const returnedRows = [...pick('rows'), ...rest('rows', review.rows)];
  const unjudged = new Set(returnedRows.filter((row) => !usable.has(row)).map((row) => rowKey(row?.biz, row?.axis ?? row?.item, row?.target ?? row?.resource)));
  const judgedRows = returnedRows.filter((row) => usable.has(row));
  const present = new Set(judgedRows.map((row) => rowKey(row?.biz, row?.axis ?? row?.item, row?.target ?? row?.resource)));
  for (const row of shown) if (!skip.has(row.biz) && !present.has(rowKey(row.biz, row.axis, row.target))) { const standing = standingRow(row, mains, shown, rules); if (standing) judgedRows.push(standing); }
  for (const biz of new Set(gaps.map((gap) => clean(gap?.biz)))) {
    const returned = gaps.filter((gap) => clean(gap?.biz) === biz);
    const written = gapRows.filter((row) => clean(row.BIZ) === biz);
    if (written.length < returned.length) errors.push(...error(`${GAP_REVIEWER} returned ${returned.length} gap(s) for ${biz || '(no BIZ)'} but 6.6 has ${written.length} row(s) for it. Give every returned gap a GAP row: 확정 citing the INV, EX or AC that settles it (ask the user when it is open), 기본값 for a low gap, or 해당 없음 with a business reason.`));
    // An extends gap is settled by a 해당 없음 row citing an existing NG-xx, or by a 확정 row citing a user answer; never by 기본값 or an agent 확정.
    const extending = returned.filter((gap) => scopeOf(gap) === 'extends').length;
    const owner = blocks.find((item) => item.id === biz);
    const ng = nonGoalIds(lines);
    const scoped = written.filter((row) => (clean(row['처리']) === '해당 없음' && (clean(row['근거']).match(/\bNG-\d+\b/g) ?? []).some((id) => ng.has(id))) || (clean(row['처리']) === '확정' && (clean(row['근거']).match(NO_ID) ?? []).some((id) => userSourced(owner, id, { answers, revision })))).length;
    if (scoped < extending) errors.push(...error(`${GAP_REVIEWER} marked ${extending} gap(s) of ${biz || '(no BIZ)'} scope extends (answering them adds a capability the request does not ask for) but 6.6 settles only ${scoped}. Record a 제외 row NG-xx in 6.1 and answer the GAP row with 해당 없음 citing it, or ask one scope question; do not add rules or 기본값 for it.`));
    // The author cannot downgrade a reviewer's high. An extends gap settled by an NG row needs no 확정.
    const high = returned.filter((gap) => impactOf(gap) === 'high' && scopeOf(gap) !== 'extends').length;
    if (written.filter((row) => clean(row['영향'] ?? 'high') !== 'low').length < high) errors.push(...error(`${GAP_REVIEWER} judged ${high} gap(s) of ${biz || '(no BIZ)'} high impact but 6.6 lists fewer rows with 영향 high (a gap of kind scoring, retention, automatic or exclusion is always high). The reviewer's finding stands; ask the user (a recorded answer of this chain settles it).`));
  }
  // Layer and restatement findings clear when their quote is gone from the document (same pattern as verify's unsupported).
  const docText = plain(requirements);
  for (const [key, what] of [['out_of_layer', 'belongs to another layer (status code, error code, endpoint, a name or setting of the code)'], ['restated', 'repeats a rule already stated elsewhere']]) {
    for (const item of Array.isArray(review[key]) ? review[key] : []) if (plain(item?.quote) && docText.includes(plain(item.quote))) errors.push(...error(`The ${GAP_REVIEWER} found text that ${what} (${clean(item?.id)}: "${plain(item.quote).slice(0, 80)}") and it is still in the document. Remove it.`));
  }
  // A review row without its `biz` field (a mistyped key) can match no final row: say so once, with the keys it used, instead of the
  // misleading pair "row missing" + "extra row".
  const malformed = review.rows.filter((row) => !clean(row?.biz));
  if (malformed.length) return error(`${malformed.length} row(s) of the latest ${GAP_REVIEWER} result have no "biz" field (keys used: ${[...new Set(malformed.map((row) => Object.keys(row ?? {}).join('/')))].join('; ')}). Rerun the review and return every row as {"biz","axis","target","answered","impact","why"}.`);
  const reviewed = judgedRows.map((row) => ({ biz: clean(row?.biz), axis: axisOf(row?.axis ?? row?.item), target: normalizeResource(row?.target ?? row?.resource), answered: row?.answered, impact: impactOf(row) }));
  const reviewKey = ({ biz, axis, target }) => rowKey(biz, axis, target);
  const reviewCounts = new Map();
  for (const entry of reviewed) reviewCounts.set(reviewKey(entry), (reviewCounts.get(reviewKey(entry)) ?? 0) + 1);
  // Every final 6.5 row must have been judged by the reviewer. Duplicate or extra review rows change no verdict (duplicates are all
  // checked below, extras match no final row), so they are not rejected: only an unjudged final row is.
  const active = shown.filter((row) => !skip.has(row.biz));
  const absent = active.filter((row) => !(reviewCounts.get(reviewKey(row)) > 0) && !fillsMissing(row, judged(row.biz)));
  for (const biz of new Set(absent.map((row) => row.biz))) {
    const own = absent.filter((row) => row.biz === biz), stamped = own.filter((row) => unjudged.has(reviewKey(row)));
    errors.push(...error(`6.5 ${biz} ${own.map((row) => `"${row.axis}" (대상 ${row.target})`).join(', ')} has no matching row in the latest ${GAP_REVIEWER} result${stamped.length ? `; ${stamped.length} of them came back unjudged (no rule id in \`by\`, or one \`why\` pasted over rows that different rules answer)` : ''}. Review the final 6.5 row(s); matching requires the same BIZ, axis and target. \`verify\` writes exactly the keys still open to the rows file.`));
  }
  // A row the reviewer judged unanswered must now be settled by this chain's own answer, by 해당 없음, or (low only) by 기본값.
  const settled = (row, impact) => {
    if (row.judgment === '해당 없음') return true;
    if (row.judgment === '기본값') return impact === 'low';
    const block = blocks.find((item) => item.id === row.biz);
    return row.judgment === '확정' && (row.basis.match(NO_ID) ?? []).some((id) => userSourced(block, id, { answers, revision }));
  };
  for (const row of active) {
    const exact = reviewed.filter((entry) => reviewKey(entry) === reviewKey(row));
    if (!exact.length) continue;
    const unanswered = exact.filter((entry) => entry.answered === false);
    const impact = unanswered.some((entry) => entry.impact === 'high') ? 'high' : 'low';
    if (unanswered.length && !settled(row, impact)) errors.push(...error(`6.5 ${row.biz} "${row.axis}" (대상 ${row.target}): the ${GAP_REVIEWER} judged (impact ${impact}) that the cited sentence does not itself answer the axis and the row is unchanged${impact === 'high' ? '' : ' (a low one may become a 기본값: the decision in one sentence)'}. ${impact === 'high' ? 'Ask the user (one question batch), then settle the row with an id whose definition cites the recorded question id (<execution-id>:<n> of this requirements-fix chain) of that answer or a 사용자 수정 지시 of this reopen, or 해당 없음 with a business reason.' : ''}`));
  }
  // The rules the agent decided alone, by the review that judges their BIZ.
  const userSettled = (id) => userSourced(blocks.find((item) => item.definitions.has(id)), id, { answers, revision });
  const kindsOf = (source) => [...(Array.isArray(source.defaults) ? source.defaults : []).filter((entry) => !kinds.has(clean(entry?.id))), ...kinds.values()];
  const undecided = gapReviewDefaults(requirements).filter(({ biz }) => !skip.has(biz));
  for (const source of new Set(undecided.map(({ biz }) => judged(biz)))) {
    const own = undecided.filter(({ biz }) => judged(biz) === source);
    const seen = stopOf(source)?.defaults, standing = own.filter(({ id }) => kinds.has(id));
    const reviewed = seen || standing.length ? { ...seen, ...Object.fromEntries(standing.map(({ id, text }) => [id, sha(text)])) } : undefined;
    for (const message of defaultErrors({ defaults: own, entries: kindsOf(source), reviewed, digest: sha, settledByUser: userSettled })) errors.push(...error(message));
  }
  for (const missing of missingInputs) {
    const biz = clean(missing?.biz), name = normalizeResource(missing?.target ?? missing?.resource);
    if (!name) continue;
    const covers = (axis) => shown.filter((row) => row.biz === biz && row.axis === axis).map((row) => normalizeResource(row.target));
    const has = (axis) => covers(axis).some((own) => own === name || own.includes(name) || name.includes(own));
    // Wording that is too free to match still counts when the BIZ now has more inputs than the reviewed rows plus the missing ones named.
    const counted = (axis) => new Set(covers(axis)).size >= new Set(reviewed.filter((entry) => entry.biz === biz && entry.axis === axis).map((entry) => entry.target)).size + missingInputs.filter((entry) => clean(entry?.biz) === biz).length;
    for (const axis of AXIS_PER_TARGET) if (!has(axis) && !counted(axis)) errors.push(...error(`${GAP_REVIEWER} named the input "${clean(missing?.target ?? missing?.resource)}" of ${biz} as missing, but 6.5 has no "${axis}" row for it. Add the row (ask the user when it is open) for the input.`));
  }
  sink.accepted = { fingerprints: fingerprints, biz: Object.fromEntries(allBiz.map((biz) => {
    const source = judged(biz), mine = (list) => (Array.isArray(list) ? list : []).filter((item) => own(item, biz));
    return [biz, { rows: skip.has(biz) ? mine(source.rows) : mine(judgedRows), gaps: mine(source.gaps), missing_inputs: mine(missingOf(source)), ...(Array.isArray(source.defaults) || kinds.size ? { defaults: kindsOf(source).filter((entry) => blocks.find((item) => item.id === biz)?.definitions.has(clean(entry?.id))) } : {}) }];
  })), requirements_fingerprint: requirementsFingerprint(requirements), ...(gapReopen && !unclosed ? { reopen_gap: review.reopen_gap } : {}) };
  // After the user's answers were applied the same reviewer must have verified them once (mode verify): text attributed to an answer the
  // answer does not say, and statements that cannot both hold. The run must carry the fingerprint of the chain's current answers, and each finding must be fixed.
  if (answers.size) {
    const wanted = answersFingerprint(answers);
    const verify = records.flatMap(({ id, items }) => chainIds.includes(id) ? items : []).filter((item) => item.event === 'SubagentStop' && item.agent_type === GAP_REVIEWER && typeof item.result === 'string' && item.answers_fingerprint === wanted)
      .map((stop) => ({ stop, review: parseReview(stop.result) })).filter(({ review: other }) => checksAnswers(other)).at(-1);
    if (!verify) return [...errors, ...error(`The user answered questions of this requirements-fix, so the ${GAP_REVIEWER} must verify the result once in mode verify using the exact input_path, current requirements_draft_path, and answers_path with the current answers. None is recorded for them. Run it (GUIDE step 11).${await paths()}`)];
    if (verify.review.input_error) return [...errors, ...error(`The ${GAP_REVIEWER} verify run could not read its supplied input path ${verify.review.input_error.path || '(path missing)'} (${verify.review.input_error.reason || 'invalid input_error response'}). Correct the path and rerun verify.`)];
    const text = plain(requirements);
    const present = (quote) => Boolean(plain(quote)) && text.includes(plain(quote));
    for (const item of verify.review.unsupported) if (!plain(item?.quote) || present(item.quote)) errors.push(...error(`The verify run found text attributed to a user answer that the answer does not say (${clean(item?.id)}: "${plain(item?.quote)}") and it is still in the document. Make that part a separate ${AGENT_SOURCE} item (기본값) or remove it, then verify again only if the gate refused.`));
    for (const item of verify.review.conflicts) {
      const quotes = Array.isArray(item?.quotes) ? item.quotes : [];
      if (!quotes.length || quotes.every(present)) errors.push(...error(`The verify run found statements that cannot both hold (${(Array.isArray(item?.ids) ? item.ids : []).join(', ')}) and each is still in the document. Rewrite the agent-proposed side; when both sides are the user's, ask the user in a new batch and verify again after that answer.`));
    }
  }
  return errors;
}

// ---- what the user decided earlier --------------------------------------------------------------------------------------------
const ruleTexts = (requirements) => {
  const texts = new Map();
  for (const block of bizBlocks(outsideFences(requirements))) for (const [id, line] of block.definitions) {
    if (!texts.has(id)) texts.set(id, line.replace(/^[ \t]*(?:[-*][ \t]+)?/, '').replace(/\s*[—–-]+\s*출처:.*$/, '').trim());
  }
  return texts;
};
// The rule as far as its meaning goes: no ids it cites, no code names, no spacing or punctuation.
const meaning = (text) => text.replace(/^[A-Z]+-\d+/, '').replace(/\[[^\]]*\]/g, '').replace(/`[^`]*`/g, '').replace(/\b(?:\d{3}\s+)?[A-Z]{2,}_[A-Z_]+\b/g, '').replace(/[\s\p{P}]+/gu, '');
// Rules that read differently in `after`, as { id, before, after } with after null for a removed one.
function changedRules(before, after) {
  const now = ruleTexts(after), out = [];
  for (const [id, text] of before instanceof Map ? before : ruleTexts(before)) {
    const next = now.get(id) ?? null;
    if (next === null || meaning(next) !== meaning(text)) out.push({ id, before: text, after: next });
  }
  return out;
}

// A rule the user decided keeps its text until the user says otherwise in this run: an answer the rule cites, or a revision request.
// Without that word the committed sentence is the latest decision, whatever older instruction a worker came across.
async function settledDecisionErrors({ root, executionId, planSetId, requirements }) {
  const committed = committedRequirements(root, planSetId);
  if (committed === null) return [];
  // A new document words every rule anew: what must hold is that each decision is still there, and the reviewer compares the meaning.
  const reference = formerReference(root, planSetId);
  if (reference !== null && isReaderLayout(requirements)) return [...copiedErrors(reference, requirements), ...requirementsRewrite({ root, executionId, planSetId, requirements }).lost.map(({ id, why }) => ({
    code: 'REWRITE_RULE_LOST', id, owner_stage: WORKTREE_STAGE.REQUIREMENTS,
    message: `${id} ${why}. Name the entries that carry its content in rewrite-map.json of this execution ({"${id}": ["INV-01"]}), or write the content into one.`,
  }))];
  const { chainIds, revision } = await stageExecutionIds(root, executionId);
  if (revision) return [];
  const answers = await chainAnswers(root, chainIds);
  const before = bizBlocks(outsideFences(committed)), after = bizBlocks(outsideFences(requirements));
  const decided = (id) => before.some((block) => { const source = sourceOf(block, id); return USER_SOURCE.test(source) && !source.includes(AGENT_SOURCE); });
  // What the user decided in the discussion since that text was committed is their newer word: a rule that follows it is not asked again.
  const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 15000, maxBuffer: 64 * 1024 * 1024 }).stdout ?? '';
  const analysis = `docs/specs/${planSetId}/stakeholder-analysis.md`, at = git('log', '-1', '--format=%H', '--', `docs/specs/${planSetId}/requirements.md`).trim();
  const redecided = at && existsSync(join(root, analysis)) ? redecidedIssues(git('show', `${at}:${analysis}`), readFileSync(join(root, analysis), 'utf8')) : new Set();
  const discussed = (block, id) => (sourceOf(block, id).match(/\bISS-\d+\b/g) ?? []).some((issue) => redecided.has(issue));
  const answered = (rule) => rule.after === null ? answers.size > 0 : after.some((block) => userSourced(block, rule.id, { answers, revision: false }) || discussed(block, rule.id));
  return changedRules(committed, requirements).filter((rule) => decided(rule.id) && !answered(rule)).map((rule) => ({
    code: 'USER_DECISION_CHANGED', owner_stage: WORKTREE_STAGE.REQUIREMENTS,
    message: `${rule.id} is a decision of the user and ${rule.after === null ? 'was removed' : 'now says something else'}, but neither an answer or request of the user in this run nor a newer decision of the discussion that it cites is about it. When a decision of the user in stakeholder-analysis.md says it, cite that ISS id as its source. Otherwise restore the committed sentence "${rule.before}", or ask the user with both sentences and cite the question id of the answer as its source.`,
  }));
}

function copiedErrors(committed, requirements) {
  const copied = copiedRules(committed, requirements);
  return copied.length ? [{ code: 'REWRITE_COPIED', owner_stage: WORKTREE_STAGE.REQUIREMENTS,
    message: `requirements.md repeats ${copied.length} rules of the former document word for word (${copied.slice(0, 8).join(', ')}${copied.length > 8 ? ', …' : ''}). Do not convert the former document. Write the rules anew as GUIDE step 5 says: the discussion result first, then the user's earlier decisions, one entry per matter.` }] : [];
}
// A rule the user corrected stays theirs although an agent wrote part of it.
export function decidedByUser(text) {
  const blocks = bizBlocks(outsideFences(text));
  return (id) => blocks.some((block) => USER_SOURCE.test(sourceOf(block, id)));
}
// The text of the last completed run when it was completed under the very decisions of now: a sentence it holds was settled with them and
// does not become a breach because a later run rewrites the lines around it.
function completedUnder({ root, planSetId }) {
  const committed = planSetId ? committedRequirements(root, planSetId) : null;
  if (committed === null) return null;
  const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 15000 });
  const at = git('log', '-1', '--format=%H', '--', `docs/specs/${planSetId}/requirements.md`).stdout?.trim(), analysis = `docs/specs/${planSetId}/stakeholder-analysis.md`;
  return at && existsSync(join(root, analysis)) && git('cat-file', '-e', `${at}:${analysis}`).status === 0 && git('diff', '--quiet', at, '--', analysis).status === 0 ? plain(committed) : null;
}
// The rules of the last completed run that are still here, and those of the user that read differently now, for the reviewer to compare.
export function standingRules({ root, planSetId, requirements }) {
  const committed = committedRequirements(root, planSetId);
  if (committed === null) return { ids: [], reworded: [] };
  const now = ruleTexts(requirements), decided = decidedByUser(committed);
  return { ids: [...ruleTexts(committed).keys()].filter((id) => now.has(id)), reworded: changedRules(committed, requirements).filter(({ id, after }) => after !== null && decided(id)).map(({ id, before }) => ({ id, before, now: [id] })) };
}
// The document the new one is written from: the committed one of the former layout, or the one before it while the committed new one is
// itself not in the template's form and has to be written again.
export function formerReference(root, planSetId) {
  const committed = committedRequirements(root, planSetId);
  if (isFormerLayout(committed)) return committed;
  if (committed === null || !misshapen(committed)) return null;
  const log = spawnSync('git', ['log', '-2', '--format=%H', '--', `docs/specs/${planSetId}/requirements.md`], { cwd: root, encoding: 'utf8', timeout: 15000 });
  const earlier = log.status === 0 ? log.stdout.trim().split('\n')[1] : null, before = earlier ? committedRequirements(root, planSetId, earlier) : null;
  return isFormerLayout(before) ? before : null;
}
// How the draft carries each rule of a committed document of the former layout; null when there is nothing to rewrite.
export function requirementsRewrite({ root, executionId, planSetId, requirements }) {
  const committed = formerReference(root, planSetId);
  if (committed === null) return null;
  if (!isReaderLayout(requirements)) return { rows: [], lost: [], figures: [], left_out: [] };
  const map = readRewriteMap(root, executionId), decided = decidedByUser(committed);
  return { ...rewriteReport({ before: committed, after: requirements, map, decided }), left_out: leftOut(committed, requirements, map, decided) };
}

// Only the lines of a rule that went or came: a rule printed whole twice hides the change from the user and fills every later call of
// the orchestrator.
export function changedLines(id, old, now) {
  const head = (text) => text.slice(0, Math.max(0, text.indexOf(': '))), lines = (text) => text.slice(head(text) ? head(text).length + 2 : 0).split('; ').map((line) => line.trim()).filter(Boolean);
  const before = lines(old), after = lines(now), gone = before.filter((line) => !after.includes(line)), come = after.filter((line) => !before.includes(line));
  const renamed = head(old) !== head(now) ? ` (이전 이름: ${head(old)})` : '', name = head(now) || id;
  if (!gone.length && !come.length) return `${name}${renamed} 변경 · 줄 순서${renamed ? '나 이름' : ''}만 바뀜`;
  return `${name}${renamed} 변경${gone.length ? ` · 뺀 줄: ${gone.join('; ')}` : ''}${come.length ? ` · 넣은 줄: ${come.join('; ')}` : ''}`;
}

// What the user approved last time, as { id: sentence }: the approval request shows each rule that has gone since and the lines that
// changed in the others. Before the first record, the commit that was current when the defaults were approved stands in for it.
const approvedRulesPath = (root, planSetId) => approvedDefaultsPath(root, planSetId).replace('approved-defaults', 'approved-rules');
export function requirementsChanges({ root, planSetId }) {
  return rulesSinceApproval({ root, planSetId }) ?? [];
}
// null when there is no approved text to compare with.
function rulesSinceApproval({ root, planSetId }) {
  const now = planSetId ? readFullRequirements(root, planSetId) : null;
  if (now === null) return null;
  let before = null;
  try { before = new Map(Object.entries(JSON.parse(readFileSync(approvedRulesPath(root, planSetId), 'utf8')))); } catch { /* approved before rules were recorded */ }
  if (before === null) {
    let approvedAt;
    try { approvedAt = statSync(approvedDefaultsPath(root, planSetId)).mtime.toISOString(); } catch { return null; }
    const found = spawnSync('git', ['log', '-1', '--format=%H', `--before=${approvedAt}`, '--', `docs/specs/${planSetId}/requirements.md`], { cwd: root, encoding: 'utf8', timeout: 15000 });
    before = found.status === 0 && found.stdout.trim() ? committedRequirements(root, planSetId, found.stdout.trim()) : null;
  }
  if (before === null) return null;
  const known = before instanceof Map ? before : ruleTexts(before);
  return [
    ...changedRules(before, now).map(({ id, before: old, after }) => after === null ? `${id} 삭제 · 이전: ${old}` : changedLines(id, old, after)),
    ...[...ruleTexts(now)].filter(([id]) => !known.has(id)).map(([id, text]) => `${id} 추가 · ${text}`),
  ];
}

// ---- the defaults the user was never asked about -----------------------------------------------------------------------------
// Every 기본값 of 6.5 and 6.6, as the lines the approval request shows verbatim under "묻지 않고 정한 것", plus the subdomain boundaries and
// classes recorded as the agent's interpretation. Read from the canonical document; [] when there is none.
// What the user approved last time, as line digests per plan set: a later approval shows only new or changed lines.
const approvedDefaultsPath = (root, planSetId) => join(root, '.io/runtime/orchestrator', `requirements-approved-defaults-${String(planSetId).replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
const defaultKindsPath = (root, planSetId) => approvedDefaultsPath(root, planSetId).replace('approved-defaults', 'default-kinds');
const lineDigest = (line) => createHash('sha256').update(line).digest('hex');

export function recordApprovedRequirementsDefaults({ root, planSetId }) {
  const path = approvedDefaultsPath(root, planSetId);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${JSON.stringify(allRequirementsDefaults({ root, planSetId }).map(({ line }) => lineDigest(line)))}\n`);
  writeFileSync(approvedRulesPath(root, planSetId), `${JSON.stringify(Object.fromEntries(ruleTexts(readFullRequirements(root, planSetId) ?? '')))}\n`);
}

// The lines still to show. `unchanged_count` (non-enumerable, so the list stays a plain list) is how many were left out as already approved.
export function requirementsDefaults({ root, planSetId }) {
  const all = allRequirementsDefaults({ root, planSetId });
  let approved = [];
  try { approved = JSON.parse(readFileSync(approvedDefaultsPath(root, planSetId), 'utf8')); } catch { /* nothing approved yet */ }
  const known = new Set(Array.isArray(approved) ? approved : []);
  const changed = all.filter(({ line }) => !known.has(lineDigest(line)));
  let kinds = null;
  try { kinds = JSON.parse(readFileSync(defaultKindsPath(root, planSetId), 'utf8')); } catch { /* reviewed before kinds existed */ }
  let changes = null;
  try { changes = rulesSinceApproval({ root, planSetId }); } catch { /* no comparison: the approval request falls back to the diff */ }
  return Object.defineProperties(labelDefaults(changed, kinds), { unchanged_count: { value: all.length - changed.length }, changes: { value: changes } });
}

function allRequirementsDefaults({ root, planSetId }) {
  const requirements = planSetId ? readFullRequirements(root, planSetId) : null;
  if (requirements === null) return [];
  const lines = outsideFences(requirements);
  const blocks = bizBlocks(lines);
  // Each rule is shown once, at the first decision that cites it: a rule cited by a 6.5 axis, a 6.6 gap and its own agent source is one decision.
  const shown = new Set();
  const fresh = (basis) => (basis.match(NO_ID) ?? []).filter((id) => !shown.has(id) && shown.add(id));
  const text = (block, ids) => ids.map((id) => (block?.definitions.get(id) ?? '').replace(/^[ \t]*(?:[-*][ \t]+)?/, '').replace(/\s*[—–-]+\s*출처:.*$/, '').trim()).filter(Boolean).join(' / ');
  // A decision whose target rule was later rewritten from a real user answer is stale text, not a default.
  const userAnswered = (id) => blocks.some((block) => USER_SOURCE.test(sourceOf(block, id)));
  const out = [];
  // A decision that is no rule is its own sentence. `keys` find its kind.
  const push = (head, basis, block, ...keys) => { const ids = fresh(basis), shownText = NO_ID_ANY.test(basis) ? text(block, ids) : basis; if (shownText.trim()) out.push({ line: `${head}: ${shownText}`, keys: [...ids, ...keys] }); };
  for (const row of decisionRows(requirements).filter((item) => item.judgment === '기본값')) push(`${row.biz} · ${row.axis}${row.target && row.target !== WHOLE ? ` (${row.target})` : ''}`, row.basis, blocks.find((b) => b.id === row.biz), decisionKey(row.biz, row.axis, row.target));
  const start = lines.findIndex((line) => GAP_HEADING.test(line));
  const end = lines.findIndex((line, index) => index > start && SECTION_END.test(line));
  for (const row of start < 0 ? [] : parseTables(lines.slice(start + 1, end < 0 ? lines.length : end).join('\n')).flatMap((table) => table.rows)) {
    if (clean(row['처리']) === '기본값') push(`${clean(row.BIZ)} · ${clean(row['추측해야 하는 것'])}`, clean(row['근거']), blocks.find((b) => b.id === clean(row.BIZ)), decisionKey(row.BIZ, row['추측해야 하는 것']));
  }
  // Hotspots of low impact decided without asking (## 5 rows sourced as the agent's interpretation).
  for (const table of parseTables(requirements).filter((item) => item.header.includes('HS') && item.header.includes('결정'))) {
    for (const row of table.rows) if ((clean(row['출처']).includes(AGENT_SOURCE) || sourceOf(blocks.find((block) => block.id === clean(row['관련 BIZ'])), clean(row.HS)).includes(AGENT_SOURCE)) && !(clean(row['결정']).match(NO_ID) ?? []).some(userAnswered) && (!(clean(row['결정']).match(NO_ID) ?? []).length || fresh(clean(row['결정'])).length)) out.push({ line: `${clean(row['관련 BIZ'])} · ${clean(row['질문'])}: ${clean(row['결정'])}`, keys: clean(row['결정']).match(NO_ID) ?? [] });
  }
  // Subdomain table rows whose boundary was not asked (source 요청 해석(에이전트 제안)).
  let contextMap = null;
  try { contextMap = readFileSync(join(root, CONTEXT_MAP), 'utf8'); } catch { /* no map: an older document holds the table itself */ }
  const mapped = subdomainRows(contextMap, planSetId);
  for (const table of mapped.length ? [{ rows: mapped }] : parseTables(requirements).filter((item) => item.header.includes('SD') && item.header.includes('상태'))) {
    for (const row of table.rows) {
      const cells = `${Object.entries(row).filter(([name]) => /근거|출처/.test(name)).map(([, value]) => clean(value)).join(' ')} ${blocks.map((block) => sourceOf(block, clean(row.SD))).join(' ')}`;
      if (cells.includes(AGENT_SOURCE)) out.push({ line: `${clean(row.SD)} ${clean(row['이름'] ?? '')}: ${clean(row['포함 업무'] ?? '')} (업무 묶음을 묻지 않고 정함)`.replace(/\s+/g, ' ') });
    }
  }
  // Rules the agent added on its own (INV/EX recorded in section 7 as the agent's interpretation) and what 6.1 leaves out; a re-approval is not diffed here.
  for (const block of blocks) for (const id of block.definitions.keys()) {
    if (/^(?:INV|EX)-/.test(id) && sourceOf(block, id).includes(AGENT_SOURCE) && !shown.has(id)) out.push({ line: `에이전트가 임의로 정한 규칙: ${text(block, fresh(id))}`, keys: [id] });
  }
  const scope = lines.findIndex((line) => /^###[ \t]+6\.1\b/.test(line));
  const scopeEnd = lines.findIndex((line, index) => index > scope && SECTION_END.test(line));
  for (const line of scope < 0 ? [] : lines.slice(scope + 1, scopeEnd < 0 ? lines.length : scopeEnd)) {
    const excluded = /^[ \t]*[-*][ \t]+제외[ \t]*[:：][ \t]*(.*)$/.exec(line);
    if (excluded?.[1].trim()) out.push({ line: `이번 범위에서 뺀 것: ${excluded[1].trim()}` });
  }
  for (const row of scopeRows(lines)) out.push({ line: `이번 범위에서 뺀 것: ${row.id} ${row.text}` });
  return out;
}

// The runner's verdict when a requirements stage returns its questions or completes; null when the check does not apply.
export async function evaluateRequirementsDocumentGate({ root, input, envelope, draftExecutionId }) {
  const stage = input?.skill;
  const planSetId = input?.context?.plan_set_id;
  // A requirements-fix worker that returns blocked PERMISSION_REQUIRED while the hook log shows no gap review declined to start the
  // GUIDE's own reviewer (E2E finding 10), or blocked INPUT_MISSING for the runner-owned reviewer paths it lost after compaction
  // (E2E finding 13): send it back to run it. Structural: based only on the recorded reviewer evidence.
  const declinedReviewer = envelope?.status === 'blocked' && ['PERMISSION_REQUIRED', 'INPUT_MISSING'].includes(envelope?.code) && stageCovers(stage, WORKTREE_STAGE.REQUIREMENTS_FIX);
  if (!REQUIREMENTS_STAGES.includes(stage) || !planSetId || !(declinedReviewer || ['completed', 'action_required'].includes(envelope?.status))) return null;
  const markdown = await planSetDocument(root, planSetId, 'requirements.md', draftExecutionId);
  if (markdown.text === null) return null;
  const review = await planSetDocument(root, planSetId, REQUIREMENTS_REVIEW_DOCUMENT, draftExecutionId);
  // Every check reads the full text; writes and the render comparison use requirements.md alone.
  const requirements = { path: markdown.path, text: joinRequirements(markdown.text, review.text) };
  if (declinedReviewer) {
    const missing = gapReviewExempt(requirements.text, null) ? [] : await gapReviewEvidenceErrors({ root, executionId: input.execution_id, requirements: requirements.text, planSetId, draftExecutionId });
    if (!missing.length) return null;
    const lead = envelope.code === 'INPUT_MISSING'
      ? 'The reviewer paths are owned by the runner, not the user, so this is not missing input: the paths are listed below; run'
      : "The user's workflow request already authorizes the GUIDE's subagents, so this is not a permission block: run";
    return { stage, ok: false, errors: [{ code: 'GAP_REVIEW_INCOMPLETE', owner_stage: WORKTREE_STAGE.REQUIREMENTS, message: `${lead} requirements_gap_reviewer as GUIDE step 7/11 requires (Agent tool), then continue the stage. ${missing[0].message}` }] };
  }
  const complete = envelope.status === 'completed' && envelope.code === 'OK';
  const analysis = complete && (stageCovers(stage, WORKTREE_STAGE.REQUIREMENTS_FIX) || stage === WORKTREE_STAGE.BOUNDED_CONTEXT) ? await planSetDocument(root, planSetId, 'stakeholder-analysis.md', draftExecutionId) : { text: null };
  const verdict = checkRequirementsDocument({ requirements: requirements.text, stage, complete, analysis: analysis.text });
  // Evidence of the independent gap review, for the documents whose 6.6 the gate requires.
  // A requirements.md identical to the committed one was already gap-reviewed when it was committed: a no-change run owes no new review.
  let committed = null, uncommitted = false, former = false;
  if (complete) {
    const text = committedText(root, markdown.path);
    committed = text === null ? null : JSON.stringify(splitRequirements(withoutRuleLinks(text), committedText(root, review.path)));
    // Without a commit there is no record that tells a new document from an earlier one.
    uncommitted = text === null && spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: root, timeout: 15000 }).status !== 0;
    former = isFormerLayout(text);
  }
  // Compared in the split layout, so that moving the records alone owes no new review.
  const unchanged = committed !== null && committed === JSON.stringify(splitRequirements(withoutRuleLinks(markdown.text), review.text));
  // Finish runs this check again after the commit. The text it settled itself no longer cites the answers it was judged by.
  const settledPath = sessionOutputPath(root, `runtime/executions/${input.execution_id}/settled-requirements.sha256`, { create: false });
  const judgedBefore = complete && !draftExecutionId && read(settledPath) === await judgementMark(root, input.execution_id, requirements.text);
  // A run settled before the names of those moments were kept: its text was accepted with them.
  if (judgedBefore) { verdict.errors = verdict.errors.filter(({ code }) => code !== 'DECISION_NOT_REFLECTED'); verdict.ok = !verdict.errors.length; }
  const moments = decisionsToCarry(analysis.text).filter(({ moment }) => moment).map(({ cite }) => cite);
  const reviewed = !judgedBefore && complete && stageCovers(stage, WORKTREE_STAGE.REQUIREMENTS_FIX) && verdict.ok && (!unchanged || await reopenGap({ root, executionId: input.execution_id }) || await unclassifiedForUser({ root, executionId: input.execution_id, requirements: requirements.text })) && !gapReviewExempt(requirements.text, analysis.text);
  const detail = reviewed ? await gapReviewEvidenceDetail({ root, executionId: input.execution_id, requirements: requirements.text, planSetId, draftExecutionId }) : { errors: [], accepted: null };
  const evidence = detail.errors;
  const overturned = complete && !unchanged && !judgedBefore && stageCovers(stage, WORKTREE_STAGE.REQUIREMENTS_FIX) ? await settledDecisionErrors({ root, executionId: input.execution_id, planSetId, requirements: requirements.text }) : [];
  // A changed requirements document drops the change history and the strategic design sections older documents hold; an unchanged one
  // stays byte for byte, so that its approval and its reviews still hold.
  const current = complete && !unchanged && stageCovers(stage, WORKTREE_STAGE.REQUIREMENTS_FIX) && markdown.text !== null ? withRuleLinks(bareRequirements(markdown.text)) : markdown.text;
  // A changed document is always in the reader layout. One line per rule was the former shape: it is rewritten whole, with one error for all.
  const readable = isReaderLayout(markdown.text);
  const layout = complete && !unchanged && stageCovers(stage, WORKTREE_STAGE.REQUIREMENTS_FIX) && (readable || !uncommitted) && /^## 2\. 업무\s*$/m.test(markdown.text)
    ? !readable && former ? [{ code: 'REQUIREMENTS_LAYOUT', path: markdown.path, owner_stage: WORKTREE_STAGE.REQUIREMENTS, message: `${markdown.path} is still in the former layout (one list line per rule). Write a new document in the template's layout as GUIDE step 5 says.` }]
    : layoutProblems(markdown.text).map(({ id, why }) => ({ code: 'REQUIREMENTS_LAYOUT', id, path: markdown.path, owner_stage: WORKTREE_STAGE.REQUIREMENTS, message: `${markdown.path}: ${id} ${why}.` })) : [];
  const strategy = complete && !unchanged && stageCovers(stage, WORKTREE_STAGE.BOUNDED_CONTEXT) && !(analysis.text !== null && stakeholderAnalysisSkipped(analysis.text))
    ? workspaceStrategyErrors({ root, planSetId, requirements: markdown.text, business: bizBlocks(outsideFences(markdown.text)).map((block) => block.id), draftExecutionId })
      .map((error) => ({ ...error, owner_stage: WORKTREE_STAGE.REQUIREMENTS })) : [];
  if (former && readable && draftExecutionId && verdict.ok && !overturned.length) keepRewrite(root, input.execution_id, { before: ruleTexts(committedRequirements(root, planSetId)), map: readRewriteMap(root, input.execution_id) });
  if (detail.accepted && !unchanged) {
    const split = splitRequirements(current, review.text), final = settleUserSources(joinRequirements(split.requirements, split.review), moments);
    Object.assign(detail.accepted, { fingerprints: requirementsFingerprints(final), requirements_fingerprint: requirementsFingerprint(final) });
  }
  // The gate passes: remember the final document's fingerprints and the review items of each BIZ for later reuse.
  if (detail.carried && verdict.ok) await recordCarry(root, input.execution_id, detail.carried);
  if (detail.accepted && verdict.ok) {
    try { await writeFile(sessionOutputPath(root, `runtime/executions/${input.execution_id}/gap-review-accepted.json`), JSON.stringify(detail.accepted)); } catch { /* reuse is an optimization */ }
    if (!draftExecutionId) try { const path = defaultKindsPath(root, planSetId); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `${JSON.stringify(defaultKinds(detail.accepted))}\n`); } catch { /* the approval request shows the lines without their kind */ }
  }
  // ADR-016 D5: once requirements.json exists, the BIZ fields of requirements.md are its render.
  const jsonDocument = await planSetDocument(root, planSetId, 'requirements.json', draftExecutionId);
  let json = null;
  try { json = jsonDocument.text === null ? null : JSON.parse(jsonDocument.text); } catch { json = null; }
  // A BIZ part that only lags behind requirements.json is Harness's to re-render, never a refusal: the canonical file is
  // re-rendered in place; a draft is only noted. A draft that changed those lines by hand is refused: rendering would drop the edit.
  const stale = bizMarkdownMismatch({ markdown: markdown.text, json, planSetId });
  const notes = [...(verdict.notes ?? [])];
  // `상태: fixed` is the marker a completed requirements stage leaves for domain sync; a missing marker is Harness's to write.
  if (verdict.ok && !draftExecutionId && notes.some((n) => n.code === 'REQUIREMENTS_NOT_FIXED')) {
    try { await writeFile(join(root, requirements.path), markFixed(markdown.text)); } catch { /* the note below still records it */ }
  }
  if (stale) {
    if (!draftExecutionId) { try { renderRequirementsMarkdown(root, planSetId); } catch { /* the note below still records it */ } }
    notes.push({ gate: 'requirements-document', code: 'REQUIREMENTS_MD_STALE', why: stale.why ?? 'requirements.md BIZ fields differ from render(requirements.json)', path: stale.path });
  }
  // The canonical finish moves records that are still in requirements.md into requirements-review.md.
  if (verdict.ok && !draftExecutionId) {
    const separated = !strategy.length && !layout.length && current !== markdown.text;
    if (separated) {
      const read = (path) => { try { return readFileSync(join(root, path), 'utf8'); } catch { return null; } };
      const map = read(CONTEXT_MAP), converted = convertContextMap(map, requirements.text, planSetId);
      if (converted !== map) await writeFile(join(root, CONTEXT_MAP), converted);
      const bare = bareItems(json, markdown.text);
      if (json && JSON.stringify(bare) !== JSON.stringify(json)) await writeFile(join(root, jsonDocument.path), `${JSON.stringify(bare, null, 2)}\n`);
    }
    try { writeSplitRequirements(root, planSetId, separated ? withRuleLinks(bareRequirements(readFileSync(join(root, requirements.path), 'utf8'))) : null); } catch { /* readers accept either layout */ }
    // The answers this run cites are removed with it, so the finished documents only say that the user decided.
    if (complete && !unchanged && !evidence.length && !overturned.length) for (const path of [requirements.path, requirementsReviewPath(planSetId)]) {
      const text = read(join(root, path)), settled = settleUserSources(text, moments);
      if (settled !== text) await writeFile(join(root, path), settled);
    }
    // The reader layout is the one place its BIZ are written: requirements.json follows it.
    if (complete && readable && !layout.length) renderRequirementsMarkdown(root, planSetId);
    if (complete) try { settleRewrite(root, input.execution_id, { approvedPath: approvedRulesPath(root, planSetId), now: ruleTexts(readFullRequirements(root, planSetId)) }); } catch { /* the approval then lists the reworded rules too */ }
    if (complete && !unchanged && !judgedBefore && !evidence.length && !overturned.length) await writeFile(settledPath, await judgementMark(root, input.execution_id, readFullRequirements(root, planSetId))).catch(() => {});
  }
  try { await recordFormatNotes(root, draftExecutionId ?? input.execution_id, notes); } catch { /* notes are advisory */ }
  const handEdits = [];
  if (stale && draftExecutionId) {
    const shown = spawnSync('git', ['show', `HEAD:${requirements.path}`], { cwd: root, encoding: 'utf8', timeout: 15000, maxBuffer: 64 * 1024 * 1024 });
    const edits = bizHandEdits({ markdown: markdown.text, before: shown.status === 0 ? shown.stdout : null, json });
    if (edits.length) {
      handEdits.push({ code: 'REQUIREMENTS_MD_HAND_EDIT', owner_stage: WORKTREE_STAGE.REQUIREMENTS, path: requirements.path,
        message: `${requirements.path}: ${edits.map(({ id, field }) => `${id} field ${field}`).join(', ')} changed in the rendered markdown but not in ${jsonDocument.path}. Edit those item fields in ${jsonDocument.path}, not the BIZ lines of requirements.md; requirements.md is regenerated from it (\`${REQUIREMENTS_RENDER_COMMAND(planSetId)}\`).` });
    }
  }
  return { stage, ok: verdict.ok && !layout.length && !evidence.length && !handEdits.length && !strategy.length && !overturned.length, errors: [...layout, ...verdict.errors, ...overturned, ...evidence, ...handEdits, ...strategy] };
}

export const requirementsDocumentFailureInstruction = (verdict) => {
  const stale = verdict.errors?.find((error) => error.code === 'REQUIREMENTS_MD_STALE');
  const sourceOfTruth = stale
    ? ` The generated BIZ fields in the existing requirements.md are stale: edit the named BIZ fields in docs/specs/<plan-set-id>/requirements.json, then run the render command stated in the REQUIREMENTS_MD_STALE error to update those fields in place; this preserves the rest of requirements.md. Never patch generated BIZ lines by hand.`
    : '';
  return `The runner checked requirements.md for ${verdict.stage}. Nothing was committed or recorded, and the stage is still running. Return the errors to the same subagent.${sourceOfTruth} Merge duplicate fields into the first occurrence in place and anchor each patch on the named BIZ heading. Correct owned fields, ask the user for any open business decision in scope, or return blocked / DEPENDENCY_INCOMPLETE for an earlier owner named in the errors. Resubmit using the same execution and run finish again.`;
};

export class RequirementsDocumentError extends Error {
  constructor(verdict) {
    super(`Requirements document check failed for ${verdict.stage}: ${verdict.errors.map((item) => item.message).join('; ')}`);
    this.name = 'RequirementsDocumentError';
    this.verdict = verdict;
  }
}

export async function assertRequirementsDocumentGate(options) {
  const verdict = await evaluateRequirementsDocumentGate(options);
  if (verdict && !verdict.ok) throw new RequirementsDocumentError(verdict);
  return verdict;
}
