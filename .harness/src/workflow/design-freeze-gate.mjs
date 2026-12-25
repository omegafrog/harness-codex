// Deterministic design-freeze gate. The tactical design flow and the implementation-design stages (tactical-technology, tactical-ui,
// tactical-api, tactical-data) add no scope: every use case, endpoint, screen and stored entity traces to an existing requirement.
// The runner runs this check once, when the last implementation-design stage (tactical-data) reports completed/OK
// (`harness-native-stage.mjs finish`, and `recordExecutionState` for every other path), and `to-ticket` does not start while it
// fails. Every finding names the stage that owns the failing document (`owner_stage`), so a failure tells which stage to reopen.
//
// It holds only what must be true whatever the design, and reads documents by their table key columns:
// - technology.md settles the applicable implementation stack in its coverage table;
// - api.md: every endpoint row (a table with a `Method / path` column) cites, in its `근거` column, an `AS-xx` use case that
//   tactical-design.md declares; any BIZ/INV/EX/AC it cites exists in requirements.md;
// - data.md (rows with a `저장 상태` column) and ui.md (or a legacy ui-handoff.md; rows with a `화면` column): the `근거` column cites an existing
//   `AS-xx` or requirement ID;
// - data.md binds each outbound interface of a context component design to its concrete implementation and wiring.
// - every BIZ that an external system does not own alone has an `AS-xx` use case, and, when the BIZ has a user actor and the
//   plan set declares endpoints or screens, at least one endpoint or screen that cites it or one of its use cases.
// A missing UI/API/storage table means the surface is not applicable. Contextual judgement belongs to the stage GUIDEs.
import { readFile, rename, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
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
const PORT_CONTRACT = ['시그니처', '소유 위치', '사용 메서드', '실패 계약'];
const BINDING_FIELDS = ['인터페이스 경로', '구현체', '구현체 경로', '기술·구현 선언', '조립 위치', '데이터 매핑', '트랜잭션 공유'];
const NOT_APPLICABLE = /^해당 없음\s*[—–-]\s*\S/;
const UNDECIDED = /^(?:미정|미확정|해당 없음|TBD|TODO|unknown|pending|n\/a)(?:[\s:—–-]|$)/i;
const STACK_AREAS = ['runtime', 'language-build', 'server-api', 'ui', 'storage', 'storage-access', 'migration', 'transactions', 'outbound', 'unit-test-tool', 'unit-test-cli'];
export const STACK_COLUMNS = ['항목', '판정', '결정·근거'];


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
      if (['인터페이스 경로', '구현체 경로'].includes(field)) {
        const path = row[field].replaceAll('`', '').trim();
        if (/^(?:\/|[a-z]:)|[\\*?]|\/$/i.test(path) || path.split('/').includes('..')) note('INFRASTRUCTURE_BINDING_INCOMPLETE', `${field} of ${port.label} is not a plain relative path: ${path.slice(0, 80)}`, 'data.md');
      }
      return false;
    });
    if (missing.length) report('INFRASTRUCTURE_BINDING_INCOMPLETE', `data.md must settle ${missing.join(', ')} for this interface`, port.label);
    // The four contract cells are copied from the tactical design by Harness; what still differs is only noted.
    const differing = PORT_CONTRACT.filter((field) => stripTicks(row[field]) !== stripTicks(port.row[field]));
    if (differing.length) note('INFRASTRUCTURE_BINDING_MISMATCH', `data.md ${differing.join(', ')} of ${port.label} differ from the tactical design interface row${port.ambiguous ? ' (declared more than once)' : ''}`, 'data.md');
  }
  for (const [id, port] of ports) {
    if (!seen.has(id)) report('INFRASTRUCTURE_BINDING_MISSING', 'data.md must bind this interface under `## 인프라 바인딩`', port.label);
  }
}

const BINDING_HEADING = '## 인프라 바인딩';
const stripTicks = (value) => String(value ?? '').replaceAll('`', '');

// The PORT_CONTRACT cells of data.md are a mechanical copy of the tactical design's interface row, so Harness writes them instead of the worker.
// Only rows whose (컨텍스트, 인터페이스) match one declared interface exactly once are rewritten, and only those cells that differ from the design
// (a paraphrase, `-`, 미정 or empty). Every other column, undeclared or duplicate rows, fences and the rest of the document stay byte-identical.
// Returns { text, filled: [{ id, field }] }; text is the input itself when nothing changes.
export function syncInfrastructureBindings(data, contexts) {
  const text = String(data ?? '');
  const key = bindingKey;
  const declared = new Map();
  for (const { id, interfaces } of contexts || []) for (const row of interfaces || []) {
    const k = key(id, row['인터페이스']);
    if (!declared.has(k)) declared.set(k, { row, id: `${clean(id)} / ${clean(row['인터페이스'])}` });
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  let fenced = false;
  const open = lines.map((line) => { if (/^\s*```/.test(line)) { fenced = !fenced; return false; } return !fenced; });
  const start = lines.findIndex((line, index) => open[index] && line.trim() === BINDING_HEADING);
  if (start < 0) return { text, filled: [] };
  let end = lines.findIndex((line, index) => index > start && open[index] && /^#{1,2}[ \t]+/.test(line));
  if (end < 0) end = lines.length;
  const targets = [];
  for (let i = start + 1; i < end; i += 1) {
    if (!open[i] || !/^\s*\|/.test(lines[i]) || !open[i + 1] || !/^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] || '')) continue;
    const header = rowCells(lines[i]).map(clean);
    i += 2;
    for (; i < end && open[i] && /^\s*\|/.test(lines[i]); i += 1) targets.push({ line: i, header });
    i -= 1;
  }
  const bindings = targets.filter(({ header }) => header.includes('컨텍스트') && header.includes('인터페이스'));
  const rowKey = ({ line, header }) => { const cells = rowCells(lines[line]); return key(cells[header.indexOf('컨텍스트')], cells[header.indexOf('인터페이스')]); };
  const filled = [];
  const next = [...lines];
  for (const target of bindings) {
    const k = rowKey(target);
    const declaredPort = declared.get(k);
    if (!declaredPort) continue;
    const port = declaredPort.row;
    const parts = lines[target.line].split(/(?<!\\)\|/);
    const trailing = /(?<!\\)\|\s*$/.test(lines[target.line]);
    const cellCount = trailing ? parts.length - 2 : parts.length - 1;
    const cells = rowCells(lines[target.line]);
    let changed = false;
    for (const field of PORT_CONTRACT) {
      const column = target.header.indexOf(field);
      const wanted = port[field];
      if (column < 0 || column >= cellCount || isBlank(wanted) || stripTicks(cells[column]) === stripTicks(wanted)) continue;
      parts[column + 1] = ` ${String(wanted).replace(/\r?\n/g, ' ').replaceAll('|', '\\|')} `;
      filled.push({ id: declaredPort.id, field });
      changed = true;
    }
    if (changed) next[target.line] = parts.join('|');
  }
  return filled.length ? { text: next.join(eol), filled } : { text, filled: [] };
}

// The runner-side application: rewrites data.md (the execution draft when one exists, else the workspace file) before the gate compares it.
// Anything it cannot locate or write leaves the document alone, so the gate reports the mismatch as before.
export async function syncWorkspaceInfrastructureBindings({ root, planSetId, draftExecutionId }) {
  try {
    const tacticalDesign = await planSetDocument(root, planSetId, TACTICAL_DESIGN_DOCUMENT, draftExecutionId);
    if (tacticalDesign.text === null) return { filled: [] };
    const path = `docs/implementation/${planSetId}/data.md`;
    await assertWorkspaceTarget(root, path);
    const { resolveStageDocument } = await import('./stage-documents.mjs');
    const file = await resolveStageDocument(root, path, draftExecutionId);
    if (!file) return { filled: [] };
    const current = await readFile(file, 'utf8');
    const synced = syncInfrastructureBindings(current, readContextDesign(tacticalDesign.text));
    if (!synced.filled.length) return { filled: [] };
    const mode = (await stat(file)).mode & 0o777;
    const temporary = `${file}.${randomUUID()}.sync`;
    await writeFile(temporary, synced.text, { flag: 'wx', mode });
    await rename(temporary, file);
    return { filled: synced.filled };
  } catch (error) {
    return { filled: [], error: error.message };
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

export async function checkWorkspaceDesignFreeze({ root, planSetId, requireTechnology = false, allowLegacyTechnology = false, draftExecutionId, only = null, syncBindings = false }) {
  const executionId = draftExecutionId ?? null;
  const synced = syncBindings && !only ? await syncWorkspaceInfrastructureBindings({ root, planSetId, draftExecutionId }) : { filled: [] };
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
  return { ok: errors.length === 0, errors, ...(synced.filled.length ? { synced_bindings: synced.filled } : {}) };
}

export async function evaluateDesignFreezeGate({ root, input, envelope, draftExecutionId }) {
  const stage = input?.skill;
  const planSetId = input?.context?.plan_set_id;
  // ADR-016 D4: the full cross-document check runs only at the finish of interface; part checks run on demand.
  if (stage !== FREEZE_STAGE || envelope?.status !== 'completed' || !planSetId) return null;
  return { stage, ...(await checkWorkspaceDesignFreeze({ root, planSetId, requireTechnology: true, draftExecutionId, syncBindings: true })) };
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
  const verdict = await checkWorkspaceDesignFreeze({ root, planSetId, allowLegacyTechnology, syncBindings: true });
  if (verdict.ok) return null;
  // ADR-016 D4: this refusal reaches the orchestrator, so the gate codes go to the failure-detail log only.
  const { logFailureDetail } = await import('./orchestrator-failure.mjs');
  logFailureDetail(root, { stage_id: 'to-ticket', reason: 'design_not_frozen', errors: verdict.errors.map(({ code, id, owner_stage, message }) => ({ code, id, owner_stage, message })) });
  return `DESIGN_NOT_FROZEN: to-ticket splits a frozen design and does not start while the design-freeze gate fails (${verdict.errors.length} finding(s) owned by ${unique(verdict.errors.map((error) => error.owner_stage)).join(', ')}). Re-run ${canonicalStageId(WORKTREE_STAGE.TACTICAL_DATA)} so the gate passes (node .harness/scripts/harness-design-freeze-check.mjs --workspace-root <root> shows the errors); a design change is made by the stage that owns it, never by to-ticket`;
}
