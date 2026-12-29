// Deterministic design-freeze gate. The tactical design flow and the implementation-design stages (tactical-technology, tactical-ui,
// tactical-api, tactical-data) add no scope: every use case, endpoint, screen and stored entity traces to an existing requirement.
// The runner runs this check once, when the last implementation-design stage (tactical-data) reports completed/OK
// (`harness-native-stage.mjs finish`, and `recordExecutionState` for every other path), and `to-ticket` does not start while it
// fails. Every finding names the stage that owns the failing document (`owner_stage`), so a failure tells which stage to reopen.
//
// It holds only what must be true whatever the design, and reads documents by their table key columns:
// - technology.md settles the applicable implementation stack in its coverage table, and every technology it lists has a reason and named alternatives with a source;
// - api.md: every endpoint row (a table with a `Method / path` column) cites, in its `근거` column, an `AS-xx` use case that
//   tactical-design.md declares; any BIZ/INV/EX/AC it cites exists in requirements.md;
// - data.md (rows with a `저장 상태` column) and ui.md (or a legacy ui-handoff.md; rows with a `화면` column): the `근거` column cites an existing
//   `AS-xx` or requirement ID;
// - data.md binds each outbound interface of a context component design to its concrete implementation and wiring.
// - every BIZ that an external system does not own alone has an `AS-xx` use case, and, when the BIZ has a user actor and the
//   plan set declares endpoints or screens, at least one endpoint or screen that cites it or one of its use cases.
// A missing UI/API/storage table means the surface is not applicable. Contextual judgement belongs to the stage GUIDEs.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assertWorkspaceTarget } from '../eval/case-workspace.mjs';
import { checkContextDelivery, readContextMap } from './domain-model-gate.mjs';
import { clean, ids, isBlank, outsideFences, parseTables, rowCells, rowsOf, sections } from './structure-model.mjs';
import { EXTERNAL, names, planSetDocument, readContextDesign, stakeholderAnalysisSkipped, unique } from './domain-model-gate.mjs';
import { bizItems as readBizItems, parseBizMarkdown } from './requirements-json.mjs';
import { DOCUMENTS, actorOf, checkTraceability } from './traceability.mjs';
import { recordFormatNotes } from './format-notes.mjs';
import { sessionOutputPath } from './session-output.mjs';
import { TACTICAL_DESIGN_DOCUMENT, WORKTREE_STAGE, canonicalStageId } from './worktree-stages.mjs';

// ADR-016 D3c: the interface stage writes all four documents in one execution, so the full gate runs when it completes.
export const FREEZE_STAGE = WORKTREE_STAGE.INTERFACE;
// tactical-api runs every applicable rule except tactical-data's when it completes; a gap owned by an earlier stage comes back with that owner_stage.
export const API_FREEZE_STAGE = WORKTREE_STAGE.TACTICAL_API;
// `unknown` counts only in a type or value slot (`region: unknown`, a `| unknown |` cell), not as a literal enum value in quotes.
const PLACEHOLDER = /(?<![\w-])(?:TBD|TODO)(?![\w-])|(?:[:|]\s*)unknown(?![\w"'-])|미정|미확정/i;
const AS_ID = /\bAS-\d+\b/g;
const USER_ACTOR = /사용자|이용자|회원|고객|방문자|작성자|관리자/;
const BIZ_ID = /\bBIZ-\d+\b/g;
// data.md records storage and mapping per interface; the port contract (signature, owner, used methods, failure contract) lives only in tactical-design.md.
// Older columns (시그니처, 인터페이스 경로, 구현체, 구현체 경로, 조립 위치 …) are ignored when present.
const BINDING_FIELDS = ['기술·구현 선언', '데이터 매핑', '트랜잭션 공유'];
const NOT_APPLICABLE = /^해당 없음\s*[—–-]\s*\S/;
const UNDECIDED = /^(?:미정|미확정|해당 없음|TBD|TODO|unknown|pending|n\/a)(?:[\s:—–-]|$)/i;
// A published figure has a number, or the entry says why there is none.
const PUBLISHED = /공개 수치\s*[:：]\s*(?:(?:해당 )?없음\s*[—–-]\s*\S|(?:(?!안 쓴 이유|기대 이득).)*\d)/;
// A web page with a sentence quoted from it, or a link to a project document such as an ADR.
const sourced = (text) => /https?:\/\//.test(text) ? /["“][^"“”]{8,}["”]/.test(text) : /\]\([^)\s]+\)/.test(text);
const NOT_ANY = /^없음\s*[—–-]\s*\S/;
const STACK_AREAS = ['runtime', 'language-build', 'server-api', 'ui', 'storage', 'storage-access', 'migration', 'transactions', 'outbound', 'unit-test-tool', 'unit-test-cli'];
// Checklist rows whose technology is compared with alternatives, so an entry of 사용 기술 must say it decides them.
const ENTRY_AREAS = ['storage', 'storage-access', 'migration', 'outbound'];
export const STACK_COLUMNS = ['항목', '판정', '결정·근거'];
// `## 사용 기술`: one `### <technology>` per technology, with its fields as bullets. Documents written before this section existed still pass.
function technologyEntries(technology) {
  const lines = outsideFences(technology);
  const start = lines.findIndex((line) => /^##[ \t]+사용 기술[ \t]*$/.test(line));
  const end = lines.findIndex((line, index) => index > start && /^##?[ \t]/.test(line));
  const entries = [];
  let field = null;
  for (const line of start < 0 ? [] : lines.slice(start + 1, end < 0 ? undefined : end)) {
    const heading = /^###[ \t]+(.+)$/.exec(line);
    if (heading) { entries.push({ name: clean(heading[1]), reasons: [], alternatives: [], none: '', searched: '', areas: [] }); field = null; continue; }
    const entry = entries.at(-1);
    const top = /^[-*][ \t]+(.*)$/.exec(line);
    if (!entry || !(top || /^\s+\S/.test(line))) continue;
    if (top) {
      const [, name, value] = /^([^:：]*)[:：]?(.*)$/.exec(clean(top[1]));
      field = name.trim();
      entry.indent = undefined;
      if (field === '고른 이유' && value.trim()) entry.reasons.push(value.trim());
      if (field === '맡는 항목') entry.areas = value.split(/[,、·]/).map(slugOf).filter(Boolean);
      if (field === '찾은 범위') entry.searched = value.trim();
      if (field === '대안') entry.none = value.trim();
    } else if (field === '찾은 범위') {
      entry.searched += ` ${line.trim()}`;
    } else if (field === '대안' || field === '고른 이유') {
      // A bullet at the first nested level is one candidate or one reason; deeper lines belong to it.
      const list = field === '대안' ? entry.alternatives : entry.reasons;
      const indent = /^\s*/.exec(line)[0].length;
      if (/^\s+[-*][ \t]+/.test(line) && (entry.indent === undefined || indent <= entry.indent)) { entry.indent = indent; list.push(clean(line)); }
      else if (list.length) list.push(`${list.pop()} ${clean(line)}`);
    }
  }
  return entries;
}


const slugOf = (value) => String(value ?? '').replaceAll('`', '').trim().toLowerCase().replace(/[\s_]+/g, '-');
const STATUS_ALIASES = new Map([['SETTLED', 'SETTLED'], ['확정', 'SETTLED'], ['NOT_APPLICABLE', 'NOT_APPLICABLE'], ['NA', 'NOT_APPLICABLE'], ['N/A', 'NOT_APPLICABLE'], ['해당_없음', 'NOT_APPLICABLE'], ['UNRESOLVED', 'UNRESOLVED'], ['UNDECIDED', 'UNRESOLVED'], ['미정', 'UNRESOLVED']]);
const statusOf = (value) => STATUS_ALIASES.get(String(value ?? '').replaceAll('`', '').trim().replace(/[\s-]+/g, '_').toUpperCase()) ?? null;

function checkTechnology(technology, required, fail, note) {
  const report = (code, message, area) => fail(code, message, WORKTREE_STAGE.TACTICAL_TECHNOLOGY, area);
  const rows = rowsOf(technology, ...STACK_COLUMNS);
  if (!rows.length) {
    report('TECHNOLOGY_COVERAGE_MISSING', 'technology.md must declare the implementation stack coverage table (항목, 판정, 결정·근거)');
    return;
  }
  for (const area of STACK_AREAS) {
    const matches = rows.filter((row) => slugOf(clean(row['항목'])) === area);
    const row = matches[0];
    const decision = clean(row?.['결정·근거']);
    const status = statusOf(clean(row?.['판정']));
    if (row && !status && !isBlank(decision)) note('TECHNOLOGY_COVERAGE_INCOMPLETE', `technology.md 판정 for ${area} is not SETTLED or NOT_APPLICABLE: ${clean(row['판정']).slice(0, 40)}`, 'technology.md');
    else if (row && clean(row['항목']) !== area && matches.length === 1) note('TECHNOLOGY_COVERAGE_INCOMPLETE', `technology.md 항목 for ${area} is spelled ${clean(row['항목'])}`, 'technology.md');
    if (matches.length !== 1 || isBlank(decision) || UNDECIDED.test(decision) || status === 'UNRESOLVED' || (status === 'NOT_APPLICABLE' && required.has(area))) {
      report('TECHNOLOGY_COVERAGE_INCOMPLETE', `technology.md must give one concrete decision for ${area}, or a reasoned NOT_APPLICABLE where the frozen design does not require it`, area);
    }
  }
  const entries = technologyEntries(technology);
  for (const area of entries.length ? ENTRY_AREAS : []) {
    const row = rows.find((candidate) => slugOf(clean(candidate['항목'])) === area);
    if (statusOf(clean(row?.['판정'])) === 'SETTLED' && !entries.some((entry) => entry.areas.includes(area))) report('TECHNOLOGY_COVERAGE_INCOMPLETE', `no technology of 사용 기술 decides ${area}: ${clean(row['결정·근거']).slice(0, 120)}. Give that technology its own ### entry with "- 맡는 항목: ${area}", or add ${area} to the entry that already describes it`, area);
  }
  for (const { name, reasons, alternatives, none, searched } of entries) {
    const missing = [];
    if (!reasons.some((line) => /https?:\/\//.test(line))) missing.push('고른 이유 (one bullet per requirement it meets, in plain words with its ID; under it 채우는 방법: how the feature works and why its limits or figures are enough here; 근거: the link to the section you read, and one sentence of its original text in double quotes)');
    else {
      const thin = reasons.filter((line) => !/채우는 방법\s*[:：]\s*[^\s-]/.test(line) || !sourced(line.split(/근거\s*[:：]/).slice(1).join(' ')));
      if (thin.length) missing.push(`채우는 방법 and 근거 (the link to the section and one sentence of its original text in double quotes; a project document needs only its link) of 고른 이유 ${thin.map((line) => line.replace(/^[-*\s]+/, '').slice(0, 40)).join(', ')}`);
    }
    if (isBlank(searched)) missing.push('찾은 범위 (the search terms, by task and not by product name, and the product names you found for each kind of candidate)');
    if (!alternatives.some((line) => /https?:\/\//.test(line)) && !NOT_ANY.test(none)) missing.push('대안 (every candidate you compared, each with the link you opened and why it was not chosen; or `- 대안: 없음 — <reason>`)');
    const bare = alternatives.filter((line) => !/기대 이득\s*[:：]\s*[^\s-]/.test(line) || !/안 쓴 이유\s*[:：]\s*[^\s-]/.test(line) || !PUBLISHED.test(line));
    if (bare.length) missing.push(`기대 이득, 공개 수치 and 안 쓴 이유 of ${bare.map((line) => line.replace(/^[-\s]+/, '').slice(0, 40)).join(', ')} (what its own documentation says it gains; the published figure with its comparison, conditions and link, or "없음 — <search terms>", or "해당 없음 — <reason>"; then why this requirement does not need or cannot afford that)`);
    if (missing.length) report('TECHNOLOGY_COVERAGE_INCOMPLETE', `technology.md must state for this technology: ${missing.join('; ')}`, name);
  }
}


// A key ignores backticks, parenthetical glosses (`SearchPort (검색)`), spaces and case, on the design side and the data.md side alike.
const normalKey = (value) => String(value ?? '').replaceAll('`', '').replace(/[(（][^)）]*[)）]/g, '').replace(/\s+/g, '').toLowerCase();
const bindingKey = (context, port) => JSON.stringify([normalKey(context), normalKey(port)]);

function checkBindings(contexts, data, fail, note) {
  const report = (code, message, id) => fail(code, message, WORKTREE_STAGE.TACTICAL_DATA, id);
  const key = bindingKey;
  const label = (context, port) => `${clean(context)} / ${clean(port)}`;
  const ports = new Map();
  for (const { id, interfaces } of contexts) for (const row of interfaces) {
    const k = key(id, row['인터페이스']);
    if (ports.has(k)) ports.get(k).ambiguous = true;
    else ports.set(k, { row, label: label(id, row['인터페이스']), ambiguous: false });
  }
  const lines = outsideFences(data || '');
  const start = lines.findIndex((line) => line.trim() === '## 인프라 바인딩');
  const end = lines.findIndex((line, index) => index > start && /^#{1,2}[ \t]+/.test(line));
  const section = start < 0 ? '' : lines.slice(start + 1, end < 0 ? undefined : end).join('\n');
  const rows = rowsOf(section, '컨텍스트', '인터페이스');
  if (!ports.size && !rows.length) {
    if (!/해당 없음[ \t]*[—–:-]?[ \t]*\S/.test(section)) report('INFRASTRUCTURE_BINDING_MISSING', 'data.md must explain why no outbound interface applies under `## 인프라 바인딩`');
    else if (!/^-[ \t]+판정:[ \t]*해당 없음[ \t]*[—–-][ \t]*\S/m.test(section)) note('INFRASTRUCTURE_BINDING_MISSING', 'the no-outbound-interface line is not written as `- 판정: 해당 없음 — <reason>`', 'data.md');
    return;
  }
  const seen = new Set();
  for (const row of rows) {
    const id = key(row['컨텍스트'], row['인터페이스']);
    const port = ports.get(id);
    if (!port) {
      report('INFRASTRUCTURE_BINDING_UNDECLARED', 'data.md binds an interface that the bounded context does not declare', label(row['컨텍스트'], row['인터페이스']));
      continue;
    }
    if (seen.has(id)) {
      report('INFRASTRUCTURE_BINDING_DUPLICATE', 'data.md specifies more than one binding for the interface', port.label);
      continue;
    }
    seen.add(id);
    const missing = BINDING_FIELDS.filter((field) => {
      const value = clean(row[field]);
      if (isBlank(value) || /^(?:미정|TBD|TODO)(?:\s|$|[—–-])/i.test(value)) return true;
      if (/^(?:해당 )?없음(?:\s|$|[—–-])/.test(value)) {
        if (!['데이터 매핑', '트랜잭션 공유'].includes(field)) return true;
        if (!NOT_APPLICABLE.test(value)) note('INFRASTRUCTURE_BINDING_INCOMPLETE', `${field} of ${port.label} says 없음 without the form \`해당 없음 — <reason>\``, 'data.md');
        return false;
      }
      return false;
    });
    if (missing.length) report('INFRASTRUCTURE_BINDING_INCOMPLETE', `data.md must settle ${missing.join(', ')} for this interface`, port.label);
  }
  for (const [id, port] of ports) {
    if (!seen.has(id)) report('INFRASTRUCTURE_BINDING_MISSING', 'data.md must bind this interface under `## 인프라 바인딩`', port.label);
  }
}

export function checkDesignFreeze({ requirements, tacticalDesign, documents = {}, frontendApproved = false, bizItems = null, root = null, executionId = null }) {
  const items = bizItems ?? parseBizMarkdown(requirements);
  const errors = [];
  // The part owner stays as a hidden sort key, so findings keep the section order inside a merged stage.
  const fail = (code, message, owner_stage, id) => { const error = { code, message, ...(id ? { id } : {}), owner_stage: canonicalStageId(owner_stage) }; Object.defineProperty(error, 'part', { value: owner_stage }); errors.push(error); };
  const notes = [];
  const note = (code, why, path) => { notes.push({ gate: 'design-freeze', code, why, ...(path ? { path } : {}) }); };
  const known = new Set([...String(requirements).matchAll(/^\s*(?:[-*]\s+|#{3}\s+)((?:BIZ|INV|EX|AC)-\d+)\b/gm)].map((match) => match[1]));
  for (const item of items) for (const id of [item.id, ...[...item.exceptions ?? [], ...item.done_when ?? []].map((entry) => /^(?:EX|AC)-\d+/.exec(entry)?.[0])]) if (id) known.add(id);
  const contexts = readContextDesign(tacticalDesign);
  const parts = contexts ? {} : sections(tacticalDesign);
  const designLocation = contexts ? 'bounded context Application Service methods' : 'section 4';
  const application = contexts ? contexts.flatMap(({ application }) => application) : rowsOf(parts[4], 'AS', '업무');
  const useCases = new Map();
  for (const row of application) {
    for (const id of ids(row['AS'], AS_ID)) useCases.set(id, unique([...(useCases.get(id) || []), ...ids(row['업무'], BIZ_ID)]));
  }
  const owner = (kind) => DOCUMENTS[kind].owner;

  // 1. Every item of an implementation-design document traces to an existing use case and requirement.
  const ctx = { documents, items, useCases, known, designLocation, fail, note };
  const traced = checkTraceability(ctx, ['design-item-cites']);
  if (documents.technology !== undefined) {
    const uiApplicable = frontendApproved || traced.ui.length > 0;
    const required = new Set();
    if (useCases.size || traced.api.length || uiApplicable || traced.data.length) {
      for (const area of ['runtime', 'language-build', 'unit-test-tool', 'unit-test-cli']) required.add(area);
    }
    if (traced.api.length) required.add('server-api');
    if (uiApplicable) required.add('ui');
    if (traced.data.length) {
      required.add('storage');
      required.add('storage-access');
    }
    if (application.some((row) => /\bT\d+\s*:/.test(clean(row['트랜잭션 경계'])))) required.add('transactions');
    if (contexts?.some(({ interfaces }) => interfaces.length > 0)) required.add('outbound');
    checkTechnology(documents.technology, required, fail, note);
  }

  // 2. Every BIZ that an external system does not own alone has a use case, and a user-facing BIZ has an endpoint or screen.
  const externalOnly = (business) => {
    if (contexts) {
      const models = contexts.flatMap(({ models }) => models).filter((row) => ids(row['업무'], BIZ_ID).includes(business));
      return models.length > 0 && models.every((row) => clean(row['종류']) === EXTERNAL) && ![...useCases.values()].some((requirements) => requirements.includes(business));
    }
    const rows = rowsOf(parts[1], '요구', '소유 모델').filter((row) => ids(row['요구'], BIZ_ID).includes(business));
    return rows.length > 0 && rows.every((row) => clean(row['소유 모델']).includes(EXTERNAL) && !names(row['소유 모델']).some((name) => name !== EXTERNAL));
  };
  const surfaces = [...traced.api, ...traced.ui];
  for (const item of items) {
    const { id } = item;
    if (externalOnly(id)) continue;
    const mine = [...useCases].filter(([, business]) => business.includes(id)).map(([as]) => as);
    if (!mine.length) { fail('REQUIREMENT_UNCOVERED', `${id} has no application-service use case in ${designLocation} of ${TACTICAL_DESIGN_DOCUMENT}`, WORKTREE_STAGE.APPLICATION_SERVICE, id); continue; }
    if (!surfaces.length || !USER_ACTOR.test(actorOf(item))) continue;
    if (!surfaces.some((row) => row.requirements.includes(id) || row.useCases.some((as) => mine.includes(as)))) fail('REQUIREMENT_UNCOVERED', `${id} has a user actor and use cases (${mine.join(', ')}) but no endpoint or screen cites it or one of them`, traced.api.length ? owner('api') : owner('ui'), id);
  }
  // 3. Cross-document links: endpoint callers are BIZ actors, screen fields appear in endpoint responses.
  checkTraceability(ctx, ['api-caller-actor', 'ui-response-fields']);
  if (contexts) checkBindings(contexts, documents.data, fail, note);
  recordFormatNotes(root, executionId, notes);
  const order = [WORKTREE_STAGE.TACTICAL_DESIGN, WORKTREE_STAGE.INTERFACE, WORKTREE_STAGE.TACTICAL_TECHNOLOGY, WORKTREE_STAGE.TACTICAL_UI, WORKTREE_STAGE.TACTICAL_API, WORKTREE_STAGE.TACTICAL_DATA];
  return { ok: errors.length === 0, errors: errors.sort((a, b) => order.indexOf(a.part ?? a.owner_stage) - order.indexOf(b.part ?? b.owner_stage)) };
}

async function implementationDocument(root, planSetId, name, draftExecutionId) {
  const path = `docs/implementation/${planSetId}/${name}`;
  await assertWorkspaceTarget(root, path);
  if (draftExecutionId) {
    const { readStageDocument } = await import('./stage-documents.mjs');
    return (await readStageDocument(root, path, draftExecutionId))?.toString('utf8') ?? null;
  }
  try { return await readFile(join(root, path), 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

// The gate on the plan set's documents of a workspace: what the command, the runner and the to-ticket start guard all run. A plan
// set that skipped the requirements flow, or whose requirements/tactical design do not exist (the tactical design gate owns that),
// has nothing to trace.
const OUT_OF_SCOPE = /범위\s*밖|범위를\s*벗어나|비목표|out[- ]of[- ]scope|non-?goal/i;

// Only a table cell that is exactly a placeholder blocks (a required field value left undecided); a mention in prose is noted.
const PLACEHOLDER_CELL = /^(?:TBD|TODO|unknown|미정|미확정)$/i;
export function checkApiPlaceholders(api, { root = null, executionId = null } = {}) {
  const notes = [];
  const errors = outsideFences(api || '').flatMap((line, index) => {
    if (!PLACEHOLDER.test(line) || OUT_OF_SCOPE.test(line)) return [];
    const cells = /^\s*\|/.test(line) ? rowCells(line).map((cell) => clean(cell).replaceAll('`', '').trim()) : [];
    if (cells.some((cell) => PLACEHOLDER_CELL.test(cell))) return [{ code: 'PLACEHOLDER_REMAINS', message: `api.md line ${index + 1} still holds an undecided placeholder (unknown, TBD, 미정): ${clean(line).slice(0, 120)}. Settle it with a concrete contract, ask the user for a business decision, or return DEPENDENCY_INCOMPLETE for the earlier owner.`, id: `line ${index + 1}`, owner_stage: API_FREEZE_STAGE }];
    notes.push({ gate: 'design-freeze', code: 'PLACEHOLDER_REMAINS', why: `api.md mentions a placeholder word: ${clean(line).slice(0, 120)}`, path: 'api.md', line: index + 1 });
    return [];
  });
  recordFormatNotes(root, executionId, notes);
  return errors;
}

export async function checkWorkspaceDesignFreeze({ root, planSetId, requireTechnology = false, allowLegacyTechnology = false, draftExecutionId, only = null }) {
  const executionId = draftExecutionId ?? null;
  const document = (name) => planSetDocument(root, planSetId, name, draftExecutionId);
  const analysis = await document('stakeholder-analysis.md');
  if (analysis.text !== null && stakeholderAnalysisSkipped(analysis.text)) return { ok: true, skipped: true, errors: [] };
  const requirements = await document('requirements.md');
  const tacticalDesign = await document(TACTICAL_DESIGN_DOCUMENT);
  if (requirements.text === null || tacticalDesign.text === null) return { ok: true, skipped: true, errors: [] };
  const biz = readBizItems(root, planSetId, { markdown: requirements.text });
  const documents = {};
  // A plan set from before tactical-ui owned ui.md keeps its screen trace check on the user's ui-handoff.md.
  for (const [kind, spec] of Object.entries(DOCUMENTS)) documents[kind] = await implementationDocument(root, planSetId, spec.name, draftExecutionId) ?? (spec.legacy ? await implementationDocument(root, planSetId, spec.legacy, draftExecutionId) : null);
  const technology = await implementationDocument(root, planSetId, 'technology.md', draftExecutionId);
  const readSession = (ref) => readFile(sessionOutputPath(root, ref, { create: false }), 'utf8')
    .then(JSON.parse, (error) => { if (error.code === 'ENOENT') return null; throw error; });
  const state = await readSession('runtime/orchestrator/state.json');
  const legacyTechnology = allowLegacyTechnology && !parseTables(technology || '').some(({ header }) => STACK_COLUMNS.every((column) => header.includes(column)));
  if (!legacyTechnology && (technology !== null || requireTechnology || state?.stages?.[WORKTREE_STAGE.INTERFACE] || state?.stages?.[WORKTREE_STAGE.TACTICAL_TECHNOLOGY])) documents.technology = technology;
  const ui = state?.stages?.[WORKTREE_STAGE.INTERFACE] ?? state?.stages?.[WORKTREE_STAGE.TACTICAL_UI];
  const handoff = ui?.status === 'completed' && ui.code === 'OK' && !ui.stale && ui.result_ref ? await readSession(ui.result_ref) : null;
  const frontendApproved = handoff?.artifacts?.some((item) => item.kind === 'frontend_design_brief') === true;
  const delivery = checkContextDelivery(await readContextMap(root, draftExecutionId), readContextDesign(tacticalDesign.text));
  if (only) {
    const { data, technology: ignored, ...rest } = documents;
    const verdict = checkDesignFreeze({ requirements: requirements.text, tacticalDesign: tacticalDesign.text, documents: rest, frontendApproved, bizItems: biz, root, executionId });
    const errors = [...verdict.errors.filter((error) => (error.part ?? error.owner_stage) !== WORKTREE_STAGE.TACTICAL_DATA), ...(only === API_FREEZE_STAGE ? checkApiPlaceholders(documents.api, { root, executionId }) : []), ...delivery];
    return { ok: errors.length === 0, errors };
  }
  const verdict = checkDesignFreeze({ requirements: requirements.text, tacticalDesign: tacticalDesign.text, documents, frontendApproved, bizItems: biz, root, executionId });
  const errors = [...delivery, ...verdict.errors, ...(requireTechnology ? checkApiPlaceholders(documents.api, { root, executionId }) : [])];
  return { ok: errors.length === 0, errors };
}

export async function evaluateDesignFreezeGate({ root, input, envelope, draftExecutionId }) {
  const stage = input?.skill;
  const planSetId = input?.context?.plan_set_id;
  // ADR-016 D4: the full cross-document check runs only at the finish of interface; part checks run on demand.
  if (stage !== FREEZE_STAGE || envelope?.status !== 'completed' || !planSetId) return null;
  return { stage, ...(await checkWorkspaceDesignFreeze({ root, planSetId, requireTechnology: true, draftExecutionId })) };
}

export function freezeFailureInstruction(verdict) {
  const earlier = unique(verdict.errors.map((error) => error.owner_stage)).filter((stage) => stage !== verdict.stage);
  const head = `The runner ran the design-freeze gate (harness-design-freeze-check.mjs) once for ${verdict.stage} and it failed. Nothing was committed or recorded, and the stage is still running. The design must add no scope: every item traces to a use case and requirement that already exist.`;
  if (!earlier.length) return `${head} Repair your own document (${verdict.stage === API_FREEZE_STAGE ? 'api.md): settle every placeholder with a concrete contract and cite the use case or requirement of each endpoint' : verdict.stage === FREEZE_STAGE ? 'technology.md, api.md and data.md): settle every API placeholder with a concrete contract, cite the use case or requirement of each endpoint and stored entity, and settle the concrete binding of every declared outbound interface' : 'data.md): cite the use case or requirement of each stored entity and settle the concrete binding of every declared outbound interface'}. Remove undeclared items. Never edit requirements.md or an earlier document to make the gate pass. Rewrite your output file if its summary or artifacts change, then run finish again.`;
  return `${head} Errors whose owner_stage is ${earlier.join(', ')} are in documents of earlier stages, which are settled input and are not repaired by ${verdict.stage}. Return blocked / DEPENDENCY_INCOMPLETE with result.owner_stage ${earlier[0]} (the earliest stage to reopen) and result.dependency_gap holding these errors as the evidence, without editing any earlier document, and rewrite your output file, then run finish again. The orchestrator reopens ${earlier[0]} itself with --reopen-for and re-runs the stale stages in order, without asking the user about reopening. Never ask the user whether to include the item in scope.`;
}

export class DesignFreezeError extends Error {
  constructor(verdict) {
    // ADR-016 D4: the message may reach the orchestrator, so it names no gate code; the worker reads verdict.errors.
    super(`Design-freeze gate failed for ${verdict.stage} with ${verdict.errors.length} finding(s) owned by ${unique(verdict.errors.map((error) => error.owner_stage)).join(', ')}; the worker's gate feedback holds them.`);
    this.name = 'DesignFreezeError';
    this.verdict = verdict;
  }
}

export async function assertDesignFreezeGate(options) {
  const verdict = await evaluateDesignFreezeGate(options);
  if (verdict && !verdict.ok) throw new DesignFreezeError(verdict);
  return verdict;
}

// to-ticket splits a frozen design: it starts only while the gate passes on the current documents.
export async function designNotFrozen({ root, planSetId, allowLegacyTechnology = false }) {
  if (!planSetId) return null;
  const verdict = await checkWorkspaceDesignFreeze({ root, planSetId, allowLegacyTechnology });
  if (verdict.ok) return null;
  // ADR-016 D4: this refusal reaches the orchestrator, so the gate codes go to the failure-detail log only.
  const { logFailureDetail } = await import('./orchestrator-failure.mjs');
  logFailureDetail(root, { stage_id: 'to-ticket', reason: 'design_not_frozen', errors: verdict.errors.map(({ code, id, owner_stage, message }) => ({ code, id, owner_stage, message })) });
  return `DESIGN_NOT_FROZEN: to-ticket splits a frozen design and does not start while the design-freeze gate fails (${verdict.errors.length} finding(s) owned by ${unique(verdict.errors.map((error) => error.owner_stage)).join(', ')}). Re-run ${canonicalStageId(WORKTREE_STAGE.TACTICAL_DATA)} so the gate passes (node .harness/scripts/harness-design-freeze-check.mjs --workspace-root <root> shows the errors); a design change is made by the stage that owns it, never by to-ticket`;
}
